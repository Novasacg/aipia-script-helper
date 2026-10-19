import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import type { AppDeps } from "../http/context.ts";
import { logEvent } from "../core/audit.ts";
import { clientIp } from "../http/audit.ts";
import { extractArticleId } from "../core/fetcher.ts";
import { addToLibrary } from "../core/library.ts";
import { getSettings, isBookmarkletImportOn } from "../core/settings.ts";
import { ArticleNotFoundError, ingestBookmarkletPage } from "../core/script-service.ts";
import { authenticateBookmarklet } from "../core/users.ts";

const ALLOWED_ORIGINS = new Set(["https://www.aipiaxi.com", "https://aipiaxi.com"]);
// 整页 HTML(含 SPA 框架)体积可观,长剧本 + 中文 UTF-8 易超旧的 5MB;放宽到 40MB(纯文本,内存可承受)
const MAX_HTML_BYTES = 40 * 1024 * 1024;

/**
 * 书签脚本导入:在已登录的 aipiaxi 剧本页上执行,POST 当前页面 HTML。
 * 鉴权用 body.token(书签脚本无法方便地带 Authorization 头),CORS 仅放行 aipiaxi。
 */
export function importRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { store, config } = deps;

  app.use(
    "*",
    cors({
      origin: (origin) => (ALLOWED_ORIGINS.has(origin) ? origin : ""),
      allowMethods: ["POST", "OPTIONS"],
      allowHeaders: ["content-type"],
    }),
  );

  // content-length 可被分块传输绕过;bodyLimit 按实际读取字节截断。
  const importBodyLimit = bodyLimit({
    maxSize: MAX_HTML_BYTES + 64 * 1024,
    onError: (c) => c.json({ error: "页面过大,无法导入" }, 413),
  });

  app.post("/", importBodyLimit, async (c) => {
    const origin = c.req.header("origin") ?? "-";
    const contentLength = Number(c.req.header("content-length") ?? 0);
    const log = (msg: string) => console.log(`[import] origin=${origin} len=${contentLength} ${msg}`);

    if (!ALLOWED_ORIGINS.has(origin)) {
      log("REJECT 403 origin 不在允许列表");
      return c.json({ error: "仅允许从爱Pia戏官网导入" }, 403);
    }

    const settings = await getSettings(store);
    if (!isBookmarkletImportOn(settings)) {
      log("REJECT 403 书签导入已关闭");
      return c.json({ error: "书签导入已关闭,请使用本号查找或文件导入" }, 403);
    }

    if (contentLength > MAX_HTML_BYTES + 64 * 1024) {
      log("REJECT 413 content-length 超限");
      return c.json({ error: "页面过大,无法导入" }, 413);
    }
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.html !== "string" || !body.html) {
      log("REJECT 400 缺少 html");
      return c.json({ error: "缺少页面内容" }, 400);
    }
    if (body.html.length > MAX_HTML_BYTES) {
      log(`REJECT 413 html.length=${body.html.length}`);
      return c.json({ error: "页面过大,无法导入" }, 413);
    }
    const identity = await authenticateBookmarklet(store, config, String(body.token ?? ""));
    if (!identity) {
      log(`REJECT 401 token=${body.token ? "有但无效" : "缺失"}`);
      return c.json({
        error: "书签已失效(可能已过期、被停用或已重新生成),请到 piaxi.fun 书架页「书签导入全文」重新生成，并替换书签栏里的旧书签",
        code: "bookmarklet_token_invalid",
      }, 401);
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
      log(`REJECT 400 url=${sourceUrl}`);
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
      }).catch(() => {});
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
        return c.json({ error: err.message }, 422);
      }
      throw err;
    }
  });

  return app;
}
