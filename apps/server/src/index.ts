import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { createApp } from "./app.ts";
import { activeLlmKey, loadConfig } from "./config.ts";
import { nodeRichFileTextExtractor } from "./node/file-extract.ts";
import { CachedStore } from "./storage/cached-store.ts";
import { FsBlobStore } from "./storage/fs-blob-store.ts";
import { FsStore } from "./storage/fs-store.ts";
import { purgeLegacyBookmarkletSessions } from "./core/bookmarklet-token.ts";
import { AutoTagger } from "./core/auto-tag.ts";
import { consolidateGeneratedCaches } from "./core/cache-cleanup.ts";
import { migrateLegacySessionKeys } from "./core/users.ts";
import { buildCsp } from "./http/csp.ts";
import { etagMatches, weakEtag } from "./http/etag.ts";
import { parseFontAssetBase, rewriteFontCss } from "./http/font-assets.ts";

const config = loadConfig(process.env);
// 字体 CDN:分片先从 CDN 取、失败回落本机 /fonts/;CSP font-src 同步放行它(见 http/font-assets.ts)
const fontCdn = parseFontAssetBase(process.env.FONT_ASSET_BASE);
if (process.env.FONT_ASSET_BASE?.trim() && !fontCdn) console.warn("⚠ FONT_ASSET_BASE 不是合法的 https 地址,字体继续走本机 /fonts/");
const notoSerifScCss = await readFile("public/css/fonts-noto-serif-sc.css", "utf8");
const fontAssetsCss = fontCdn ? rewriteFontCss(notoSerifScCss, fontCdn.base) : notoSerifScCss;
const fontAssetsCssGzip = gzipSync(fontAssetsCss);
const fontAssetsEtag = await weakEtag(fontAssetsCss);
const csp = buildCsp({ fontOrigins: fontCdn ? [fontCdn.origin] : [] });
const pdfWorkerCsp = [
  "default-src 'none'", "script-src 'self'",
  ["connect-src 'self'", fontCdn?.origin].filter(Boolean).join(" "),
].join("; ");

// tags: 与 clutter: 命名空间会被每日 04:00 独立 cron 进程更新，配 60 秒 TTL 即可自动感知，其余命名空间全部写穿一致。
const store = new CachedStore(new FsStore(config.dataDir), {
  namespaceTtlMs: { tags: 60_000, clutter: 60_000 },
});
// 启动迁移(均幂等):先作废旧版明文书签凭据(要按父会话认出归属账号),再把明文会话键改存为哈希键。
void purgeLegacyBookmarkletSessions(store).then(({ removed, flagged }) => {
  if (removed) console.log(`[bookmarklet] 已作废旧版书签凭据 ${removed} 个(${flagged} 个账号将提示重新生成)`);
}).catch((error) => console.error("[bookmarklet] 旧凭据清理失败", error))
  .then(() => migrateLegacySessionKeys(store))
  .then(({ migrated, dropped }) => {
    if (migrated || dropped) console.log(`[session] 明文会话键已改存哈希 ${migrated} 个,清理过期 ${dropped} 个`);
  }).catch((error) => console.error("[session] 会话键迁移失败", error));
// 标注/分析缓存不再按模型分开存:每本只留一份(幂等,和上面的迁移互不相干)
void consolidateGeneratedCaches(store).then(({ scripts, removed, failed }) => {
  if (removed || failed) console.log(`[cache] 旧缓存清理:${scripts} 本共删 ${removed} 份${failed ? `,${failed} 本失败` : ""}`);
}).catch((error) => console.error("[cache] 旧缓存清理失败", error));
const apiApp = createApp({
  store,
  config,
  richFileTextExtractor: nodeRichFileTextExtractor,
  // 新剧本入库后后台打分类标签(每日 04:00 定时任务兜底)
  autoTagger: new AutoTagger({ store, config }),
  // 制作台的音频文件放 .data/_blobs/(下划线开头,不会和 KV 命名空间撞)
  blobs: new FsBlobStore(join(config.dataDir, "_blobs")),
});

function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  let gzipQ: number | undefined;
  let starQ: number | undefined;
  for (const part of header.split(",")) {
    const [rawEnc, ...params] = part.trim().toLowerCase().split(";");
    const enc = rawEnc?.trim();
    if (enc !== "gzip" && enc !== "*") continue;
    const qParam = params.find((p) => p.trim().startsWith("q="));
    const q = qParam ? Number(qParam.trim().slice(2)) : 1;
    if (!Number.isFinite(q)) continue;
    if (enc === "gzip") gzipQ = q;
    else starQ = q;
  }
  if (gzipQ !== undefined) return gzipQ > 0;
  return (starQ ?? 0) > 0;
}

const VERSIONED_QUERY_RE = /^[A-Za-z0-9._-]{1,32}$/;
const HTML_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ["/", "public/index.html"],
  ["/index.html", "public/index.html"],
  ["/login.html", "public/login.html"],
  ["/admin.html", "public/admin.html"],
  ["/studio.html", "public/studio.html"],
];

interface CachedHtmlAsset {
  mtimeMs: number;
  size: number;
  raw: string;
  gzip: ReturnType<typeof gzipSync>;
  etag: string;
}
const htmlAssetCache = new Map<string, CachedHtmlAsset>();

const htmlRefreshes = new Map<string, Promise<CachedHtmlAsset>>();

function readHtmlAsset(filePath: string): Promise<CachedHtmlAsset> {
  const pending = htmlRefreshes.get(filePath);
  if (pending) return pending;
  const refresh = refreshHtmlAsset(filePath).finally(() => htmlRefreshes.delete(filePath));
  htmlRefreshes.set(filePath, refresh);
  return refresh;
}

async function refreshHtmlAsset(filePath: string): Promise<CachedHtmlAsset> {
  const st = await stat(filePath);
  const cached = htmlAssetCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
  const raw = await readFile(filePath, "utf8");
  const entry: CachedHtmlAsset = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    raw,
    gzip: gzipSync(raw),
    etag: await weakEtag(raw),
  };
  htmlAssetCache.set(filePath, entry);
  return entry;
}

const server = new Hono();
// 启用 gzip/deflate 响应压缩(Hono 内置规则自动跳过 text/event-stream SSE、304、小响应及音频/woff2)
server.use("*", compress());
// HTML 用 no-cache + 弱 ETag(每次校验、命中 304 零字节并放行 bfcache);
// 带 ?v= 的 js/css(以及固定路径字体/vendor)启用 immutable 长期缓存,裸路径与异常响应保持短缓存/不缓存。
// 内联脚本的 CSP 哈希在 http/csp.ts 中维护。
server.use("*", async (c, next) => {
  await next();
  const path = c.req.path;
  // 所有响应:不许浏览器猜内容类型;经 Caddy 的 HTTPS 访问之后半年内只走 HTTPS(http 下浏览器会忽略这个头,不影响本地开发)
  c.header("x-content-type-options", "nosniff");
  c.header("strict-transport-security", "max-age=15552000");
  if (path.startsWith("/api/")) return;
  c.header("content-security-policy", path === "/js/pdf-worker.js" ? pdfWorkerCsp : csp);
  // 页面一到就和字体 CDN / 封面图床握手,省去首屏 TLS 往返
  if (path === "/" || path.endsWith(".html")) {
    const links: string[] = [];
    if (fontCdn) links.push(`<${fontCdn.origin}>; rel=preconnect; crossorigin`);
    if (path === "/" || path === "/index.html") links.push("<https://static.aipiaxi.com>; rel=preconnect");
    if (links.length) c.header("link", links.join(", "));
  }
  if (c.res.status !== 200 && c.res.status !== 304) {
    c.header("cache-control", "no-store");
  } else if (path === "/fonts/noto-serif-sc/pdf-glyphs-v1.json") {
    if (fontCdn) c.header("x-pia-font-base", fontCdn.base);
    c.header("cache-control", "public, max-age=300, stale-while-revalidate=86400");
  } else if (path.startsWith("/fonts/") || path.startsWith("/css/fonts-") || path.startsWith("/js/vendor/")) {
    c.header("cache-control", "public, max-age=31536000, immutable");
  } else if (path === "/css/font-assets.css" || path === "/favicon.svg" || path === "/apple-touch-icon.png") {
    c.header("cache-control", "public, max-age=86400, stale-while-revalidate=604800");
  } else if (/^\/(js|css)\//.test(path)) {
    const version = c.req.query("v");
    c.header(
      "cache-control",
      version && VERSIONED_QUERY_RE.test(version)
        ? "public, max-age=31536000, immutable"
        : "public, max-age=300, stale-while-revalidate=86400",
    );
  } else if (path === "/" || path.endsWith(".html")) {
    c.header("cache-control", "no-cache");
  } else {
    c.header("cache-control", "no-store");
  }
});
// 静态资源放在 API 路由之后注册,/api/* 不会落到这里。
server.route("/", apiApp);
for (const [routePath, filePath] of HTML_ROUTES) {
  server.get(routePath, async (c) => {
    const asset = await readHtmlAsset(filePath);
    c.header("content-type", "text/html; charset=utf-8");
    c.header("etag", asset.etag);
    c.header("vary", "Accept-Encoding");
    if (etagMatches(c.req.header("if-none-match"), asset.etag)) {
      return c.body(null, 304);
    }
    if (acceptsGzip(c.req.header("accept-encoding"))) {
      c.header("content-encoding", "gzip");
      return c.body(asset.gzip);
    }
    return c.body(asset.raw);
  });
}
server.get("/css/font-assets.css", (c) => {
  c.header("content-type", "text/css; charset=utf-8");
  c.header("etag", fontAssetsEtag);
  c.header("vary", "Accept-Encoding");
  if (etagMatches(c.req.header("if-none-match"), fontAssetsEtag)) {
    return c.body(null, 304);
  }
  if (acceptsGzip(c.req.header("accept-encoding"))) {
    c.header("content-encoding", "gzip");
    return c.body(fontAssetsCssGzip);
  }
  return c.body(fontAssetsCss);
});
server.use("*", serveStatic({ root: "./public" }));

// 默认只监听本机，代理来源由 http/audit.ts 校验。
const listener = serve({ fetch: server.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`走本记 → http://localhost:${info.port}(监听 ${config.host})`);
  if (fontCdn) console.log(`字体 CDN:${fontCdn.base}(失败回落本机 /fonts/)`);
  console.log(`默认模型(.env):${config.model}(${config.provider}),网页设置可覆盖`);
  if (!activeLlmKey(config)) console.warn("⚠ .env 未配置 API Key(管理员可在 /admin.html 配置)");
});

let stopping = false;
function shutdown(signal: NodeJS.Signals) {
  if (stopping) return;
  stopping = true;
  console.log(`[server] 收到 ${signal}，停止接收连接并等待在途请求`);
  // 无在途任务时允许事件循环正常退出，长连接和后台任务最多等待 15 秒。
  setTimeout(() => {
    console.warn("[server] 等待关闭超时，强制退出");
    process.exit(1);
  }, 15_000).unref();
  listener.close((error) => {
    if (error) {
      console.error("[server] 关闭失败", error);
      process.exitCode = 1;
    }
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
