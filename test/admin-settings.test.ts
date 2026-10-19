import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { isOpenAIReasoningEffort, loadConfig, type AppConfig } from "../src/config.ts";
import { resolvePresetProbeConfig, resolveProviderProbeInput } from "../src/core/admin-settings.ts";
import { configForTask, getSettings, LLM_TASKS } from "../src/core/settings.ts";
import { putJson, type KVStore } from "../src/storage/types.ts";

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.data.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}

class DelayedMemoryStore extends MemoryStore {
  override async get(key: string): Promise<string | null> {
    await delay(3);
    return super.get(key);
  }

  override async put(key: string, value: string): Promise<void> {
    await delay(3);
    await super.put(key, value);
  }
}

const ADMIN_TOKEN = "pia-s-admin-settings";
const ADMIN_HEADERS = {
  authorization: `Bearer ${ADMIN_TOKEN}`,
  "content-type": "application/json",
};
const NOW = "2026-08-16T00:00:00.000Z";

function config(): AppConfig {
  return loadConfig({
    ACCESS_TOKEN: "shared-reader-token",
    ANNOTATE_PROVIDER: "openai",
    OPENAI_COMPAT_BASE_URL: "https://env.example/v1/",
    OPENAI_COMPAT_FORMAT: "responses",
    OPENAI_COMPAT_API_KEY: "environment-secret-5678",
    ANNOTATE_MODEL: "env-model",
    DAILY_ANNOTATE_LIMIT: "21",
    DAILY_UPLOAD_LIMIT: "9",
    DAILY_ANALYSIS_LIMIT: "11",
    CHUNK_SIZE: "44",
    OPENAI_REASONING_EFFORT: "high",
    ANNOTATION_STARTER_CHUNK_SIZE: "7",
    ANNOTATION_FOLLOWUP_CHUNK_SIZE: "17",
    ANNOTATION_PREFETCH_CONCURRENCY: "4",
  });
}

async function seedAdmin(store: KVStore): Promise<void> {
  await putJson(store, "user:admin", {
    slug: "admin",
    name: "管理员",
    passwordHash: "unused",
    salt: "00",
    dailyLimit: null,
    analysisLimit: null,
    uploadLimit: null,
    enabled: true,
    isAdmin: true,
    createdAt: NOW,
  });
  await putJson(store, `session:${ADMIN_TOKEN}`, {
    slug: "admin",
    createdAt: NOW,
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
}

test("reasoning effort:环境变量支持 xhigh 和 max，未知值保持安全默认", () => {
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    assert.equal(isOpenAIReasoningEffort(effort), true);
    assert.equal(loadConfig({ OPENAI_REASONING_EFFORT: effort }).openaiReasoningEffort, effort);
  }
  for (const value of [undefined, null, "", "maximum", "MAX", 1, {}, ["max"]]) {
    assert.equal(isOpenAIReasoningEffort(value), false);
  }
  assert.equal(loadConfig({ OPENAI_REASONING_EFFORT: "maximum" }).openaiReasoningEffort, "high");
});

test("admin settings:xhigh 和 max 保存重读后用于四类任务和模型测试，空值恢复服务器默认", async () => {
  const store = new MemoryStore();
  await seedAdmin(store);
  await putJson(store, "config:settings", {
    providers: [{
      id: "vendor", name: "测试供应商", provider: "openai", baseUrl: "https://vendor.example/v1",
      apiKey: "test-only", openaiFormat: "chat",
    }],
    presets: [{ id: "model", name: "测试模型", providerId: "vendor", model: "test-model" }],
    defaultPreset: "model",
  });
  const base = config();
  const app = createApp({ store, config: base });
  const patch = (openaiReasoningEffort: unknown) => app.request("/api/admin/settings", {
    method: "PUT", headers: ADMIN_HEADERS, body: JSON.stringify({ openaiReasoningEffort }),
  });
  for (const { effort, reset } of ["xhigh", "max"].flatMap((effort) => [null, ""].map((reset) => ({ effort, reset })))) {
    assert.equal((await patch(effort)).status, 200);
    assert.equal((await getSettings(store)).openaiReasoningEffort, effort);
    const view = await app.request("/api/admin/settings", { headers: ADMIN_HEADERS });
    assert.equal((await view.json() as { openaiReasoningEffort: unknown }).openaiReasoningEffort, effort);
    const probe = await resolvePresetProbeConfig(store, base, { id: "model" });
    assert.equal(probe.ok, true);
    assert.equal(probe.config.openaiReasoningEffort, effort);
    assert.equal(probe.config.model, "test-model");
    for (const task of LLM_TASKS) {
      assert.deepEqual(await configForTask(store, base, task), probe.config, `${task} 应与模型测试使用相同配置`);
    }
    assert.equal(base.openaiReasoningEffort, "high", "解析不得修改环境配置对象");
    assert.equal((await patch(reset)).status, 200);
    assert.equal((await getSettings(store)).openaiReasoningEffort, null);
    const resetProbe = await resolvePresetProbeConfig(store, base, { id: "model" });
    assert.equal(resetProbe.ok, true);
    assert.equal(resetProbe.config.openaiReasoningEffort, "high");
    for (const task of LLM_TASKS) {
      assert.equal((await configForTask(store, base, task)).openaiReasoningEffort, "high");
    }
  }
});

test("admin settings:非法思考档位返回 400，保留此前设置", async () => {
  const store = new MemoryStore();
  await seedAdmin(store);
  await putJson(store, "config:settings", { openaiReasoningEffort: "max" });
  const app = createApp({ store, config: config() });
  for (const value of ["maximum", "MAX", " ", 1, false, {}, ["max"]]) {
    const response = await app.request("/api/admin/settings", {
      method: "PUT", headers: ADMIN_HEADERS,
      body: JSON.stringify({ openaiReasoningEffort: value, chunkSize: 99 }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "思考强度必须为 low、medium、high、xhigh 或 max" });
    const settings = await getSettings(store);
    assert.equal(settings.openaiReasoningEffort, "max");
    assert.equal(settings.chunkSize, null, "无效请求不得局部落库");
  }
});

test("admin settings:GET 返回精确公开 DTO 且不泄露原始 API Key", async () => {
  const store = new MemoryStore();
  await seedAdmin(store);
  await putJson(store, "config:settings", {
    providers: [{
      id: "provider-a",
      name: "主供应商",
      provider: "openai",
      baseUrl: "https://vendor.example/v1",
      apiKey: "vendor-secret-1234",
      openaiFormat: "responses",
    }],
    presets: [{ id: "model-a", name: "主模型", providerId: "provider-a", model: "model-id" }],
    defaultPreset: "model-a",
    assignments: { annotate: "model-a", analysis: null },
    defaultDailyLimit: 12,
    uploadLimit: 6,
    analysisLimit: 7,
    chunkSize: 33,
    openaiReasoningEffort: "medium",
    annotationStarterChunkSize: 8,
    annotationFollowupChunkSize: 16,
    annotationPrefetchConcurrency: 2,
    moderateUploads: false,
    bookmarkletImportEnabled: true,
    updatedAt: NOW,
  });
  const app = createApp({ store, config: config() });

  const response = await app.request("/api/admin/settings", { headers: ADMIN_HEADERS });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, {
    providers: [{
      id: "provider-a",
      name: "主供应商",
      provider: "openai",
      baseUrl: "https://vendor.example/v1",
      openaiFormat: "responses",
      apiKeyMasked: "vendo…1234",
      hasKey: true,
      modelCount: 1,
    }],
    presets: [{
      id: "model-a",
      name: "主模型",
      providerId: "provider-a",
      model: "model-id",
      providerName: "主供应商",
      provider: "openai",
      openaiFormat: "responses",
      hasKey: true,
    }],
    defaultPreset: "model-a",
    assignments: { annotate: "model-a", analysis: null },
    tasks: [
      { key: "annotate", label: "台词标注" },
      { key: "analysis", label: "剧本分析" },
      { key: "aiStyle", label: "AI 写作判断", fallback: "analysis" },
      { key: "moderate", label: "上传审核" },
      { key: "structure", label: "上传结构化" },
      { key: "tag", label: "分类标签" },
      { key: "clutter", label: "制作信息识别", fallback: "tag" },
    ],
    defaultDailyLimit: 12,
    uploadLimit: 6,
    analysisLimit: 7,
    chunkSize: 33,
    openaiReasoningEffort: "medium",
    annotationStarterChunkSize: 8,
    annotationFollowupChunkSize: 16,
    annotationPrefetchConcurrency: 2,
    moderateUploads: false,
    bookmarkletImportEnabled: true,
    updatedAt: NOW,
    envDefaults: {
      provider: "openai",
      model: "env-model",
      baseUrl: "https://env.example/v1",
      openaiFormat: "responses",
      apiKeyMasked: "envir…5678",
      dailyLimit: 21,
      uploadLimit: 9,
      analysisLimit: 11,
      chunkSize: 44,
      openaiReasoningEffort: "high",
      annotationStarterChunkSize: 7,
      annotationFollowupChunkSize: 17,
      annotationPrefetchConcurrency: 4,
    },
  });
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes("vendor-secret-1234"), false);
  assert.equal(serialized.includes("environment-secret-5678"), false);
  assert.equal(serialized.includes('"apiKey"'), false);
});

test("admin settings:provider 新增空 Key 拒绝，编辑空 Key 沿用旧值", async () => {
  const store = new MemoryStore();
  await seedAdmin(store);
  const app = createApp({ store, config: config() });

  const missingKey = await app.request("/api/admin/providers", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({
      id: "provider-a",
      name: "供应商 A",
      provider: "openai",
      baseUrl: "https://vendor.example/v1",
      openaiFormat: "chat",
      apiKey: "",
    }),
  });
  assert.equal(missingKey.status, 400);
  assert.deepEqual(await missingKey.json(), { error: "请填写 API Key" });

  const created = await app.request("/api/admin/providers", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({
      id: "provider-a",
      name: "供应商 A",
      provider: "openai",
      baseUrl: "https://vendor.example/v1",
      openaiFormat: "responses",
      apiKey: "saved-secret-1234",
    }),
  });
  assert.equal(created.status, 200);
  assert.deepEqual(await created.json(), { ok: true, id: "provider-a" });

  const edited = await app.request("/api/admin/providers", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({
      id: "provider-a",
      name: "供应商 A（已编辑）",
      provider: "openai",
      baseUrl: "https://vendor-2.example/v1",
      openaiFormat: "chat",
      apiKey: "   ",
    }),
  });
  assert.equal(edited.status, 200);
  assert.deepEqual(await edited.json(), { ok: true, id: "provider-a" });

  assert.deepEqual((await getSettings(store)).providers, [{
    id: "provider-a",
    name: "供应商 A（已编辑）",
    provider: "openai",
    baseUrl: "https://vendor-2.example/v1",
    apiKey: "saved-secret-1234",
    openaiFormat: "chat",
  }]);
});

test("admin settings:provider probe 只在未显式请求协议时继承旧协议", async () => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", {
    providers: [
      {
        id: "provider-a",
        name: "供应商 A",
        provider: "openai",
        baseUrl: "https://sub2api.piaxi.fun/v1",
        apiKey: "saved-secret-1234",
        openaiFormat: "chat",
      },
      {
        id: "provider-b",
        name: "供应商 B",
        provider: "openai",
        baseUrl: "https://vendor-b.example/v1",
        apiKey: "saved-secret-b",
        openaiFormat: "responses",
      },
    ],
  });

  assert.deepEqual(await resolveProviderProbeInput(store, {
    id: "provider-a",
    provider: "openai",
    openaiFormat: "responses",
    baseUrl: "",
    apiKey: "",
  }), {
    provider: "openai",
    baseUrl: "https://sub2api.piaxi.fun/v1",
    apiKey: "saved-secret-1234",
    openaiFormat: "responses",
  });

  assert.deepEqual(await resolveProviderProbeInput(store, {
    id: "provider-a",
    provider: "openai",
    openaiFormat: "gemini",
    baseUrl: "https://sub2api.piaxi.fun/v1",
    apiKey: "",
  }), {
    provider: "openai",
    baseUrl: "https://sub2api.piaxi.fun/v1",
    apiKey: "saved-secret-1234",
    openaiFormat: "gemini",
  });

  assert.deepEqual(await resolveProviderProbeInput(store, {
    id: "provider-b",
    provider: "openai",
    baseUrl: "",
    apiKey: "new-secret",
  }), {
    provider: "openai",
    baseUrl: "https://vendor-b.example/v1",
    apiKey: "new-secret",
    openaiFormat: "responses",
  });

  assert.deepEqual(await resolveProviderProbeInput(store, {
    id: "provider-b",
    provider: "openai-chat",
    baseUrl: "",
    apiKey: "",
  }), {
    provider: "openai",
    baseUrl: "https://vendor-b.example/v1",
    apiKey: "saved-secret-b",
    openaiFormat: "chat",
  });
});

test("admin settings:provider-probe 路由用显式 Gemini 协议测试复用的旧 Key", async (t) => {
  const store = new MemoryStore();
  await seedAdmin(store);
  await putJson(store, "config:settings", {
    providers: [{
      id: "provider-a",
      name: "供应商 A",
      provider: "openai",
      baseUrl: "https://sub2api.piaxi.fun/v1",
      apiKey: "saved-secret-1234",
      openaiFormat: "chat",
    }],
  });
  let requestedUrl = "";
  let requestedHeaders: Headers | undefined;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    requestedUrl = input instanceof Request ? input.url : String(input);
    requestedHeaders = new Headers(init?.headers);
    return new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const app = createApp({ store, config: config() });

  const response = await app.request("/api/admin/provider-probe", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({
      id: "provider-a",
      provider: "openai",
      openaiFormat: "gemini",
      baseUrl: "https://sub2api.piaxi.fun/v1",
      apiKey: "",
    }),
  });

  assert.equal(response.status, 200);
  const body = await response.json() as { ok: boolean; models: string[]; message: string };
  assert.equal(body.ok, true);
  assert.deepEqual(body.models, ["gemini-2.5-pro"]);
  assert.match(body.message, /^连接正常\(.+\),发现 1 个模型。$/);
  assert.equal(requestedUrl, "https://sub2api.piaxi.fun/v1beta/models");
  assert.equal(requestedHeaders?.get("authorization"), "Bearer saved-secret-1234");
  assert.equal(requestedHeaders?.get("x-goog-api-key"), "saved-secret-1234");
});

test("admin settings:preset 缺少必填字段或引用不存在 provider 时返回 400", async () => {
  const store = new MemoryStore();
  await seedAdmin(store);
  await putJson(store, "config:settings", {
    providers: [{
      id: "provider-a",
      name: "供应商 A",
      provider: "openai",
      baseUrl: "https://vendor.example/v1",
      apiKey: "secret",
      openaiFormat: "chat",
    }],
  });
  const app = createApp({ store, config: config() });

  const noProvider = await app.request("/api/admin/presets", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({ model: "model-a" }),
  });
  assert.equal(noProvider.status, 400);
  assert.deepEqual(await noProvider.json(), { error: "请选择供应商" });

  const noModel = await app.request("/api/admin/presets", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({ providerId: "provider-a" }),
  });
  assert.equal(noModel.status, 400);
  assert.deepEqual(await noModel.json(), { error: "请填写模型 ID" });

  const missingProvider = await app.request("/api/admin/presets", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({ providerId: "provider-missing", model: "model-a" }),
  });
  assert.equal(missingProvider.status, 400);
  assert.deepEqual(await missingProvider.json(), { error: "供应商不存在或已删除" });
});

test("admin settings:删除 provider/preset 同步清理悬空 default 与 assignments", async () => {
  const store = new MemoryStore();
  await seedAdmin(store);
  await putJson(store, "config:settings", {
    providers: [
      {
        id: "provider-a",
        name: "供应商 A",
        provider: "openai",
        baseUrl: "https://a.example/v1",
        apiKey: "secret-a",
        openaiFormat: "chat",
      },
      {
        id: "provider-b",
        name: "供应商 B",
        provider: "anthropic",
        baseUrl: "https://b.example",
        apiKey: "secret-b",
        openaiFormat: "chat",
      },
    ],
    presets: [
      { id: "model-a", name: "模型 A", providerId: "provider-a", model: "model-a-id" },
      { id: "model-b", name: "模型 B", providerId: "provider-b", model: "model-b-id" },
    ],
    defaultPreset: "model-a",
    assignments: {
      annotate: "model-a",
      analysis: "model-b",
      moderate: "model-a",
      structure: null,
    },
  });
  const app = createApp({ store, config: config() });

  const providerDeleted = await app.request("/api/admin/providers/provider-a", {
    method: "DELETE",
    headers: ADMIN_HEADERS,
  });
  assert.equal(providerDeleted.status, 200);
  assert.deepEqual(await providerDeleted.json(), { ok: true });
  const afterProvider = await getSettings(store);
  assert.deepEqual(afterProvider.providers.map((item) => item.id), ["provider-b"]);
  assert.deepEqual(afterProvider.presets.map((item) => item.id), ["model-b"]);
  assert.equal(afterProvider.defaultPreset, "model-b");
  assert.deepEqual(afterProvider.assignments, {
    annotate: null,
    analysis: "model-b",
    moderate: null,
    structure: null,
  });

  const presetDeleted = await app.request("/api/admin/presets/model-b", {
    method: "DELETE",
    headers: ADMIN_HEADERS,
  });
  assert.equal(presetDeleted.status, 200);
  assert.deepEqual(await presetDeleted.json(), { ok: true });
  const afterPreset = await getSettings(store);
  assert.deepEqual(afterPreset.presets, []);
  assert.equal(afterPreset.defaultPreset, null);
  assert.deepEqual(afterPreset.assignments, {
    annotate: null,
    analysis: null,
    moderate: null,
    structure: null,
  });
});

test("admin settings:assignments 并发局部更新不丢失其他任务字段", async () => {
  const store = new DelayedMemoryStore();
  await seedAdmin(store);
  await putJson(store, "config:settings", {
    providers: [{
      id: "provider-a",
      name: "供应商 A",
      provider: "openai",
      baseUrl: "https://vendor.example/v1",
      apiKey: "secret",
      openaiFormat: "chat",
    }],
    presets: [
      { id: "model-a", name: "模型 A", providerId: "provider-a", model: "model-a-id" },
      { id: "model-b", name: "模型 B", providerId: "provider-a", model: "model-b-id" },
    ],
    defaultPreset: "model-a",
    assignments: { moderate: "model-a", structure: "model-b" },
  });
  const app = createApp({ store, config: config() });

  const [annotate, analysis] = await Promise.all([
    app.request("/api/admin/assignments", {
      method: "PUT",
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ annotate: "model-a" }),
    }),
    app.request("/api/admin/assignments", {
      method: "PUT",
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ analysis: "model-b" }),
    }),
  ]);

  assert.equal(annotate.status, 200);
  assert.equal(analysis.status, 200);
  assert.deepEqual(await annotate.json(), { ok: true });
  assert.deepEqual(await analysis.json(), { ok: true });
  assert.deepEqual((await getSettings(store)).assignments, {
    annotate: "model-a",
    analysis: "model-b",
    moderate: "model-a",
    structure: "model-b",
  });
});

test("admin settings:legacy Codex provider 与扁平 preset 会被过滤", async () => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", {
    providers: [{
      id: "codex-provider",
      name: "Codex 订阅",
      provider: "codex",
      baseUrl: "",
      apiKey: "legacy-codex-key",
    }],
    presets: [
      {
        id: "codex-modern",
        name: "Codex modern",
        providerId: "codex-provider",
        model: "gpt-codex",
      },
      {
        id: "codex-flat",
        name: "Codex flat",
        provider: "codex",
        baseUrl: "",
        apiKey: "legacy-flat-key",
        model: "gpt-codex",
      },
    ],
    defaultPreset: "codex-modern",
    assignments: { annotate: "codex-modern", overview: "codex-flat" },
  });

  const poolSettings = await getSettings(store);
  assert.deepEqual(poolSettings.providers, []);
  assert.deepEqual(poolSettings.presets, []);
  assert.equal(poolSettings.defaultPreset, null);
  assert.deepEqual(poolSettings.assignments, { annotate: null, analysis: null });
  assert.equal(JSON.stringify(poolSettings).includes("codex"), false);
});

test("admin settings:显式 analysis:null 不被旧分析任务分配重新激活", async () => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", {
    providers: [{
      id: "provider-a",
      name: "供应商 A",
      provider: "openai",
      baseUrl: "https://vendor.example/v1",
      apiKey: "secret",
      openaiFormat: "chat",
    }],
    presets: [{
      id: "legacy-analysis",
      name: "旧分析模型",
      providerId: "provider-a",
      model: "legacy-model",
    }],
    assignments: {
      analysis: null,
      overview: "legacy-analysis",
      score: "legacy-analysis",
      aiProb: "legacy-analysis",
    },
  });

  assert.deepEqual((await getSettings(store)).assignments, { analysis: null });
});

test("admin settings:legacy Codex llm 过滤后不留悬空引用", async () => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", {
    llm: {
      provider: "codex",
      baseUrl: "",
      apiKey: "legacy-default-key",
      model: "gpt-codex",
    },
    analysisLlm: {
      provider: "codex",
      baseUrl: "",
      apiKey: "legacy-analysis-key",
      model: "gpt-codex",
    },
  });

  const legacySettings = await getSettings(store);
  assert.deepEqual(legacySettings.providers, []);
  assert.deepEqual(legacySettings.presets, []);
  assert.equal(legacySettings.defaultPreset, null);
  assert.deepEqual(legacySettings.assignments, {});
  assert.equal(JSON.stringify(legacySettings).includes("codex"), false);
});

test("admin settings:显式 .env 默认在新增编辑删除模型和供应商后保持不变", async () => {
  const store = new MemoryStore();
  await seedAdmin(store);
  await putJson(store, "config:settings", {
    providers: ["a", "b"].map((id) => ({
      id: `provider-${id}`, name: `供应商 ${id}`, provider: "openai",
      baseUrl: `https://${id}.example/v1`, apiKey: `secret-${id}`, openaiFormat: "chat",
    })),
    presets: ["a", "b"].map((id) => ({
      id: `model-${id}`, name: `模型 ${id}`, providerId: `provider-${id}`, model: `model-${id}`,
    })),
    defaultPreset: null,
    assignments: { annotate: null },
  });
  const app = createApp({ store, config: config() });
  for (const [path, method, body] of [
    ["/presets", "POST", { id: "model-b", providerId: "provider-b", model: "model-b", name: "只改名称" }],
    ["/presets", "POST", { id: "model-c", providerId: "provider-a", model: "model-c" }],
    ["/presets/model-c", "DELETE", undefined],
    ["/providers/provider-b", "DELETE", undefined],
  ] as const) {
    const response = await app.request(`/api/admin${path}`, {
      method, headers: ADMIN_HEADERS, body: body && JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    assert.equal((await getSettings(store)).defaultPreset, null, `${method} ${path}`);
    const overview = await (await app.request("/api/admin/overview", { headers: ADMIN_HEADERS })).json() as {
      models: { model: string }[];
    };
    assert.ok(overview.models.every((model: { model: string }) => model.model === "env-model"));
  }
});

test("admin settings:非法配额和性能参数返回 400 且整次修改不落库", async () => {
  const store = new MemoryStore();
  await seedAdmin(store);
  await putJson(store, "config:settings", { defaultDailyLimit: 10, uploadLimit: 5, analysisLimit: 7 });
  const before = await store.get("config:settings");
  const app = createApp({ store, config: config() });
  for (const field of [
    "defaultDailyLimit", "uploadLimit", "analysisLimit", "chunkSize",
    "annotationStarterChunkSize", "annotationFollowupChunkSize", "annotationPrefetchConcurrency",
  ]) {
    for (const value of [-1, 1.5, "not-a-number", true]) {
      const response = await app.request("/api/admin/settings", {
        method: "PUT", headers: ADMIN_HEADERS,
        body: JSON.stringify({ moderateUploads: false, [field]: value }),
      });
      assert.equal(response.status, 400, `${field}: ${value}`);
      assert.match((await response.json() as { error: string }).error, /整数/);
      assert.equal(await store.get("config:settings"), before);
    }
  }
  const zeroChunk = await app.request("/api/admin/settings", {
    method: "PUT", headers: ADMIN_HEADERS, body: JSON.stringify({ chunkSize: 0 }),
  });
  assert.equal(zeroChunk.status, 400);
  const valid = await app.request("/api/admin/settings", {
    method: "PUT", headers: ADMIN_HEADERS,
    body: JSON.stringify({ defaultDailyLimit: 0, uploadLimit: null, analysisLimit: 12, chunkSize: 1 }),
  });
  assert.equal(valid.status, 200);
  const saved = await getSettings(store);
  assert.equal(saved.defaultDailyLimit, 0);
  assert.equal(saved.uploadLimit, null);
  assert.equal(saved.analysisLimit, 12);
  assert.equal(saved.chunkSize, 1);
});

test("admin users:新增和修改都拒绝负数和小数配额", async () => {
  const store = new MemoryStore();
  await seedAdmin(store);
  const before = await store.get("user:admin");
  const app = createApp({ store, config: config() });
  for (const field of ["dailyLimit", "analysisLimit", "uploadLimit"]) {
    for (const value of [-1, 1.5]) {
      for (const [path, method] of [["/users", "POST"], ["/users/admin", "PUT"]] as const) {
        const response = await app.request(`/api/admin${path}`, {
          method, headers: ADMIN_HEADERS,
          body: JSON.stringify({ name: "不得创建", password: "review-password", [field]: value }),
        });
        assert.equal(response.status, 400, `${method} ${field}: ${value}`);
        assert.match((await response.json() as { error: string }).error, /整数/);
        assert.equal(await store.get("user:admin"), before);
        assert.deepEqual(await store.list("user:"), ["user:admin"]);
      }
    }
  }
});
