import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "./app.ts";
import { activeLlmKey, loadConfig } from "./config.ts";
import { nodeRichFileTextExtractor } from "./node/file-extract.ts";
import { FsStore } from "./storage/fs-store.ts";
import { purgeLegacyBookmarkletSessions } from "./core/bookmarklet-token.ts";
import { AutoTagger } from "./core/auto-tag.ts";

const config = loadConfig(process.env);
const fontAssetBase = (process.env.FONT_ASSET_BASE ?? "").replace(/\/+$/, "");
const notoSerifScCss = readFileSync(new URL("../public/css/fonts-noto-serif-sc.css", import.meta.url), "utf8");
const fontAssetsCss = fontAssetBase
  ? notoSerifScCss.replaceAll("url(/fonts/", `url(${fontAssetBase}/fonts/`)
  : notoSerifScCss;

const store = new FsStore(config.dataDir);
// 书签凭据 v2 上线迁移(幂等):作废并删除旧版明文书签凭据。
void purgeLegacyBookmarkletSessions(store).then(({ removed, flagged }) => {
  if (removed) console.log(`[bookmarklet] 已作废旧版书签凭据 ${removed} 个(${flagged} 个账号将提示重新生成)`);
}).catch((error) => console.error("[bookmarklet] 旧凭据清理失败", error));
const app = createApp({
  store,
  config,
  richFileTextExtractor: nodeRichFileTextExtractor,
  // 新剧本入库后后台打分类标签(每日 04:00 定时任务兜底)
  autoTagger: new AutoTagger({ store, config }),
});
// 静态资源放在 API 路由之后注册,/api/* 不会落到这里。
// HTML 永远 no-store(防旧页面);字体文件名/字体 CSS 带版本或内容稳定,允许长期缓存。
// 其他 js/css 暂保留短缓存 5 分钟,避免忘记 bump ?v 时旧前端卡太久。
// CSP:script 只允许本源 + 两页内联主题防闪 IIFE(sha256 hash);style 放行 inline(admin.html 有内联样式);
// img 只放行本源、data: 与剧本插图实际用到的图床(2026-10-19 扫描线上 script/article:static.aipiaxi.com 为主,
// 个别老本引用 img.baidu.com);新增图源时在 IMG_HOSTS 补充。frame-ancestors none 防点击劫持。
export const IMG_HOSTS = ["https://static.aipiaxi.com", "https://img.baidu.com"];
const THEME_IIFE_HASH = "fzDgezceHGUTWTwB8yVXX6BZEzSicKAPB9w9hU5DB3I=";
const CSP = [
  "default-src 'self'",
  `script-src 'self' 'sha256-${THEME_IIFE_HASH}'`,
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  `img-src 'self' data: ${IMG_HOSTS.join(" ")}`,
  "connect-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
app.use("*", async (c, next) => {
  await next();
  const path = c.req.path;
  if (path.startsWith("/api/")) return;
  c.header("content-security-policy", CSP);
  if (path.startsWith("/fonts/") || path.startsWith("/css/fonts-")) {
    c.header("cache-control", "public, max-age=31536000, immutable");
  } else if (/^\/(js|css)\//.test(path)) c.header("cache-control", "public, max-age=300");
  else c.header("cache-control", "no-store");
});
app.get("/css/font-assets.css", (c) => {
  c.header("content-type", "text/css; charset=utf-8");
  return c.body(fontAssetsCss);
});
app.use("*", serveStatic({ root: "./public" }));

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`爱Pia戏剧本辅助 → http://localhost:${info.port}`);
  if (fontAssetBase) console.log(`字体资源前缀:${fontAssetBase}`);
  console.log(`默认模型(.env):${config.model}(${config.provider}),网页设置可覆盖`);
  if (!activeLlmKey(config)) console.warn("⚠ .env 未配置 API Key(管理员可在 /admin.html 配置)");
});
