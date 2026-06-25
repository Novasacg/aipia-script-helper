import { mkdirSync, readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "./app.ts";
import { activeLlmKey, loadConfig } from "./config.ts";
import { FsStore } from "./storage/fs-store.ts";

const config = loadConfig(process.env);
mkdirSync(config.codexWorkingDirectory, { recursive: true });
const fontAssetBase = (process.env.FONT_ASSET_BASE ?? "").replace(/\/+$/, "");
const notoSerifScCss = readFileSync(new URL("../public/css/fonts-noto-serif-sc.css", import.meta.url), "utf8");
const fontAssetsCss = fontAssetBase
  ? notoSerifScCss.replaceAll("url(/fonts/", `url(${fontAssetBase}/fonts/`)
  : notoSerifScCss;

const app = createApp({ store: new FsStore(config.dataDir), config });
// 静态资源放在 API 路由之后注册,/api/* 不会落到这里。
// HTML 永远 no-store(防旧页面);字体文件名/字体 CSS 带版本或内容稳定,允许长期缓存。
// 其他 js/css 暂保留短缓存 5 分钟,避免忘记 bump ?v 时旧前端卡太久。
app.use("*", async (c, next) => {
  await next();
  const path = c.req.path;
  if (path.startsWith("/api/")) return;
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
