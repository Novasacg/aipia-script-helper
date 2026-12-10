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
import { deleteStudioProject } from "../core/studio.ts";
import {
  getSettings,
  LLM_TASKS,
  resolvePreset,
  resolveTtsConfig,
  TASK_LABELS,
} from "../core/settings.ts";
import { ttsEnabled } from "../core/tts.ts";
import { createUser, deleteUser, listUsers, updateUser } from "../core/users.ts";

/** 批量删除一次最多几本;剧本号是数字或 up-xxx,不含冒号(否则会串到别的命名空间) */
const BULK_DELETE_MAX = 200;
const SCRIPT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 审计里的账号变更摘要:只写改了哪几项,不写密码 */
function describeUserPatch(patch: {
  dailyLimit?: number | null;
  analysisLimit?: number | null;
  uploadLimit?: number | null;
  enabled?: boolean;
  password?: string;
  isAdmin?: boolean;
}): string {
  const parts: string[] = [];
  if (patch.enabled !== undefined) parts.push(patch.enabled ? "启用" : "停用");
  if (patch.isAdmin !== undefined) parts.push(patch.isAdmin ? "设为管理员" : "取消管理员");
  if (patch.password !== undefined) parts.push("重置密码");
  if (patch.dailyLimit !== undefined || patch.analysisLimit !== undefined || patch.uploadLimit !== undefined) {
    parts.push("调整每日上限");
  }
  return parts.join("、") || "无变更";
}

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
    const ttsConfig = resolveTtsConfig(config, settings);
    const ttsLimit = ttsConfig.dailyTtsLimit;
    const usageOf = async (
      slug: string,
      limits: { annotate: number; analyze: number; upload: number; tts: number },
    ) => {
      const [annotate, analyze, upload, tts] = await Promise.all([
        getUsedToday(store, slug, "annotate"),
        getUsedToday(store, slug, "analyze"),
        getUsedToday(store, slug, "upload"),
        getUsedToday(store, slug, "tts"),
      ]);
      return {
        annotate: { used: annotate, limit: limits.annotate },
        analyze: { used: analyze, limit: limits.analyze },
        upload: { used: upload, limit: limits.upload },
        tts: { used: tts, limit: limits.tts },
      };
    };
    const [userUsage, sharedU] = await Promise.all([
      Promise.all(users.map(async (u) => ({
        name: u.name,
        enabled: u.enabled,
        ...(await usageOf(u.slug, {
          annotate: u.dailyLimit ?? annotateLimit,
          analyze: u.analysisLimit ?? analysisLimit,
          upload: u.uploadLimit ?? uploadLimit,
          tts: ttsLimit,
        })),
      }))),
      usageOf("__shared__", {
        annotate: annotateLimit,
        analyze: analysisLimit,
        upload: uploadLimit,
        tts: ttsLimit,
      }),
    ]);
    const todayUsage = [...userUsage];
    if (sharedU.annotate.used || sharedU.analyze.used || sharedU.upload.used || sharedU.tts.used) {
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
      ttsActive: ttsEnabled(ttsConfig),
      todayUsage,
      models,
    });
  });

  // 剧本审阅:全局缓存池(各用户书架的并集 + 无主缓存),管理员可查看与彻底删除。
  // 附带清理时要看的信息:谁的书架上有它、有没有剧本分析。书架和分析各扫一遍键再按本号分组,不逐本列目录。
  app.get("/scripts", async (c) => {
    const [scripts, libKeys, analysisKeys, studioKeys, users] = await Promise.all([
      listAllScripts(store),
      store.list("lib:"),
      store.list("an:"),
      store.list("studio:"),
      listUsers(store),
    ]);
    const names = new Map(users.map((u) => [u.slug, u.name]));
    const readers = new Map<string, { slug: string; name: string }[]>();
    for (const key of libKeys) {
      const [, slug, id] = key.split(":");
      if (!slug || !id) continue;
      const list = readers.get(id) ?? [];
      list.push({ slug, name: names.get(slug) ?? (slug === "__shared__" ? "共享口令" : slug) });
      readers.set(id, list);
    }
    const analyzed = new Set(analysisKeys.map((key) => key.split(":")[1]));
    const studios = new Set(studioKeys.map((key) => key.slice("studio:".length)));
    return c.json(scripts.map((s) => ({
      ...s,
      readers: readers.get(s.id) ?? [],
      hasAnalysis: analyzed.has(s.id),
      hasStudio: studios.has(s.id),
    })));
  });

  /** 彻底删除一本:本体、标注、分析、朗读音频、所有书架索引、制作台文件,并记操作日志。 */
  async function purgeScript(c: Parameters<typeof recordAction>[1], id: string): Promise<void> {
    const doc = await loadScript(store, id);
    await deleteScript(store, id);
    // 制作台的音频文件(KV 里的工程记录 deleteScript 已经删了)
    if (deps.blobs) await deleteStudioProject(store, deps.blobs, id);
    await recordAction(
      store,
      c,
      "delete-script",
      doc ? `${doc.title}(${id})·后台彻底删除` : `${id}·后台彻底删除`,
    );
  }

  app.delete("/scripts/:id", async (c) => {
    await purgeScript(c, c.req.param("id"));
    return c.json({ ok: true });
  });

  // 批量彻底删除(清理用):逐本删,某本失败不影响其余,回报哪些删掉了、哪些失败。
  app.post("/scripts/delete", async (c) => {
    const body = await c.req.json().catch(() => null) as { ids?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? [...new Set(body.ids)] : [];
    if (!ids.length || ids.length > BULK_DELETE_MAX || !ids.every((id) => typeof id === "string" && SCRIPT_ID_RE.test(id))) {
      return c.json({ error: `请选择 1–${BULK_DELETE_MAX} 本要删除的剧本` }, 400);
    }
    const deleted: string[] = [];
    const failed: { id: string; error: string }[] = [];
    for (const id of ids as string[]) {
      try {
        await purgeScript(c, id);
        deleted.push(id);
      } catch (err) {
        failed.push({ id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return c.json({ ok: failed.length === 0, deleted, failed });
  });

  // 一次性迁移:把现有缓存剧本复制进每个用户书架(列表隔离上线后让老用户保留旧剧本)。
  app.post("/migrate-library", async (c) => {
    const result = await copyAllScriptsToAllUsers(store);
    await recordAction(store, c, "change-settings", `维护工具:复制现有剧本给所有用户(新增 ${result.added} 条)`);
    return c.json({ ok: true, ...result });
  });

  // 列表绝不返回密码哈希与盐
  app.get("/users", async (c) => {
    const settings = await getSettings(store);
    const users = await listUsers(store);
    const annotateLimit = settings.defaultDailyLimit ?? config.dailyAnnotateLimit;
    const analysisLimit = settings.analysisLimit ?? config.dailyAnalysisLimit;
    const uploadLimit = settings.uploadLimit ?? config.dailyUploadLimit;
    const result = await Promise.all(users.map(async (u) => {
      const [usedToday, usedAnalysisToday, usedUploadToday] = await Promise.all([
        getUsedToday(store, u.slug, "annotate"),
        getUsedToday(store, u.slug, "analyze"),
        getUsedToday(store, u.slug, "upload"),
      ]);
      return {
        slug: u.slug,
        name: u.name,
        dailyLimit: u.dailyLimit ?? null,
        analysisLimit: u.analysisLimit ?? null,
        uploadLimit: u.uploadLimit ?? null,
        enabled: u.enabled,
        isAdmin: u.isAdmin,
        createdAt: u.createdAt,
        usedToday,
        usedAnalysisToday,
        usedUploadToday,
        effectiveLimit: u.dailyLimit ?? annotateLimit,
        effectiveAnalysisLimit: u.analysisLimit ?? analysisLimit,
        effectiveUploadLimit: u.uploadLimit ?? uploadLimit,
      };
    }));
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
    await recordAction(store, c, "manage-user", `新建 ${result.name}${result.isAdmin ? "(管理员)" : ""}`);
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
    await recordAction(store, c, "manage-user", `${user.name}:${describeUserPatch(patch)}`);
    return c.json({ ok: true });
  });

  app.delete("/users/:slug", async (c) => {
    const result = await deleteUser(store, c.req.param("slug"));
    if (result === null) return c.json({ error: "用户不存在" }, 404);
    if ("error" in result) return c.json(result, 400);
    await recordAction(store, c, "manage-user", `删除 ${result.name}`);
    return c.json({ ok: true });
  });

  return app;
}
