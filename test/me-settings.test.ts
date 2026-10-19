import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import {
  resolveTaskConfig,
  type AdminSettings,
} from "../src/core/settings.ts";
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

class CountingSettingsStore extends MemoryStore {
  settingsReads = 0;

  override async get(key: string): Promise<string | null> {
    if (key === "config:settings") this.settingsReads += 1;
    return super.get(key);
  }
}

const NOW = "2026-08-16T00:00:00.000Z";
const EXPIRES_AT = "2999-01-01T00:00:00.000Z";

function config(): AppConfig {
  return loadConfig({
    ACCESS_TOKEN: "shared-reader-token",
    ANNOTATE_PROVIDER: "openai",
    OPENAI_COMPAT_BASE_URL: "https://env.example/v1",
    OPENAI_COMPAT_FORMAT: "chat",
    OPENAI_COMPAT_API_KEY: "env-key",
    ANNOTATE_MODEL: "env-model",
    DAILY_ANNOTATE_LIMIT: "31",
    DAILY_UPLOAD_LIMIT: "9",
    DAILY_ANALYSIS_LIMIT: "11",
    CHUNK_SIZE: "40",
  });
}

async function seedIdentity(
  store: KVStore,
  input: { slug: string; name: string; token: string; dailyLimit: number | null; isAdmin?: boolean },
): Promise<void> {
  await putJson(store, `user:${input.slug}`, {
    slug: input.slug,
    name: input.name,
    passwordHash: "unused",
    salt: "00",
    dailyLimit: input.dailyLimit,
    analysisLimit: null,
    uploadLimit: null,
    enabled: true,
    isAdmin: input.isAdmin ?? false,
    createdAt: NOW,
  });
  await putJson(store, `session:${input.token}`, {
    slug: input.slug,
    createdAt: NOW,
    expiresAt: EXPIRES_AT,
  });
}

test("/api/me 返回精确 DTO，且限额按管理员 > 用户 > 后台 > 环境优先", async () => {
  const store = new MemoryStore();
  const appConfig = config();
  const userToken = "pia-s-me-reader";
  const adminToken = "pia-s-me-admin";
  await seedIdentity(store, {
    slug: "reader",
    name: "读者",
    token: userToken,
    dailyLimit: 5,
  });
  await seedIdentity(store, {
    slug: "admin",
    name: "管理员",
    token: adminToken,
    dailyLimit: 2,
    isAdmin: true,
  });
  await putJson(store, "config:settings", {
    defaultDailyLimit: 17,
    bookmarkletImportEnabled: false,
  });
  const app = createApp({ store, config: appConfig });

  const explicit = await app.request("/api/me", {
    headers: { authorization: `Bearer ${userToken}` },
  });
  assert.equal(explicit.status, 200);
  assert.deepEqual(await explicit.json(), {
    name: "读者",
    isAdmin: false,
    used: 0,
    limit: 5,
    bookmarkletImportEnabled: false,
    bookmarklet: { status: "none", expiresAt: null },
  });

  await seedIdentity(store, {
    slug: "reader",
    name: "读者",
    token: userToken,
    dailyLimit: null,
  });
  const globalDefault = await app.request("/api/me", {
    headers: { authorization: `Bearer ${userToken}` },
  });
  assert.equal(globalDefault.status, 200);
  assert.equal((await globalDefault.json() as { limit: number }).limit, 17);

  await putJson(store, "config:settings", {
    defaultDailyLimit: null,
    bookmarkletImportEnabled: false,
  });
  const environmentDefault = await app.request("/api/me", {
    headers: { authorization: `Bearer ${userToken}` },
  });
  assert.equal(environmentDefault.status, 200);
  assert.equal((await environmentDefault.json() as { limit: number }).limit, 31);

  const admin = await app.request("/api/me", {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(admin.status, 200);
  assert.equal((await admin.json() as { limit: number }).limit, 0);
});

function taskSettings(): AdminSettings {
  return {
    providers: [
      {
        id: "provider-default",
        name: "默认供应商",
        provider: "openai",
        baseUrl: "https://default.example/v1/",
        apiKey: "default-key",
        openaiFormat: "responses",
      },
      {
        id: "provider-assigned",
        name: "任务供应商",
        provider: "anthropic",
        baseUrl: "https://assigned.example/",
        apiKey: "assigned-key",
        openaiFormat: "chat",
      },
    ],
    presets: [
      {
        id: "preset-default",
        name: "默认模型",
        providerId: "provider-default",
        model: "default-model",
      },
      {
        id: "preset-assigned",
        name: "任务模型",
        providerId: "provider-assigned",
        model: "assigned-model",
      },
    ],
    defaultPreset: "preset-default",
    assignments: { structure: "preset-assigned" },
    defaultDailyLimit: 13,
    uploadLimit: 7,
    analysisLimit: 8,
    chunkSize: 23,
    openaiReasoningEffort: "medium",
    annotationStarterChunkSize: 6,
    annotationFollowupChunkSize: 12,
    annotationPrefetchConcurrency: 2,
    moderateUploads: true,
    bookmarkletImportEnabled: true,
    updatedAt: NOW,
  };
}

test("resolveTaskConfig 纯解析任务分配 > 默认预设 > 环境回落，且不修改 base", () => {
  const base = config();
  const original = { ...base };
  const settings = taskSettings();

  const assigned = resolveTaskConfig(base, settings, "structure");
  assert.equal(assigned.provider, "anthropic");
  assert.equal(assigned.model, "assigned-model");
  assert.equal(assigned.anthropicBaseUrl, "https://assigned.example");
  assert.equal(assigned.anthropicApiKey, "assigned-key");
  assert.equal(assigned.dailyUploadLimit, 7);

  const fromDefault = resolveTaskConfig(base, settings, "analysis");
  assert.equal(fromDefault.provider, "openai");
  assert.equal(fromDefault.model, "default-model");
  assert.equal(fromDefault.openaiCompatBaseUrl, "https://default.example/v1");
  assert.equal(fromDefault.openaiCompatApiKey, "default-key");
  assert.equal(fromDefault.openaiCompatFormat, "responses");
  assert.equal(fromDefault.dailyAnalysisLimit, 8);

  const fromEnvironment = resolveTaskConfig(
    base,
    { ...settings, providers: [], presets: [], defaultPreset: null, assignments: {} },
    "moderate",
  );
  assert.equal(fromEnvironment.provider, "openai");
  assert.equal(fromEnvironment.model, "env-model");
  assert.equal(fromEnvironment.openaiCompatApiKey, "env-key");
  assert.equal(fromEnvironment.dailyAnnotateLimit, 13);

  assert.deepEqual(base, original);
  assert.notStrictEqual(assigned, base);
  assert.notStrictEqual(fromDefault, base);
  assert.notStrictEqual(fromEnvironment, base);
});

test("文件上传每次请求只读取一次 settings 快照", async () => {
  const store = new CountingSettingsStore();
  const accessToken = "upload-snapshot-token";
  const app = createApp({
    store,
    config: loadConfig({ ACCESS_TOKEN: accessToken }),
  });
  const form = new FormData();
  form.set("file", new File(["甲：这是一段用于验证单次设置快照的测试台词。"], "snapshot.txt", {
    type: "text/plain",
  }));

  const response = await app.request("/api/import-file", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}` },
    body: form,
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /上传结构化任务未配置可用模型/);
  assert.equal(store.settingsReads, 1);
});
