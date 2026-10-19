import { Hono } from "hono";
import type { AppDeps } from "../http/context.ts";
import { activeLlmKey } from "../config.ts";
import { AdminSettingsInputError, parseAdminInteger } from "../core/admin-settings.ts";
import { countAnnotatedScripts } from "../core/annotation-cache.ts";
import { countAnalyzedScripts } from "../core/analysis-cache.ts";
import { recentEvents, securitySummary } from "../core/audit.ts";
import { recordAction } from "../http/audit.ts";
import { copyAllScriptsToAllUsers } from "../core/library.ts";
import { getUsedToday } from "../core/quota.ts";
import { deleteScript, listAllScripts, loadScript } from "../core/script-service.ts";
import { annotationConfigFingerprint } from "../core/annotator.ts";
import {
  getSettings,
  LLM_TASKS,
  resolvePreset,
  TASK_LABELS,
  effectiveConfig,
} from "../core/settings.ts";
import { createUser, deleteUser, listUsers, updateUser } from "../core/users.ts";

function userLimitPatch(body: Record<string, unknown>) {
  const patch: { dailyLimit?: number | null; analysisLimit?: number | null; uploadLimit?: number | null } = {};
  for (const [field, label] of [
    ["dailyLimit", "每日标注上限"],
    ["analysisLimit", "每日剧本分析上限"],
    ["uploadLimit", "每日文件导入上限"],
  ] as const) {
    if (field in body) patch[field] = parseAdminInteger(body[field], label);
  }
  return patch;
}

/** 管理后台接口:由 app.ts 中间件统一校验管理员账号会话 */
export function adminRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { store, config } = deps;

  app.get("/audit", async (c) => {
    const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit")) || 200));
    return c.json(await recentEvents(store, limit));
  });

  app.get("/security", async (c) => c.json(await securitySummary(store)));

  app.get("/overview", async (c) => {
    const [scripts, annotationCount, analysisCount, users, settings] = await Promise.all([
      store.list("script:"),
      countAnnotatedScripts(store),
      countAnalyzedScripts(store),
      listUsers(store),
      getSettings(store),
    ]);
    const annotateLimit = settings.defaultDailyLimit ?? config.dailyAnnotateLimit;
    const uploadLimit = settings.uploadLimit ?? config.dailyUploadLimit;
    const analysisLimit = settings.analysisLimit ?? config.dailyAnalysisLimit;
    const usageOf = async (
      slug: string,
      limits: { annotate: number; analyze: number; upload: number },
    ) => ({
      annotate: { used: await getUsedToday(store, slug, "annotate"), limit: limits.annotate },
      analyze: { used: await getUsedToday(store, slug, "analyze"), limit: limits.analyze },
      upload: { used: await getUsedToday(store, slug, "upload"), limit: limits.upload },
    });
    const todayUsage = [];
    for (const u of users) {
      todayUsage.push({
        name: u.name,
        enabled: u.enabled,
        ...(await usageOf(u.slug, {
          annotate: u.dailyLimit ?? annotateLimit,
          analyze: u.analysisLimit ?? analysisLimit,
          upload: u.uploadLimit ?? uploadLimit,
        })),
      });
    }
    const sharedU = await usageOf("__shared__", {
      annotate: annotateLimit,
      analyze: analysisLimit,
      upload: uploadLimit,
    });
    if (sharedU.annotate.used || sharedU.analyze.used || sharedU.upload.used) {
      todayUsage.push({ name: "共享口令", enabled: true, ...sharedU });
    }
    // 每个任务当前生效的模型(仪表盘列全部,而非只标注)
    const models = LLM_TASKS.map((task) => {
      const p = resolvePreset(settings, task);
      return {
        task,
        label: TASK_LABELS[task],
        preset: p ? `${p.name} · ${p.providerName}` : "默认 / .env",
        model: p?.model ?? config.model,
        provider: p?.provider ?? config.provider,
        openaiFormat: p?.provider === "openai" ? p.openaiFormat : config.openaiCompatFormat,
        configured: p ? Boolean(p.apiKey) : Boolean(activeLlmKey(config)),
      };
    });
    return c.json({
      scriptCount: scripts.length,
      annotationCount,
      analysisCount,
      userCount: users.length,
      providerCount: settings.providers.length,
      presetCount: settings.presets.length,
      todayUsage,
      models,
    });
  });

  // 剧本审阅:全局缓存池(各用户书架的并集 + 无主缓存),管理员可查看与彻底删除。
  app.get("/scripts", async (c) => {
    const fingerprint = annotationConfigFingerprint(await effectiveConfig(store, config));
    return c.json(await listAllScripts(store, fingerprint));
  });

  app.delete("/scripts/:id", async (c) => {
    const id = c.req.param("id");
    const doc = await loadScript(store, id);
    await deleteScript(store, id);
    await recordAction(
      store,
      c,
      "delete-script",
      doc ? `${doc.title}(${id})·后台彻底删除` : `${id}·后台彻底删除`,
    );
    return c.json({ ok: true });
  });

  // 一次性迁移:把现有缓存剧本复制进每个用户书架(列表隔离上线后让老用户保留旧剧本)。
  app.post("/migrate-library", async (c) => {
    const result = await copyAllScriptsToAllUsers(store);
    return c.json({ ok: true, ...result });
  });

  // 列表绝不返回密码哈希与盐
  app.get("/users", async (c) => {
    const settings = await getSettings(store);
    const users = await listUsers(store);
    const annotateLimit = settings.defaultDailyLimit ?? config.dailyAnnotateLimit;
    const analysisLimit = settings.analysisLimit ?? config.dailyAnalysisLimit;
    const uploadLimit = settings.uploadLimit ?? config.dailyUploadLimit;
    const result = [];
    for (const u of users) {
      result.push({
        slug: u.slug,
        name: u.name,
        dailyLimit: u.dailyLimit ?? null,
        analysisLimit: u.analysisLimit ?? null,
        uploadLimit: u.uploadLimit ?? null,
        enabled: u.enabled,
        isAdmin: u.isAdmin,
        createdAt: u.createdAt,
        usedToday: await getUsedToday(store, u.slug, "annotate"),
        usedAnalysisToday: await getUsedToday(store, u.slug, "analyze"),
        usedUploadToday: await getUsedToday(store, u.slug, "upload"),
        effectiveLimit: u.dailyLimit ?? annotateLimit,
        effectiveAnalysisLimit: u.analysisLimit ?? analysisLimit,
        effectiveUploadLimit: u.uploadLimit ?? uploadLimit,
      });
    }
    return c.json(result);
  });

  app.post("/users", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    let limits;
    try {
      limits = userLimitPatch(body);
    } catch (error) {
      if (error instanceof AdminSettingsInputError) return c.json({ error: error.message }, 400);
      throw error;
    }
    const result = await createUser(store, {
      name: String(body.name ?? ""),
      password: String(body.password ?? ""),
      dailyLimit: limits.dailyLimit ?? null,
      analysisLimit: limits.analysisLimit ?? null,
      uploadLimit: limits.uploadLimit ?? null,
      isAdmin: Boolean(body.isAdmin),
    });
    if ("error" in result) return c.json(result, 400);
    return c.json({ ok: true, slug: result.slug, name: result.name });
  });

  app.put("/users/:slug", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const patch: {
      dailyLimit?: number | null;
      analysisLimit?: number | null;
      uploadLimit?: number | null;
      enabled?: boolean;
      password?: string;
      isAdmin?: boolean;
    } = {};
    try {
      Object.assign(patch, userLimitPatch(body));
    } catch (error) {
      if (error instanceof AdminSettingsInputError) return c.json({ error: error.message }, 400);
      throw error;
    }
    if ("enabled" in body) patch.enabled = Boolean(body.enabled);
    if ("isAdmin" in body) patch.isAdmin = Boolean(body.isAdmin);
    if (typeof body.password === "string" && body.password) patch.password = body.password;
    const user = await updateUser(store, c.req.param("slug"), patch);
    if (user === null) return c.json({ error: "用户不存在" }, 404);
    if ("error" in user) return c.json(user, 400);
    return c.json({ ok: true });
  });

  app.delete("/users/:slug", async (c) => {
    const result = await deleteUser(store, c.req.param("slug"));
    if (result === null) return c.json({ error: "用户不存在" }, 404);
    if ("error" in result) return c.json(result, 400);
    return c.json({ ok: true });
  });

  return app;
}
