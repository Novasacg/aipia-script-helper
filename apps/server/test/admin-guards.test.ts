import assert from "node:assert/strict";
import { Hono } from "hono";
import { SSEStreamingApi } from "hono/streaming";
import { test, vi } from "vite-plus/test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { lookupGeo, securitySummary } from "../src/core/audit.ts";
import { consumeQuota, getUsedToday, refundQuota, todayStr } from "../src/core/quota.ts";
import { getSettings, saveSettings } from "../src/core/settings.ts";
import { createSession, createUser } from "../src/core/users.ts";
import { streamAnalysis } from "../src/http/analysis-stream.ts";
import { clientIp } from "../src/http/audit.ts";
import type { AppEnv } from "../src/http/context.ts";
import { parseFontAssetBase, rewriteFontCss } from "../src/http/font-assets.ts";
import { createRateLimitChecker } from "../src/http/rate-limit.ts";
import { putJson } from "../src/storage/types.ts";
import { MemoryStore } from "./memory-store.ts";

async function adminFixture() {
  const store = new MemoryStore();
  const config = loadConfig({});
  const user = await createUser(store, {
    name: "admin", password: "test-pass", dailyLimit: 3, uploadLimit: 4, analysisLimit: 5, isAdmin: true,
  });
  assert.ok(!("error" in user));
  const token = await createSession(store, user.slug, user);
  const app = createApp({ store, config });
  const request = (path: string, method = "GET", body?: unknown) => app.request(`/api/admin/${path}`, {
    method, headers: { authorization: `Bearer ${token}` }, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { store, app, request, token, user };
}

test("管理接口拒绝非法 JSON、非对象及非布尔开关，错误响应不缓存", async () => {
  const { store, request } = await adminFixture();
  for (const [path, method, body] of [
    ["settings", "PUT", "{"], ["settings", "PUT", "[]"], ["providers", "POST", "null"],
    ["default-preset", "PUT", ""], ["assignments", "PUT", "false"], ["users/admin", "PUT", "{}oops"],
    ["users", "POST", { name: "guest", password: "123456", isAdmin: "false" }],
    ["users/admin", "PUT", { enabled: "false" }], ["users/admin", "PUT", { isAdmin: "false" }],
    ["settings", "PUT", { moderateUploads: "false" }], ["settings", "PUT", { bookmarkletImportEnabled: 1 }],
    ["settings", "PUT", { annotationCurve: "true" }], ["tts", "PUT", { enabled: "false" }],
    ["tts", "PUT", { director: "false" }], ["tts", "PUT", { clearApiKey: "false" }],
    ["tts-voices", "POST", { refresh: "false" }], ["provider-probe", "POST", { explicitBaseUrl: "false" }],
  ] as const) {
    const res = await request(path, method, body);
    assert.equal(res.status, 400, `${path}: ${JSON.stringify(body)}`);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
  assert.deepEqual(await store.list("user:"), ["user:admin"]);
  assert.equal(await store.get("config:settings"), null);
  assert.equal((await request("settings", "PUT", { moderateUploads: false })).status, 200);
  assert.equal((await getSettings(store)).moderateUploads, false);
  assert.equal((await request("tts-voices", "POST")).status, 200);
});

test("默认预设和任务分配在写锁内校验，非法 ID 不产生部分写入，null 可解除", async () => {
  const { store, request } = await adminFixture();
  await saveSettings(store, {
    providers: [{ id: "p", name: "中转", provider: "openai", openaiFormat: "chat", baseUrl: "http://127.0.0.1/v1", apiKey: "test" }],
    presets: [{ id: "m", providerId: "p", model: "model", name: "模型" }],
    defaultPreset: "m", assignments: { analysis: "m" },
  });
  const original = await store.get("config:settings");
  for (const id of ["missing", "", false, 1, undefined]) {
    assert.equal((await request("default-preset", "PUT", { id })).status, 400);
  }
  assert.equal((await request("assignments", "PUT", { analysis: null, annotate: "missing" })).status, 400);
  assert.equal(await store.get("config:settings"), original);
  const read = vi.spyOn(store, "get");
  assert.equal((await request("assignments", "PUT", { analysis: null, annotate: "m" })).status, 200);
  assert.equal(read.mock.calls.filter(([key]) => key === "config:settings").length, 1);
  assert.equal((await request("default-preset", "PUT", { id: null })).status, 200);
  const settings = await getSettings(store);
  assert.equal(settings.defaultPreset, null);
  assert.deepEqual(settings.assignments, { analysis: null, annotate: "m" });
});

test("管理员生效额度一致，保留个人配置，后台批量配额查询最多 24 路", async () => {
  const { store, app, request, token, user } = await adminFixture();
  for (let i = 0; i < 12; i++) {
    await putJson(store, `user:u${i}`, { ...user, slug: `u${i}`, name: `u${i}`, isAdmin: false });
  }
  const original = store.get.bind(store);
  let peak = 0;
  let active = 0;
  vi.spyOn(store, "get").mockImplementation(async (key) => {
    if (!key.startsWith("quota:")) return original(key);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return original(key);
  });
  const headers = { authorization: `Bearer ${token}` };
  const me = await app.request("/api/me", { headers });
  assert.equal(me.headers.get("cache-control"), "private, no-store");
  type Quotas = Record<string, { limit: number }>;
  const profile = await me.json() as { quotas: Quotas };
  const users = await (await request("users")).json() as Array<Record<string, number | boolean>>;
  const row = users.find((u) => u.isAdmin);
  assert.ok(row);
  assert.deepEqual([row.dailyLimit, row.uploadLimit, row.analysisLimit], [3, 4, 5]);
  assert.deepEqual([row.effectiveLimit, row.effectiveUploadLimit, row.effectiveAnalysisLimit], [0, 0, 0]);
  const overview = await (await request("overview")).json() as { todayUsage: Array<Quotas & { name: string }> };
  const admin = overview.todayUsage.find((u) => u.name === user.name);
  assert.ok(admin);
  for (const kind of ["annotate", "analyze", "upload", "tts"]) {
    assert.equal(profile.quotas[kind].limit, 0);
    assert.equal(admin[kind].limit, 0);
  }
  assert.ok(peak > 1 && peak <= 24);
  assert.equal((await app.request("/api/scripts")).headers.get("cache-control"), "private, no-store");
  assert.equal((await app.request("/api/scripts", { headers })).headers.get("cache-control"), "private, no-cache");
  assert.equal((await app.request("/api/tags/vocabulary", { headers })).headers.get("cache-control"), "private, max-age=300");
});

test("设置和配额损坏拒绝读改写，告警不打印原始密钥，旧扁平配置仍可读", async (t) => {
  const store = new MemoryStore();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  t.onTestFinished(() => { warn.mockRestore(); });
  await putJson(store, "config:settings", { llm: { provider: "anthropic", baseUrl: "", model: "old", apiKey: "private-key" } });
  assert.equal((await getSettings(store)).presets[0].model, "old");
  for (const bad of ['{"apiKey":"private-key"', "[]", "null", '{"providers":{}}']) {
    await store.put("config:settings", bad);
    await assert.rejects(saveSettings(store, { defaultDailyLimit: 1 }), /损坏/);
    assert.equal(await store.get("config:settings"), bad);
  }
  const key = `quota:__shared__:annotate:${todayStr()}`;
  for (const bad of ["{", '{"used":-1}', '{"used":"4"}']) {
    await store.put(key, bad);
    await assert.rejects(consumeQuota(store, "__shared__", "annotate", 10), /损坏/);
    await assert.rejects(refundQuota(store, "__shared__", "annotate"), /损坏/);
    await assert.rejects(getUsedToday(store, "__shared__", "annotate"), /损坏/);
    assert.equal(await store.get(key), bad);
  }
  assert.ok(warn.mock.calls.length);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls), /private-key/);
});

test("非法整数与越界端口明确回退，显式零配额仍表示不限", async (t) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  t.onTestFinished(() => { warn.mockRestore(); });
  const config = loadConfig({
    PORT: "65536", DAILY_ANNOTATE_LIMIT: "0.5", DAILY_UPLOAD_LIMIT: "-2",
    DAILY_ANALYSIS_LIMIT: "0", DAILY_TTS_LIMIT: "1e-2", CHUNK_SIZE: "2.5", ANTHROPIC_API_KEY: "do-not-log",
  });
  assert.deepEqual([config.port, config.dailyAnnotateLimit, config.dailyUploadLimit, config.dailyAnalysisLimit,
    config.dailyTtsLimit, config.chunkSize], [4173, 10, 5, 0, 100, 40]);
  assert.equal(loadConfig({ PORT: "0" }).port, 4173);
  assert.equal(loadConfig({ PORT: "65535" }).port, 65535);
  assert.equal(warn.mock.calls.length, 6);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls), /do-not-log/);
});

test("仅信任回环或指定代理追加的合法末跳，兼容无 socket 的请求", async () => {
  const app = new Hono<AppEnv>();
  app.get("/", (c) => {
    c.set("config", loadConfig({ LISTEN_HOST: "0.0.0.0", TRUST_PROXY: c.req.header("trust") }));
    return c.text(clientIp(c));
  });
  const ip = async (remoteAddress?: string, trust = "", forwarded = "192.0.2.1, 192.0.2.2") => {
    const response = await app.request("/", { headers: { "x-forwarded-for": forwarded, trust } },
      { incoming: { socket: { remoteAddress } } });
    return response.text();
  };
  assert.equal(await ip("10.0.0.1"), "10.0.0.1");
  assert.equal(await ip("10.0.0.1", "10.0.0.1,10.0.0.2"), "192.0.2.2");
  assert.equal(await ip("::ffff:127.0.0.1"), "192.0.2.2");
  assert.equal(await ip("::1", "0"), "::1");
  assert.equal(await ip("127.0.0.1", "", "invalid"), "127.0.0.1");
  assert.equal(await ip(), "192.0.2.2");
});

test("限流容量有界，活跃键不被冲掉，窗口结束后释放", async (t) => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
  t.onTestFinished(() => { clock.mockRestore(); });
  const check = createRateLimitChecker({ windowMs: 1000, perUser: 1 });
  const c = (slug: string) => ({ get: () => ({ slug }) }) as unknown as Parameters<typeof check>[0];
  for (let i = 0; i < 10_000; i++) assert.equal(check(c(String(i))), 0);
  assert.ok(check(c("overflow")) > 0);
  assert.ok(check(c("1")) > 0);
  clock.mockReturnValue(101_000);
  assert.equal(check(c("overflow")), 0);
  assert.equal(check(c("1")), 0);
});

test("七天共享窗口排除未知、本地及过期地区，同时保留历史详情", async () => {
  const store = new MemoryStore();
  const region = (days: number) => ({ region: "地区", lastIp: "ip", lastAt: new Date(Date.now() - days * 86400_000).toISOString(), count: 1 });
  const regions = { unknown: region(0), local: region(0), one: region(1), two: region(8) };
  await putJson(store, "seclogin:u", { slug: "u", name: "用户", regions });
  const row = (await securitySummary(store))[0];
  assert.equal(row.flagged, false);
  assert.equal(row.regions.length, 4);
  await putJson(store, "seclogin:u", { slug: "u", name: "用户", regions: { ...regions, two: region(6) } });
  assert.equal((await securitySummary(store))[0].flagged, true);
});

test("归属地查询默认关闭，显式启用走 HTTPS，过期缓存更新，内网不出站", async (t) => {
  const store = new MemoryStore();
  const ip = "203.0.113.1";
  const fetchMock = vi.fn(async (_url: string, _options: RequestInit) =>
    Response.json({ success: true, country: "甲", region: "乙", city: "丙" }));
  vi.stubGlobal("fetch", fetchMock);
  t.onTestFinished(() => { vi.unstubAllGlobals(); });
  await putJson(store, `geo:${ip}`, { regionKey: "old", cachedAt: Date.now() - 31 * 86400_000 });
  assert.equal((await lookupGeo(store, ip)).regionKey, "unknown");
  assert.equal((await lookupGeo(store, "192.168.1.1", true)).regionKey, "local");
  assert.equal(fetchMock.mock.calls.length, 0);
  assert.equal((await lookupGeo(store, ip, true)).regionKey, "甲/乙");
  assert.equal((await lookupGeo(store, ip, true)).regionKey, "甲/乙");
  assert.equal(fetchMock.mock.calls.length, 1);
  assert.match(fetchMock.mock.calls[0][0], /^https:\/\//);
  assert.equal(fetchMock.mock.calls[0][1].redirect, "error");
});

test("字体 CDN 地址规范化且 CSS 字符串加引号，拒绝控制字符和凭据", () => {
  assert.equal(parseFontAssetBase("https://cdn.example/a\nb"), null);
  assert.equal(parseFontAssetBase("https://user@cdn.example"), null);
  const parsed = parseFontAssetBase('https://CDN.example:443/a b")/');
  assert.equal(parsed?.base, "https://cdn.example/a%20b%22)");
  const css = rewriteFontCss('src:url(/fonts/a.woff2) format("woff2")', parsed!.base);
  assert.equal(css, 'src:url("https://cdn.example/a%20b%22)/fonts/a.woff2") format("woff2"),url("/fonts/a.woff2") format("woff2")');
});

test("已鉴权音频沿用专用缓存头，未登录响应强制禁用缓存", async () => {
  const { app, token } = await adminFixture();
  app.get("/api/admin/fixture-audio", (c) => c.body(new Uint8Array([1]), 200, {
    "content-type": "audio/mpeg", "cache-control": "private, max-age=86400",
  }));
  const path = "/api/admin/fixture-audio";
  const ok = await app.request(path, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(ok.headers.get("cache-control"), "private, max-age=86400");
  assert.equal((await app.request(path)).headers.get("cache-control"), "private, no-store");
});

test("分析 SSE 慢连接同一时间最多写入一个心跳，恢复后继续发送", async (t) => {
  vi.useFakeTimers();
  const block = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let pings = 0;
  const writer = vi.spyOn(SSEStreamingApi.prototype, "writeSSE").mockImplementation(async ({ event }) => {
    if (event === "ping" && ++pings === 2) await block.promise;
  });
  t.onTestFinished(() => {
    writer.mockRestore();
    vi.useRealTimers();
  });
  const app = new Hono<AppEnv>();
  app.get("/", (c) => streamAnalysis(c, async () => {
    await finish.promise;
    return { error: "结束测试", status: 404 };
  }));
  const response = await app.request("/");
  await vi.advanceTimersByTimeAsync(60_000);
  assert.equal(pings, 2);
  block.resolve();
  await vi.advanceTimersByTimeAsync(15_000);
  assert.equal(pings, 3);
  finish.resolve();
  await response.text();
  await vi.advanceTimersByTimeAsync(15_000);
  assert.equal(pings, 3);
});
