import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AdminSettingsInputError } from "./core/admin-settings.ts";
import { AccountUnavailableError } from "./core/account-lifecycle.ts";
import { AnnotationJobRegistry } from "./core/annotation-jobs.ts";
import { StudioRunner } from "./core/studio-runner.ts";
import { TtsJobRegistry } from "./core/tts-jobs.ts";
import { TtsGate } from "./core/tts-gate.ts";
import { VoiceDirector } from "./core/voice-director.ts";
import { ScriptUnavailableError } from "./core/script-lifecycle.ts";
import { onScriptDeleted, onScriptSaved } from "./core/script-events.ts";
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
import { studioRoutes } from "./routes/studio.ts";
import { uploadRoutes } from "./routes/upload.ts";
import { adminTagRoutes, scriptTagRoutes, tagRoutes } from "./routes/tags.ts";
import { ttsRoutes } from "./routes/tts.ts";

export type { AppDeps, AppEnv } from "./http/context.ts";

export const APP_VERSION = "0.2.0";
export const API_JSON_BODY_LIMIT = 1024 * 1024;

const autoTagListeners = new WeakMap<AppDeps["store"], () => void>();

/** 平台无关的应用工厂:Node 与 Cloudflare Workers 入口各自注入 store/config */
export function createApp(deps: AppDeps): Hono<AppEnv> & { dispose(): void } {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;
  let unsubscribe: (() => void) | undefined;
  if (deps.autoTagger) {
    const tagger = deps.autoTagger;
    autoTagListeners.get(store)?.();
    unsubscribe = onScriptSaved(store, (id) => void tagger.schedule(id));
    autoTagListeners.set(store, unsubscribe);
  }

  app.use("/api/*", async (c, next) => {
    c.set("config", config);
    await next();
    const privateApi = /^\/api\/(?:me|login|logout|admin)(?:\/|$)/.test(c.req.path);
    const denied = c.res.status === 401 || c.res.status === 403;
    // 制作台音频版本等成功响应已有独立缓存策略，鉴权失败一律不缓存。
    const audio = c.res.ok && c.res.headers.get("content-type")?.startsWith("audio/") && c.res.headers.has("cache-control");
    if (denied || (privateApi && !audio)) c.header("Cache-Control", "private, no-store");
  });

  // 请求体上限:普通 JSON 接口 1MB;文件导入、书签导入、浏览器代取剧本各自在路由里设更大的上限。
  const jsonLimit = bodyLimit({
    maxSize: API_JSON_BODY_LIMIT,
    onError: (c) => c.json({ error: "请求体过大", code: "payload_too_large" }, 413),
  });
  app.use("/api/*", async (c, next) => {
    const path = c.req.path;
    if (path === "/api/import" || path === "/api/import-file" || path === "/api/scripts/from-browser") return next();
    return jsonLimit(c, next);
  });

  // 鉴权:账号密码登录获得会话令牌,后续请求走 Bearer;管理接口额外要求管理员身份。
  // 例外:/api/login(登录本身)、/api/health、/api/import(token 在 body,路由自检)、
  // /api/tts/play/(<audio> 发不了请求头,凭登录后换到的随机票据取音频,见 core/tts-jobs.ts)。
  app.use("/api/*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const path = c.req.path;
    if (path === "/api/health" || path === "/api/import" || path === "/api/login") return next();
    if ((c.req.method === "GET" || c.req.method === "HEAD") && path.startsWith("/api/tts/play/")) return next();

    const token = bearerToken(c.req.header("authorization"));
    const identity = await authenticate(store, config, token);
    if (path.startsWith("/api/admin")) {
      if (!identity) return c.json({ error: "需要管理员账号" }, 401);
      if (!identity.isAdmin) return c.json({ error: "需要管理员账号", code: "admin_required" }, 401);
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
  // 标注后台任务注册表:标注路由登记,示范朗读读进行中任务的最新条目
  const annotationJobs = new AnnotationJobRegistry();
  app.route("/api/annotations", annotateRoutes(deps, annotationJobs));
  app.route("/api/analysis", analysisRoutes(deps));
  // 同时向 Breeze 发几路合成按套餐排队(见 tts-gate.ts):阅读页的示范朗读和制作台共用一个闸门、一个朗读导演
  const ttsGate = new TtsGate();
  const director = new VoiceDirector(deps.store, deps.directorClient ? { clientFor: deps.directorClient } : {});
  const jobs = new TtsJobRegistry();
  const unsubscribeDeleted = onScriptDeleted(store, id => {
    annotationJobs.cancelScript(id);
    director.cancelScript(id);
    jobs.revokeScript(store, id);
  });
  app.route("/api/tts", ttsRoutes(deps, annotationJobs, { gate: ttsGate, director, jobs }));
  let studio: StudioRunner | undefined;
  // 有声剧制作台:要有音频文件存储才挂(只给管理员,走 /api/admin 的鉴权)
  if (deps.blobs) {
    const studioEnv = { store: deps.store, blobs: deps.blobs, config: deps.config, gate: ttsGate, director, annotationJobs, ttsFetch: deps.ttsFetch };
    studio = new StudioRunner(studioEnv);
    app.route("/api/admin/studio", studioRoutes(studioEnv, studio));
    // 重启前没跑完的全本合成接着跑
    if (deps.resumeStudioJobs !== false) void studio.resumeAll().catch((error) => console.warn("[studio] 恢复合成任务失败", error));
  }
  app.route("/api/admin", adminRoutes(deps, studio));
  app.route("/api/admin", adminSettingsRoutes(deps, ttsGate));
  app.route("/api/admin", adminTagRoutes(deps));

  app.onError((err, c) => {
    if (err instanceof ScriptUnavailableError) return c.json({ error: err.message }, 404);
    if (err instanceof AdminSettingsInputError) return c.json({ error: err.message }, 400);
    if (err instanceof AccountUnavailableError) {
      return c.json({ error: "账号已停用或不存在,请重新登录" }, 401);
    }
    const eventId = crypto.randomUUID().slice(0, 8);
    console.error(`[api:${eventId}] ${c.req.method} ${c.req.path}`, err);
    return c.json({ error: `服务暂时出错,请稍后重试(事件 ${eventId})` }, 500);
  });

  return Object.assign(app, {
    dispose() {
      unsubscribeDeleted();
      unsubscribe?.();
      if (autoTagListeners.get(store) === unsubscribe) autoTagListeners.delete(store);
    },
  });
}
