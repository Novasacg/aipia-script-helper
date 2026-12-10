import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "./app.ts";
import { activeLlmKey, loadConfig } from "./config.ts";
import { nodeRichFileTextExtractor } from "./node/file-extract.ts";
import { CachedStore } from "./storage/cached-store.ts";
import { FsBlobStore } from "./storage/fs-blob-store.ts";
import { FsStore } from "./storage/fs-store.ts";
import { sha256Hex } from "./core/hash.ts";
import { purgeLegacyBookmarkletSessions } from "./core/bookmarklet-token.ts";
import { AutoTagger } from "./core/auto-tag.ts";
import { consolidateGeneratedCaches } from "./core/cache-cleanup.ts";
import { migrateLegacySessionKeys } from "./core/users.ts";
import { buildCsp } from "./http/csp.ts";
import { parseFontAssetBase, rewriteFontCss } from "./http/font-assets.ts";

const config = loadConfig(process.env);
// 字体 CDN:分片先从 CDN 取、失败回落本机 /fonts/;CSP font-src 同步放行它(见 http/font-assets.ts)
const fontCdn = parseFontAssetBase(process.env.FONT_ASSET_BASE);
if (process.env.FONT_ASSET_BASE?.trim() && !fontCdn) console.warn("⚠ FONT_ASSET_BASE 不是合法的 https 地址,字体继续走本机 /fonts/");
const notoSerifScCss = readFileSync(new URL("../public/css/fonts-noto-serif-sc.css", import.meta.url), "utf8");
const fontAssetsCss = fontCdn ? rewriteFontCss(notoSerifScCss, fontCdn.base) : notoSerifScCss;
const fontAssetsEtag = `W/"${(await sha256Hex(fontAssetsCss)).slice(0, 16)}"`;
const csp = buildCsp({ fontOrigins: fontCdn ? [fontCdn.origin] : [] });
const pdfWorkerCsp = [
  "default-src 'none'", "script-src 'self'",
  ["connect-src 'self'", fontCdn?.origin].filter(Boolean).join(" "),
].join("; ");

// tags: 命名空间会被每日 04:00 独立 cron 进程更新，配 60 秒 TTL 即可自动感知，其余命名空间全部写穿一致。
const store = new CachedStore(new FsStore(config.dataDir), {
  namespaceTtlMs: { tags: 60_000 },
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
const app = createApp({
  store,
  config,
  richFileTextExtractor: nodeRichFileTextExtractor,
  // 新剧本入库后后台打分类标签(每日 04:00 定时任务兜底)
  autoTagger: new AutoTagger({ store, config }),
  // 制作台的音频文件放 .data/_blobs/(下划线开头,不会和 KV 命名空间撞)
  blobs: new FsBlobStore(join(config.dataDir, "_blobs")),
});
// 静态资源放在 API 路由之后注册,/api/* 不会落到这里。
// HTML 永远 no-store(防旧页面);字体文件名/字体 CSS 带版本或内容稳定,允许长期缓存。
// 其他 js/css 暂保留短缓存 5 分钟,避免忘记 bump ?v 时旧前端卡太久。
// CSP 定义见 http/csp.ts(内联脚本 hash 由 test/csp.test.ts 按页面内容校验)。
app.use("*", async (c, next) => {
  await next();
  const path = c.req.path;
  // 所有响应:不许浏览器猜内容类型;经 Caddy 的 HTTPS 访问之后半年内只走 HTTPS(http 下浏览器会忽略这个头,不影响本地开发)
  c.header("x-content-type-options", "nosniff");
  c.header("strict-transport-security", "max-age=15552000");
  if (path.startsWith("/api/")) return;
  c.header("content-security-policy", path === "/js/pdf-worker.js" ? pdfWorkerCsp : csp);
  // 页面一到就和字体 CDN 握手(字体请求是匿名 CORS,preconnect 要带 crossorigin 才复用得上)
  if (fontCdn && (path === "/" || path.endsWith(".html"))) c.header("link", `<${fontCdn.origin}>; rel=preconnect; crossorigin`);
  if (path === "/fonts/noto-serif-sc/pdf-glyphs-v1.json") {
    if (fontCdn) c.header("x-pia-font-base", fontCdn.base);
    c.header("cache-control", "public, max-age=300, stale-while-revalidate=86400");
  } else if (path.startsWith("/fonts/") || path.startsWith("/css/fonts-") || path.startsWith("/js/vendor/")) {
    c.header("cache-control", "public, max-age=31536000, immutable");
  } else if (path === "/css/font-assets.css" || path === "/favicon.svg" || path === "/apple-touch-icon.png") {
    c.header("cache-control", "public, max-age=86400, stale-while-revalidate=604800");
  } else if (/^\/(js|css)\//.test(path)) {
    c.header("cache-control", "public, max-age=300, stale-while-revalidate=86400");
  } else {
    c.header("cache-control", "no-store");
  }
});
app.get("/css/font-assets.css", (c) => {
  c.header("content-type", "text/css; charset=utf-8");
  c.header("etag", fontAssetsEtag);
  if (c.req.header("if-none-match") === fontAssetsEtag) {
    return c.body(null, 304);
  }
  return c.body(fontAssetsCss);
});
app.use("*", serveStatic({ root: "./public" }));

// 默认只监听 127.0.0.1:对外一律经 Caddy,直连端口会绕过 X-Forwarded-For 的可信来源(限流与审计 IP)。
serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`走本记 → http://localhost:${info.port}(监听 ${config.host})`);
  if (fontCdn) console.log(`字体 CDN:${fontCdn.base}(失败回落本机 /fonts/)`);
  console.log(`默认模型(.env):${config.model}(${config.provider}),网页设置可覆盖`);
  if (!activeLlmKey(config)) console.warn("⚠ .env 未配置 API Key(管理员可在 /admin.html 配置)");
});
