import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { modelRateLimiter, type RateLimitRule } from "../http/rate-limit.ts";
import { logEvent } from "../core/audit.ts";
import { clientIp } from "../http/audit.ts";
import { extractArticleId } from "../core/fetcher.ts";
import { addToLibrary } from "../core/library.ts";
import { getSettings, isBookmarkletImportOn } from "../core/settings.ts";
import { ArticleNotFoundError, ingestBookmarkletPage } from "../core/script-service.ts";
import { authenticateBookmarklet, type Identity } from "../core/users.ts";

const ALLOWED_ORIGINS = new Set(["https://www.aipiaxi.com", "https://aipiaxi.com", "https://m.aipiaxi.com"]);
// 整页 HTML(含 SPA 框架)体积可观,长剧本 + 中文 UTF-8 易超旧的 5MB;放宽到 40MB(纯文本,内存可承受)
const MAX_HTML_BYTES = 40 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_HTML_BYTES + 64 * 1024;
/** 新版书签把凭据放在请求头:读请求体之前就能鉴权 */
export const BOOKMARKLET_TOKEN_HEADER = "x-pia-bookmarklet-token";
/** 未鉴权前按 IP 计数,挡住伪造 Origin 的脚本反复上传大包 */
export const IMPORT_RATE_LIMIT: RateLimitRule = { windowMs: 60_000, perUser: 10, perIp: 10 };
/** 旧版书签(凭据在 body)读完请求体才能鉴权:同一时刻只放行这么多个,未鉴权大包最多占这几份内存 */
export const MAX_LEGACY_BODY_IMPORTS = 1;

function invalidToken(c: Context) {
  return c.json({
    error: "书签已失效(可能已过期、被停用或已重新生成),请到 piaxi.fun 书架页「书签导入全文」重新生成，并替换书签栏里的旧书签",
    code: "bookmarklet_token_invalid",
  }, 401);
}

/**
 * 书签脚本导入:在已登录的 aipiaxi 剧本页上执行,POST 当前页面 HTML。
 * 鉴权用书签专属凭据(不是主会话),放在 x-pia-bookmarklet-token 请求头;CORS 仅放行 aipiaxi。
 * 顺序要紧:限流 → Origin/开关/凭据 → bodyLimit → 读请求体。bodyLimit 遇到分块传输会先把整个请求体读进内存,
 * 所以凭据必须在它之前校验。2026-10-24 前生成的旧书签只把凭据放在 body 里,过渡期仍可用,但全局限并发。
 */
export function importRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;
  let legacyBodyImports = 0;

  app.use(
    "*",
    cors({
      origin: (origin) => (ALLOWED_ORIGINS.has(origin) ? origin : ""),
      allowMethods: ["POST", "OPTIONS"],
      allowHeaders: ["content-type", BOOKMARKLET_TOKEN_HEADER],
    }),
  );

  const importBodyLimit = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => c.json({ error: "页面过大,无法导入" }, 413),
  });

  const logFor = (c: Context) => {
    const origin = c.req.header("origin") ?? "-";
    const contentLength = Number(c.req.header("content-length") ?? 0);
    return (msg: string) => console.log(`[import] origin=${origin} len=${contentLength} ${msg}`);
  };

  // 读请求体之前的全部检查:都只看请求头,伪造请求不会让服务端缓冲任何正文。
  app.post("/", modelRateLimiter("import", IMPORT_RATE_LIMIT), async (c, next) => {
    const log = logFor(c);
    if (!ALLOWED_ORIGINS.has(c.req.header("origin") ?? "-")) {
      log("REJECT 403 origin 不在允许列表");
      return c.json({ error: "仅允许从受支持的剧本站点（aipiaxi.com）导入" }, 403);
    }

    const settings = await getSettings(store);
    if (!isBookmarkletImportOn(settings)) {
      log("REJECT 403 书签导入已关闭");
      return c.json({ error: "书签导入已关闭,请使用本号查找或文件导入" }, 403);
    }

    if (Number(c.req.header("content-length") ?? 0) > MAX_BODY_BYTES) {
      log("REJECT 413 content-length 超限");
      return c.json({ error: "页面过大,无法导入" }, 413);
    }

    const headerToken = (c.req.header(BOOKMARKLET_TOKEN_HEADER) ?? "").trim();
    if (headerToken) {
      const identity = await authenticateBookmarklet(store, config, headerToken);
      if (!identity) {
        log("REJECT 401 请求头凭据无效");
        return invalidToken(c);
      }
      c.set("identity", identity);
      return next();
    }

    if (legacyBodyImports >= MAX_LEGACY_BODY_IMPORTS) {
      log("REJECT 429 旧版书签并发已满");
      return c.json({
        error: "导入繁忙,请稍后重试;到 piaxi.fun 书架页「书签导入全文」重新生成书签可避免排队",
        code: "bookmarklet_busy",
      }, 429);
    }
    legacyBodyImports++;
    try {
      log("旧版书签(凭据在 body)");
      await next();
    } finally {
      legacyBodyImports--;
    }
  }, importBodyLimit, async (c) => {
    const log = logFor(c);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.html !== "string" || !body.html) {
      log("REJECT 400 缺少 html");
      return c.json({ error: "缺少页面内容" }, 400);
    }
    if (body.html.length > MAX_HTML_BYTES) {
      log(`REJECT 413 html.length=${body.html.length}`);
      return c.json({ error: "页面过大,无法导入" }, 413);
    }
    // 请求头路径已在前一步鉴权;旧版书签只能在读完 body 后校验 body.token。
    const identity = (c.get("identity") as Identity | undefined) ??
      await authenticateBookmarklet(store, config, String(body.token ?? ""));
    if (!identity) {
      log(`REJECT 401 token=${body.token ? "有但无效" : "缺失"}`);
      return invalidToken(c);
    }
    const sourceUrl = String(body.url ?? "");
    let sourceOrigin = "";
    try {
      sourceOrigin = new URL(sourceUrl).origin;
    } catch {
      // 下方统一返回来源错误。
    }
    const id = ALLOWED_ORIGINS.has(sourceOrigin) ? extractArticleId(sourceUrl) : null;
    if (!id) {
      log("REJECT 400 剧本链接或本号无效");
      return c.json({ error: "仅支持 aipiaxi 剧本页(article-detail)" }, 400);
    }

    try {
      // 页面 HTML 来自客户端,不可信:已有共享版本时不覆盖(仅管理员或"补全截断版"可写),见 ingestBookmarkletPage。
      const { doc, written } = await ingestBookmarkletPage(
        store,
        { id, url: sourceUrl, fullHtml: body.html, source: "bookmarklet" },
        { overwrite: identity.isAdmin === true },
      );
      await addToLibrary(store, identity.slug, id);
      const dialogueCount = doc.paragraphs.filter((p) => p.type === "dialogue").length;
      log(`OK id=${id} ${written ? "已写入" : "保留已有版本"} 段落=${doc.paragraphs.length} 台词=${dialogueCount}`);
      logEvent(store, {
        slug: identity.slug,
        name: identity.name,
        action: "import-bookmarklet",
        target: `${doc.title}(${id})${written ? "" : " 保留已有版本"}`,
        ip: clientIp(c),
      }, config.geoIpEnabled).catch(() => {});
      return c.json({
        ok: true,
        id,
        title: doc.title,
        paragraphCount: doc.paragraphs.length,
        dialogueCount,
        roles: doc.roles.map((r) => r.name),
        ...(written ? {} : { kept: true, message: "站内已有该剧本的版本,已加入你的书架(未覆盖)" }),
      });
    } catch (err) {
      if (err instanceof ArticleNotFoundError) {
        // 诊断:页面里有哪些关键结构标记,用于判断站点是否改版
        const h: string = body.html;
        const markers = [
          "xj-article",
          "xj-paragraph",
          "article-detail",
          "登录",
          "请先登录",
          "付费",
          "购买",
        ];
        const found = markers.map((m) => `${m}:${(h.match(new RegExp(m, "g")) || []).length}`).join(" ");
        log(`REJECT 422 解析不到正文 id=${id} html.length=${h.length} 标记[${found}]`);
        return c.json({ error: err.message, code: "article_not_found" }, 422);
      }
      throw err;
    }
  });

  return app;
}
