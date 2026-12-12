import { Hono } from "hono";
import { adminJson } from "../http/admin-input.ts";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { activeLlmKey } from "../config.ts";
import { adminText, parseAdminBoolean, parseAdminInteger } from "../core/admin-settings.ts";
import { countAnnotatedScripts } from "../core/annotation-cache.ts";
import { countAnalyzedScripts } from "../core/analysis-cache.ts";
import { recentEvents, securitySummary } from "../core/audit.ts";
import { recordAction } from "../http/audit.ts";
import { copyAllScriptsToAllUsers } from "../core/library.ts";
import { getUsedToday, resolveEffectiveQuota, todayStr } from "../core/quota.ts";
import { deleteScript, listAllScripts, loadScript } from "../core/script-service.ts";
import type { StudioRunner } from "../core/studio-runner.ts";
import {
  getSettings,
  LLM_TASKS,
  resolvePreset,
  resolveTtsConfig,
  TASK_LABELS,
} from "../core/settings.ts";
import { ttsEnabled } from "../core/tts.ts";
import { createUser, deleteUser, listUsers, updateUser, userToIdentity } from "../core/users.ts";

/** 批量删除一次最多几本;剧本号是数字或 up-xxx,不含冒号(否则会串到别的命名空间) */
const BULK_DELETE_MAX = 200;
const SCRIPT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 审计里的账号变更摘要:只写改了哪几项,不写密码 */
function describeUserPatch(patch: Parameters<typeof updateUser>[2]): string {
  const parts: string[] = [];
  if (patch.name !== undefined) parts.push("修改用户名");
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

/** 每个用户并行读最多四类配额，六个工作协程共用 24 路 I/O 上限，保持输入顺序。 */
async function mapUsage<T, R>(users: T[], read: (user: T) => Promise<R>): Promise<R[]> {
  const rows = Array.from<R>({ length: users.length });
  let cursor = 0;
  async function worker() {
    while (cursor < users.length) {
      const index = cursor++;
      rows[index] = await read(users[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(users.length, 6) }, worker));
  return rows;
}

/** 管理后台接口:由 app.ts 中间件统一校验管理员账号会话 */
export function adminRoutes(deps: AppDeps, studio?: StudioRunner): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;

  app.get("/audit", async (c) => {
    const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit")) || 200));
    return c.json(await recentEvents(store, limit));
  });

  app.get("/security", async (c) => c.json(await securitySummary(store)));

  app.get("/overview", async (c) => {
    const day = todayStr();
    const [scripts, annotationCount, analysisCount, users, settings] = await Promise.all([
      store.list("script:"),
      countAnnotatedScripts(store),
      countAnalyzedScripts(store),
      listUsers(store),
      getSettings(store),
    ]);
    const ttsConfig = resolveTtsConfig(config, settings);
    const global = {
      annotate: settings.defaultDailyLimit ?? config.dailyAnnotateLimit,
      analyze: settings.analysisLimit ?? config.dailyAnalysisLimit,
      upload: settings.uploadLimit ?? config.dailyUploadLimit,
      tts: ttsConfig.dailyTtsLimit,
    };
    const todayUsage = await mapUsage([...users, null], async (user) => {
      const slug = user?.slug ?? "__shared__";
      const limits = user ? resolveEffectiveQuota(user, global) : global;
      const read = async (kind: keyof typeof global) => ({
        used: await getUsedToday(store, slug, kind, day), limit: limits[kind],
      });
      const [annotate, analyze, upload, tts] = await Promise.all([
        read("annotate"), read("analyze"), read("upload"), read("tts"),
      ]);
      return { name: user?.name ?? "共享口令", enabled: user?.enabled ?? true, annotate, analyze, upload, tts };
    });
    const shared = todayUsage[users.length];
    if (!shared.annotate.used && !shared.analyze.used && !shared.upload.used && !shared.tts.used) todayUsage.pop();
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
        configured: !!(p ? p.apiKey : activeLlmKey(config)),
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
    if (studio) await studio.remove(id, () => deleteScript(store, id));
    else await deleteScript(store, id);
    await recordAction(
      store,
      c,
      "delete-script",
      doc ? `${doc.title}(${id})·后台彻底删除` : `${id}·后台彻底删除`,
    );
  }

  app.delete("/scripts/:id", async (c) => {
    if (!SCRIPT_ID_RE.test(c.req.param("id"))) return c.json({ error: "剧本编号无效" }, 400);
    await purgeScript(c, c.req.param("id"));
    return c.json({ ok: true });
  });

  // 批量彻底删除(清理用):逐本删,某本失败不影响其余,回报哪些删掉了、哪些失败。
  app.post("/scripts/delete", async (c) => {
    const body = await adminJson(c);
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
    await adminJson(c, true);
    const result = await copyAllScriptsToAllUsers(store);
    await recordAction(store, c, "change-settings", `维护工具:复制现有剧本给所有用户(新增 ${result.added} 条)`);
    return c.json({ ok: true, ...result });
  });

  // 列表绝不返回密码哈希与盐
  app.get("/users", async (c) => {
    const day = todayStr();
    const [settings, users] = await Promise.all([getSettings(store), listUsers(store)]);
    const global = {
      annotate: settings.defaultDailyLimit ?? config.dailyAnnotateLimit,
      analyze: settings.analysisLimit ?? config.dailyAnalysisLimit,
      upload: settings.uploadLimit ?? config.dailyUploadLimit,
      tts: settings.ttsDailyLimit ?? config.dailyTtsLimit,
    };
    const result = await mapUsage(users, async (u) => {
      const [usedToday, usedAnalysisToday, usedUploadToday] = await Promise.all([
        getUsedToday(store, u.slug, "annotate", day),
        getUsedToday(store, u.slug, "analyze", day),
        getUsedToday(store, u.slug, "upload", day),
      ]);
      const { slug, name, dailyLimit, analysisLimit, uploadLimit, isAdmin } = userToIdentity(u);
      const effective = resolveEffectiveQuota(u, global);
      return {
        slug, name, dailyLimit, analysisLimit, uploadLimit, isAdmin,
        enabled: u.enabled, createdAt: u.createdAt,
        usedToday, usedAnalysisToday, usedUploadToday,
        effectiveLimit: effective.annotate,
        effectiveAnalysisLimit: effective.analyze,
        effectiveUploadLimit: effective.upload,
      };
    });
    return c.json(result);
  });

  app.post("/users", async (c) => {
    const body = await adminJson(c);
    const limits = userLimitPatch(body);
    const result = await createUser(store, {
      name: adminText(body.name),
      password: adminText(body.password),
      dailyLimit: limits.dailyLimit ?? null,
      analysisLimit: limits.analysisLimit ?? null,
      uploadLimit: limits.uploadLimit ?? null,
      isAdmin: "isAdmin" in body && parseAdminBoolean(body.isAdmin, "isAdmin"),
    });
    if ("error" in result) return c.json(result, 400);
    await recordAction(store, c, "manage-user", `新建 ${result.name}${result.isAdmin ? "(管理员)" : ""}`);
    return c.json({ ok: true, slug: result.slug, name: result.name });
  });

  app.put("/users/:slug", async (c) => {
    const body = await adminJson(c);
    const patch: Parameters<typeof updateUser>[2] = userLimitPatch(body);
    if (typeof body.name === "string") patch.name = body.name;
    if ("enabled" in body) patch.enabled = parseAdminBoolean(body.enabled, "enabled");
    if ("isAdmin" in body) patch.isAdmin = parseAdminBoolean(body.isAdmin, "isAdmin");
    if (typeof body.password === "string" && body.password) patch.password = body.password;
    if (c.req.param("slug") === c.get("identity").slug && (patch.enabled === false || patch.isAdmin === false)) {
      return c.json({ error: "不能停用当前账号或取消自己的管理员权限" }, 400);
    }
    const user = await updateUser(store, c.req.param("slug"), patch);
    if (user === null) return c.json({ error: "用户不存在" }, 404);
    if ("error" in user) return c.json(user, 400);
    await recordAction(store, c, "manage-user", `${user.name}:${describeUserPatch(patch)}`);
    return c.json({ ok: true });
  });

  app.delete("/users/:slug", async (c) => {
    if (c.req.param("slug") === c.get("identity").slug) return c.json({ error: "不能删除当前管理员账号" }, 400);
    const result = await deleteUser(store, c.req.param("slug"));
    if (result === null) return c.json({ error: "用户不存在" }, 404);
    if ("error" in result) return c.json(result, 400);
    await recordAction(store, c, "manage-user", `删除 ${result.name}`);
    return c.json({ ok: true });
  });

  return app;
}
