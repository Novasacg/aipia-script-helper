import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { loadConfig } from "../src/config.ts";
import {
  getAdminSettingsView, resolvePresetProbeConfig, resolveProviderProbeInput,
  upsertAdminPreset, upsertAdminProvider,
} from "../src/core/admin-settings.ts";
import { modelsEndpoint, probeModel, probeProvider } from "../src/core/llm-probe.ts";
import { getSettings, resolveTaskConfig } from "../src/core/settings.ts";
import { MemoryStore } from "./memory-store.ts";

const relay = {
  name: "自建中转", provider: "openai", openaiFormat: "chat",
  baseUrl: "http://10.1.2.3:8317/v1", apiKey: "123456789012",
} as const;

test("供应商保存和探测绑定协议、格式与来源，同源换路径及内网中转可沿用", async () => {
  const store = new MemoryStore();
  const id = await upsertAdminProvider(store, relay);
  const edit = { ...relay, id, apiKey: "" };
  for (const patch of [
    { baseUrl: "https://other.example/v1" }, { baseUrl: "http://10.1.2.3:8318/v1" },
    { baseUrl: "https://10.1.2.3:8317/v1" }, { provider: "anthropic" }, { openaiFormat: "responses" },
  ]) {
    await assert.rejects(upsertAdminProvider(store, { ...edit, ...patch }), /API Key/);
    await assert.rejects(resolveProviderProbeInput(store, { ...edit, ...patch }), /API Key/);
  }
  for (const baseUrl of ["ftp://relay.example", "http://user:pass@relay.example", "https://user@relay.example", "https://"]) {
    const input = { ...relay, id, baseUrl };
    await assert.rejects(upsertAdminProvider(store, input));
    await assert.rejects(resolveProviderProbeInput(store, input));
  }
  const sameOrigin = { ...edit, baseUrl: "HTTP://10.1.2.3:8317/v2/" };
  assert.equal((await resolveProviderProbeInput(store, sameOrigin)).apiKey, relay.apiKey);
  await upsertAdminProvider(store, sameOrigin);
  assert.equal((await resolveProviderProbeInput(store, { id })).baseUrl, "http://10.1.2.3:8317/v2");
  await upsertAdminProvider(store, { ...edit, baseUrl: "https://new.example/v1", apiKey: "updated" });
  assert.equal((await resolveProviderProbeInput(store, { id })).apiKey, "updated");
});

test("后台 Anthropic 空地址显式指向官方，Gemini 空地址使用官方 v1beta，切换中转需新密钥", async () => {
  const store = new MemoryStore();
  const base = loadConfig({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9999", ANTHROPIC_API_KEY: "env-only" });
  const provider = { name: "官方", provider: "anthropic", baseUrl: "", apiKey: "separate" };
  const id = await upsertAdminProvider(store, provider);
  const presetId = await upsertAdminPreset(store, { providerId: id, model: "claude" });
  const settings = await getSettings(store);
  assert.equal(resolveTaskConfig(base, settings, "analysis").anthropicBaseUrl, base.anthropicBaseUrl);
  const resolved = resolveTaskConfig(base, { ...settings, defaultPreset: presetId }, "analysis");
  assert.equal(resolved.anthropicBaseUrl, "https://api.anthropic.com");
  assert.equal(resolved.anthropicApiKey, "separate");
  const probe = await resolvePresetProbeConfig(store, base, { id: presetId });
  assert.ok(probe.ok);
  assert.equal(probe.config.anthropicBaseUrl, resolved.anthropicBaseUrl);
  assert.equal((await resolveProviderProbeInput(store, { id, baseUrl: "https://API.ANTHROPIC.com:443/" })).apiKey, "separate");
  await upsertAdminProvider(store, { ...provider, id, baseUrl: "http://127.0.0.1:9999" });
  await assert.rejects(resolveProviderProbeInput(store, { id, baseUrl: "", explicitBaseUrl: true }), /API Key/);
  const gemini = await upsertAdminProvider(store, { ...relay, openaiFormat: "gemini", baseUrl: "" });
  assert.equal(modelsEndpoint("openai", "", "gemini"), "https://generativelanguage.googleapis.com/v1beta/models");
  const same = await resolveProviderProbeInput(store, { id: gemini, baseUrl: "https://generativelanguage.googleapis.com/v1" });
  assert.equal(same.apiKey, relay.apiKey);
  await assert.rejects(resolveProviderProbeInput(store, { id: gemini, baseUrl: relay.baseUrl }), /API Key/);
});

test("后台短密钥只显示已配置，长密钥最多保留前四后三", async () => {
  const store = new MemoryStore();
  for (const length of [8, 9, 12, 13, 25]) {
    await upsertAdminProvider(store, { ...relay, apiKey: "a".repeat(length) });
  }
  const view = await getAdminSettingsView(store, loadConfig({ BREEZE_API_KEY: "short-key" }));
  assert.deepEqual(view.providers.map((p) => p.apiKeyMasked), ["已配置", "已配置", "已配置", "aaaa…aaa", "aaaa…aaa"]);
  assert.equal(view.tts.env.apiKeyMasked, "已配置");
});

test("列表探针拒绝 200 error、重定向和过大正文，错误消息与返回模型名脱敏", async (t) => {
  t.onTestFinished(() => { vi.unstubAllGlobals(); });
  const error = { error: { message: `${relay.apiKey} Bearer other-private x-api-key: other-secret` } };
  const queue = [
    Response.json(error), Response.json(error, { status: 401 }),
    new Response("x".repeat(1024 * 1024 + 1)),
    new Response("x".repeat(16 * 1024 + 1), { status: 400 }),
    Response.json({ data: [{ id: relay.apiKey }, { id: "model" }] }),
  ];
  const calls: RequestInit[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    calls.push(init);
    const next = queue.shift();
    if (!next) throw new Error(`api_key=secret2 ${relay.apiKey}`);
    return next;
  });
  for (let i = 0; i < 6; i++) {
    const result = await probeProvider(relay);
    assert.equal(result.ok, i === 4);
    assert.doesNotMatch(JSON.stringify(result), /123456789012|other-private|other-secret|secret2/);
    if (i === 2 || i === 3) assert.match(result.message, /过大/);
    if (i === 4) assert.ok(result.models.includes("model"));
  }
  assert.equal(calls.length, 6);
  assert.ok(calls.every((call) => call.redirect === "error"));
});

test("模型探针限制输出预算，仅接受未截断的 JSON 布尔确认", async (t) => {
  t.onTestFinished(() => { vi.unstubAllGlobals(); });
  const config = loadConfig({ ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_BASE_URL: relay.baseUrl, OPENAI_COMPAT_API_KEY: relay.apiKey });
  const cases = [
    ["{}", "stop", false], ["", "stop", false], ['{"ok":false}', "stop", false],
    ['{"ok":"true"}', "stop", false], ['{"ok":true}', "length", false],
    ['{"ok":true,"error":"failed"}', "stop", false], ['{"ok":true}', "stop", true],
  ] as const;
  for (const [content, finish_reason, expected] of cases) {
    let sent = 0;
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      assert.ok(typeof init.body === "string");
      sent = JSON.parse(init.body).max_tokens;
      const payload = { choices: [{ delta: { content }, finish_reason }] };
      return new Response(`data: ${JSON.stringify(payload)}\n\n`);
    });
    const result = await probeModel(config);
    assert.equal(result.ok, expected, result.message);
    assert.ok(sent > 0 && sent <= 1024);
  }
  vi.stubGlobal("fetch", async () => new Response(`denied ${relay.apiKey}`, { status: 401 }));
  const result = await probeModel(config);
  assert.equal(result.ok, false);
  assert.ok(!result.message.includes(relay.apiKey));
});

test("Anthropic SDK 探针实际发往官方，拒绝跳转并脱敏上游错误", async (t) => {
  const store = new MemoryStore();
  const providerId = await upsertAdminProvider(store, {
    name: "官方", provider: "anthropic", baseUrl: "", apiKey: "fixture-private",
  });
  const id = await upsertAdminPreset(store, { providerId, model: "claude" });
  const resolved = await resolvePresetProbeConfig(store, loadConfig({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9999" }), { id });
  assert.ok(resolved.ok);
  const requests: Array<{ url: string; init: RequestInit }> = [];
  t.onTestFinished(() => { vi.unstubAllGlobals(); });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push({ url: String(url), init });
    return Response.json({ type: "error", error: { type: "authentication_error", message: "denied fixture-private" } }, { status: 401 });
  });
  const result = await probeModel(resolved.config);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0].url).origin, "https://api.anthropic.com");
  assert.equal(requests[0].init.redirect, "error");
  assert.equal(new Headers(requests[0].init.headers).get("x-api-key"), "fixture-private");
  assert.ok(typeof requests[0].init.body === "string");
  assert.equal(JSON.parse(requests[0].init.body).max_tokens, 1024);
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.message, /fixture-private/);
});
