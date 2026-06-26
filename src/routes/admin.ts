import { Hono } from "hono";
import type { AppDeps } from "../app.ts";
import { activeLlmKey } from "../config.ts";
import { recentEvents, recordAction, securitySummary } from "../core/audit.ts";
import { copyAllScriptsToAllUsers } from "../core/library.ts";
import { probeModel, probeProvider } from "../core/llm-probe.ts";
import { getUsedToday } from "../core/quota.ts";
import { deleteScript, listAllScripts, loadScript } from "../core/script-service.ts";
import {
  deleteProvider,
  deletePreset,
  getSettings,
  LLM_TASKS,
  type LlmProviderConfig,
  type LlmPreset,
  maskKey,
  newProviderId,
  newPresetId,
  presetToConfig,
  resolvePreset,
  saveSettings,
  TASK_LABELS,
  upsertProvider,
  upsertPreset,
} from "../core/settings.ts";
import { createUser, deleteUser, listUsers, updateUser } from "../core/users.ts";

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
    const [scripts, annotations, anScore, anProb, anOvw, users, settings] = await Promise.all([
      store.list("script:"),
      store.list("ann:"),
      store.list("an-score:"),
      store.list("an-aiprob:"),
      store.list("an-ovw:"),
      listUsers(store),
      getSettings(store),
    ]);
    const annotateLimit = settings.defaultDailyLimit ?? config.dailyAnnotateLimit;
    const uploadLimit = settings.uploadLimit ?? config.dailyUploadLimit;
    const analysisLimit = settings.analysisLimit ?? config.dailyAnalysisLimit;
    const usageOf = async (slug: string, perUserAnnotate: number) => ({
      annotate: { used: await getUsedToday(store, slug, "annotate"), limit: perUserAnnotate },
      analyze: { used: await getUsedToday(store, slug, "analyze"), limit: analysisLimit },
      upload: { used: await getUsedToday(store, slug, "upload"), limit: uploadLimit },
    });
    const todayUsage = [];
    for (const u of users) {
      todayUsage.push({
        name: u.name,
        enabled: u.enabled,
        ...(await usageOf(u.slug, u.dailyLimit ?? annotateLimit)),
      });
    }
    const sharedU = await usageOf("__shared__", annotateLimit);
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
        configured: p ? p.provider === "codex" || Boolean(p.apiKey) : Boolean(activeLlmKey(config)),
      };
    });
    return c.json({
      scriptCount: scripts.length,
      annotationCount: annotations.length,
      analysisCount: anScore.length + anProb.length + anOvw.length,
      userCount: users.length,
      providerCount: settings.providers.length,
      presetCount: settings.presets.length,
      todayUsage,
      models,
    });
  });

  // 剧本审阅:全局缓存池(各用户书架的并集 + 无主缓存),管理员可查看与彻底删除。
  app.get("/scripts", async (c) => c.json(await listAllScripts(store)));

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

  app.get("/settings", async (c) => {
    const s = await getSettings(store);
    const providerById = new Map(s.providers.map((p) => [p.id, p]));
    return c.json({
      providers: s.providers.map((p) => ({
        id: p.id,
        name: p.name,
        provider: p.provider,
        baseUrl: p.baseUrl,
        apiKeyMasked: p.provider === "codex" ? "ChatGPT OAuth" : maskKey(p.apiKey),
        hasKey: p.provider === "codex" || Boolean(p.apiKey),
        modelCount: s.presets.filter((m) => m.providerId === p.id).length,
      })),
      presets: s.presets.map((p) => {
        const provider = providerById.get(p.providerId);
        return {
          id: p.id,
          name: p.name,
          providerId: p.providerId,
          model: p.model,
          providerName: provider?.name ?? "供应商已删除",
          provider: provider?.provider ?? null,
          hasKey: provider ? provider.provider === "codex" || Boolean(provider.apiKey) : false,
        };
      }),
      defaultPreset: s.defaultPreset,
      assignments: s.assignments,
      tasks: LLM_TASKS.map((t) => ({ key: t, label: TASK_LABELS[t] })),
      defaultDailyLimit: s.defaultDailyLimit,
      uploadLimit: s.uploadLimit,
      analysisLimit: s.analysisLimit,
      chunkSize: s.chunkSize,
      moderateUploads: s.moderateUploads !== false,
      updatedAt: s.updatedAt,
      envDefaults: {
        provider: config.provider,
        model: config.model,
        baseUrl:
          config.provider === "openai"
            ? config.openaiCompatBaseUrl
            : config.provider === "anthropic"
              ? config.anthropicBaseUrl
              : "",
        apiKeyMasked:
          config.provider === "codex"
            ? "ChatGPT OAuth"
            : maskKey(config.provider === "openai" ? config.openaiCompatApiKey : config.anthropicApiKey),
        dailyLimit: config.dailyAnnotateLimit,
        uploadLimit: config.dailyUploadLimit,
        analysisLimit: config.dailyAnalysisLimit,
        chunkSize: config.chunkSize,
      },
    });
  });

  const intLimit = (v: unknown) =>
    v === null || v === "" ? null : Math.max(0, Math.floor(Number(v) || 0));

  // 全局参数(模型相关走 /presets、/assignments、/default-preset)
  app.put("/settings", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const patch: Parameters<typeof saveSettings>[1] = {};
    if ("defaultDailyLimit" in body) patch.defaultDailyLimit = intLimit(body.defaultDailyLimit);
    if ("uploadLimit" in body) patch.uploadLimit = intLimit(body.uploadLimit);
    if ("analysisLimit" in body) patch.analysisLimit = intLimit(body.analysisLimit);
    if ("chunkSize" in body) {
      const v = body.chunkSize;
      patch.chunkSize = v === null || v === "" ? null : Math.max(1, Math.floor(Number(v) || 0));
    }
    if ("moderateUploads" in body) patch.moderateUploads = Boolean(body.moderateUploads);
    await saveSettings(store, patch);
    return c.json({ ok: true });
  });

  /* ── AI 供应商 + 模型管理 ── */

  // 新建或更新供应商;Codex 使用服务器上的 ChatGPT OAuth，不需要地址和 Key
  app.post("/providers", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const id = String(body.id ?? "").trim() || newProviderId();
    const name = String(body.name ?? "").trim();
    const provider =
      body.provider === "anthropic" ? "anthropic" : body.provider === "codex" ? "codex" : "openai";
    const baseUrl = provider === "codex" ? "" : String(body.baseUrl ?? "").trim().replace(/\/+$/, "");
    let apiKey = provider === "codex" ? "" : String(body.apiKey ?? "").trim();
    if (!name) return c.json({ error: "请填写供应商名称" }, 400);
    if (provider === "openai" && !/^https?:\/\//.test(baseUrl)) {
      return c.json({ error: "OpenAI 兼容协议必须填写 Base URL(http/https)" }, 400);
    }
    if (baseUrl && !/^https?:\/\//.test(baseUrl)) {
      return c.json({ error: "Base URL 必须以 http(s):// 开头" }, 400);
    }
    if (provider !== "codex" && !apiKey) {
      const existing = (await getSettings(store)).providers.find((p) => p.id === id);
      if (existing?.apiKey) apiKey = existing.apiKey;
      else return c.json({ error: "请填写 API Key" }, 400);
    }
    const vendor: LlmProviderConfig = { id, name, provider, baseUrl, apiKey };
    await upsertProvider(store, vendor);
    return c.json({ ok: true, id });
  });

  app.delete("/providers/:id", async (c) => {
    await deleteProvider(store, c.req.param("id"));
    return c.json({ ok: true });
  });

  // 测试供应商连通性 + 拉取可用模型;apiKey/baseUrl 留空且带 id 时沿用已存配置(可测已保存的供应商)
  app.post("/provider-probe", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const provider =
      body.provider === "anthropic" ? "anthropic" : body.provider === "codex" ? "codex" : "openai";
    let baseUrl = String(body.baseUrl ?? "").trim();
    let apiKey = String(body.apiKey ?? "").trim();
    const id = String(body.id ?? "").trim();
    if (provider !== "codex" && id && (!apiKey || !baseUrl)) {
      const existing = (await getSettings(store)).providers.find((p) => p.id === id);
      if (existing) {
        if (!apiKey) apiKey = existing.apiKey;
        if (!baseUrl) baseUrl = existing.baseUrl;
      }
    }
    return c.json(await probeProvider({ provider, baseUrl, apiKey }));
  });

  // 测试某个具体模型是否真正可用:走与标注相同的客户端发一次极小请求
  app.post("/preset-probe", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const id = String(body.id ?? "").trim();
    const s = await getSettings(store);
    const preset = s.presets.find((p) => p.id === id);
    const provider = preset && s.providers.find((p) => p.id === preset.providerId);
    if (!preset || !provider) return c.json({ ok: false, message: "模型不存在或供应商已删除" }, 400);
    if (provider.provider !== "codex" && !provider.apiKey) {
      return c.json({ ok: false, message: "该供应商未配置 API Key" });
    }
    const cfg = presetToConfig(config, {
      ...preset,
      providerName: provider.name,
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
    });
    return c.json(await probeModel(cfg));
  });

  // 新建或更新模型条目;供应商信息由 providerId 复用
  app.post("/presets", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const id = String(body.id ?? "").trim() || newPresetId();
    const providerId = String(body.providerId ?? "").trim();
    const model = String(body.model ?? "").trim();
    const name = String(body.name ?? "").trim() || model;
    if (!providerId) return c.json({ error: "请选择供应商" }, 400);
    if (!model) return c.json({ error: "请填写模型 ID" }, 400);
    const settings = await getSettings(store);
    if (!settings.providers.some((p) => p.id === providerId)) {
      return c.json({ error: "供应商不存在或已删除" }, 400);
    }
    const preset: LlmPreset = { id, name, providerId, model };
    await upsertPreset(store, preset);
    return c.json({ ok: true, id });
  });

  app.delete("/presets/:id", async (c) => {
    await deletePreset(store, c.req.param("id"));
    return c.json({ ok: true });
  });

  // 默认预设(任务未单独指定时用);id 为空 = 清空,回落 .env
  app.put("/default-preset", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    await saveSettings(store, { defaultPreset: body.id ? String(body.id) : null });
    return c.json({ ok: true });
  });

  // 任务 → 预设分配;某任务值为空 = 用默认预设
  app.put("/assignments", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const s = await getSettings(store);
    const assignments = { ...s.assignments };
    for (const t of LLM_TASKS) {
      if (t in body) assignments[t] = body[t] ? String(body[t]) : null;
    }
    await saveSettings(store, { assignments });
    return c.json({ ok: true });
  });

  // 列表绝不返回密码哈希与盐
  app.get("/users", async (c) => {
    const settings = await getSettings(store);
    const users = await listUsers(store);
    const result = [];
    for (const u of users) {
      result.push({
        slug: u.slug,
        name: u.name,
        dailyLimit: u.dailyLimit,
        enabled: u.enabled,
        isAdmin: u.isAdmin,
        createdAt: u.createdAt,
        usedToday: await getUsedToday(store, u.slug, "annotate"),
        effectiveLimit: u.dailyLimit ?? settings.defaultDailyLimit ?? config.dailyAnnotateLimit,
      });
    }
    return c.json(result);
  });

  app.post("/users", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const dailyLimit =
      body.dailyLimit === null || body.dailyLimit === undefined || body.dailyLimit === ""
        ? null
        : Math.max(0, Math.floor(Number(body.dailyLimit) || 0));
    const result = await createUser(store, {
      name: String(body.name ?? ""),
      password: String(body.password ?? ""),
      dailyLimit,
      isAdmin: Boolean(body.isAdmin),
    });
    if ("error" in result) return c.json(result, 400);
    return c.json({ ok: true, slug: result.slug, name: result.name });
  });

  app.put("/users/:slug", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const patch: {
      dailyLimit?: number | null;
      enabled?: boolean;
      password?: string;
      isAdmin?: boolean;
    } = {};
    if ("dailyLimit" in body) {
      patch.dailyLimit =
        body.dailyLimit === null || body.dailyLimit === ""
          ? null
          : Math.max(0, Math.floor(Number(body.dailyLimit) || 0));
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
    await deleteUser(store, c.req.param("slug"));
    return c.json({ ok: true });
  });

  return app;
}
