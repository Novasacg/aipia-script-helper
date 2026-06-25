import { Hono } from "hono";
import type { AppConfig } from "./config.ts";
import { getUsedToday } from "./core/quota.ts";
import { effectiveConfig } from "./core/settings.ts";
import type { Identity } from "./core/users.ts";
import { authenticate } from "./core/users.ts";
import { adminRoutes } from "./routes/admin.ts";
import { authRoutes } from "./routes/auth.ts";
import { analysisRoutes } from "./routes/analysis.ts";
import { annotateRoutes } from "./routes/annotate.ts";
import { importRoutes } from "./routes/import.ts";
import { scriptRoutes } from "./routes/scripts.ts";
import { uploadRoutes } from "./routes/upload.ts";
import type { KVStore } from "./storage/types.ts";

export interface AppDeps {
  store: KVStore;
  config: AppConfig;
}

export type AppEnv = { Variables: { identity: Identity } };

export const APP_VERSION = "0.2.0";

const bearer = (header: string | undefined) => (header ?? "").replace(/^Bearer\s+/i, "").trim();

/** 平台无关的应用工厂:Node 与 Cloudflare Workers 入口各自注入 store/config */
export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;

  // 鉴权:账号密码登录获得会话令牌,后续请求走 Bearer;管理接口额外要求管理员身份。
  // 例外:/api/login(登录本身)、/api/health、/api/import(token 在 body,路由自检)。
  app.use("/api/*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const path = c.req.path;
    if (path === "/api/health" || path === "/api/import" || path === "/api/login") return next();

    const token = bearer(c.req.header("authorization"));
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

  // 当前身份与今日用量(侧栏显示)
  app.get("/api/me", async (c) => {
    const identity = c.get("identity");
    const eff = await effectiveConfig(store, config);
    const limit = identity.isAdmin ? 0 : (identity.dailyLimit ?? eff.dailyAnnotateLimit);
    const used = await getUsedToday(store, identity.slug, "annotate");
    return c.json({ name: identity.name, isAdmin: identity.isAdmin, used, limit });
  });

  app.route("/api", authRoutes(deps));
  app.route("/api/scripts", scriptRoutes(deps));
  app.route("/api/import", importRoutes(deps));
  app.route("/api/import-file", uploadRoutes(deps));
  app.route("/api/annotations", annotateRoutes(deps));
  app.route("/api/analysis", analysisRoutes(deps));
  app.route("/api/admin", adminRoutes(deps));

  return app;
}
