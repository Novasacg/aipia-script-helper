import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { setAipiaxiAuthKey } from "./core/fetcher.ts";
import { onScriptSaved } from "./core/script-events.ts";
import { authenticate } from "./core/users.ts";
import { bearerToken } from "./http/auth-token.ts";
import type { AppDeps, AppEnv } from "./http/context.ts";
import { adminRoutes } from "./routes/admin.ts";
import { adminSettingsRoutes } from "./routes/admin-settings.ts";
import { authRoutes } from "./routes/auth.ts";
import { analysisRoutes } from "./routes/analysis.ts";
import { annotateRoutes } from "./routes/annotate.ts";
import { importRoutes } from "./routes/import.ts";
import { meRoutes } from "./routes/me.ts";
import { scriptRoutes } from "./routes/scripts.ts";
import { uploadRoutes } from "./routes/upload.ts";
import { adminTagRoutes, scriptTagRoutes, tagRoutes } from "./routes/tags.ts";

export type { AppDeps, AppEnv } from "./http/context.ts";

export const APP_VERSION = "0.2.0";
export const API_JSON_BODY_LIMIT = 1024 * 1024;

/** 平台无关的应用工厂:Node 与 Cloudflare Workers 入口各自注入 store/config */
export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;
  setAipiaxiAuthKey(config.aipiaxiAuthKey);
  if (deps.autoTagger) {
    const tagger = deps.autoTagger;
    onScriptSaved(store, (id) => void tagger.schedule(id));
  }

  // 请求体上限:普通 JSON 接口 1MB;文件导入、书签导入各自在路由里设更大的上限。
  const jsonLimit = bodyLimit({
    maxSize: API_JSON_BODY_LIMIT,
    onError: (c) => c.json({ error: "请求体过大", code: "payload_too_large" }, 413),
  });
  app.use("/api/*", async (c, next) => {
    const path = c.req.path;
    if (path === "/api/import" || path === "/api/import-file") return next();
    return jsonLimit(c, next);
  });

  // 鉴权:账号密码登录获得会话令牌,后续请求走 Bearer;管理接口额外要求管理员身份。
  // 例外:/api/login(登录本身)、/api/health、/api/import(token 在 body,路由自检)。
  app.use("/api/*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const path = c.req.path;
    if (path === "/api/health" || path === "/api/import" || path === "/api/login") return next();

    const token = bearerToken(c.req.header("authorization"));
    const identity = await authenticate(store, config, token);
    if (path.startsWith("/api/admin")) {
      if (!identity?.isAdmin) return c.json({ error: "需要管理员账号" }, 401);
      c.set("identity", identity);
      return next();
    }
    if (!identity) return c.json({ error: "请先登录" }, 401);
    c.set("identity", identity);
    return next();
  });

  app.get("/api/health", (c) => {
    return c.json({
      ok: true,
      version: APP_VERSION,
      authRequired: true,
    });
  });

  app.route("/api", authRoutes(deps));
  app.route("/api/me", meRoutes(deps));
  app.route("/api/scripts", scriptRoutes(deps));
  app.route("/api/scripts", scriptTagRoutes(deps));
  app.route("/api/tags", tagRoutes(deps));
  app.route("/api/import", importRoutes(deps));
  app.route("/api/import-file", uploadRoutes(deps));
  app.route("/api/annotations", annotateRoutes(deps));
  app.route("/api/analysis", analysisRoutes(deps));
  app.route("/api/admin", adminRoutes(deps));
  app.route("/api/admin", adminSettingsRoutes(deps));
  app.route("/api/admin", adminTagRoutes(deps));

  return app;
}
