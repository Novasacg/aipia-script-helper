import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { annotationCacheIdentity, annotationCacheKey } from "../src/core/annotation-cache.ts";
import { fetchArticleDetail } from "../src/core/fetcher.ts";
import { addToLibrary } from "../src/core/library.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { listLibraryScripts } from "../src/core/script-service.ts";
import { putJson, type KVStore } from "../src/storage/types.ts";
import type { ScriptDoc } from "../src/types.ts";

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();
  async get(key: string) { return this.data.get(key) ?? null; }
  async put(key: string, value: string) { this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
  async list(prefix: string) { return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort(); }
}
const NOW = "2026-08-16T00:00:00.000Z";

async function seedUser(store: KVStore, slug: string, isAdmin = false) {
  await putJson(store, `user:${slug}`, { slug, name: slug, passwordHash: "x", salt: "00", dailyLimit: null, analysisLimit: null, uploadLimit: null, enabled: true, isAdmin, createdAt: NOW });
  await putJson(store, `session:pia-s-${slug}`, { slug, createdAt: NOW, expiresAt: "2999-01-01T00:00:00.000Z" });
}

const script = (id: string): ScriptDoc => ({
  id, url: `https://m.aipiaxi.com/article/${id}/detail`, title: `剧本 ${id}`, description: "", source: "public-fetch",
  fetchedAt: NOW, parserVersion: PARSER_VERSION, contentHash: `hash-${id}`, maybeTruncated: false,
  roles: [{ name: "甲", roleId: "a", colorIndex: 0, lineCount: 1 }],
  paragraphs: [{ id: "p1", index: 0, type: "dialogue", role: "甲", text: "台词" }],
});

test("普通 JSON 接口请求体超过 1MB 返回 413", async () => {
  const store = new MemoryStore();
  await seedUser(store, "reader");
  const app = createApp({ store, config: loadConfig({}) });
  const res = await app.request("/api/scripts", {
    method: "POST",
    headers: { authorization: "Bearer pia-s-reader", "content-type": "application/json" },
    body: JSON.stringify({ url: "1", pad: "x".repeat(1024 * 1024 + 10) }),
  });
  assert.equal(res.status, 413);
  assert.equal(((await res.json()) as { code: string }).code, "payload_too_large");
});

test("花钱接口按账号短时限流,管理员不受限", async () => {
  const store = new MemoryStore();
  await seedUser(store, "reader");
  await seedUser(store, "admin", true);
  const app = createApp({ store, config: loadConfig({}) });
  const post = (who: string) => app.request("/api/analysis/nope", {
    method: "POST", headers: { authorization: `Bearer pia-s-${who}`, "content-type": "application/json" }, body: "{}",
  });
  for (let i = 0; i < 6; i++) assert.notEqual((await post("reader")).status, 429);
  const limited = await post("reader");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal(((await limited.json()) as { code: string }).code, "rate_limited");
  for (let i = 0; i < 8; i++) assert.notEqual((await post("admin")).status, 429);
});

test("爱Pia戏 auth-key 来自环境变量,不再写在代码里", async (t) => {
  const seen: (string | null)[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("auth-key"));
    return new Response(JSON.stringify({ code: 0, data: { content: "<p>甲:台词</p>", name: "t", tag: ["历史", 3, " 轮本 "] } }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  createApp({ store: new MemoryStore(), config: loadConfig({ AIPIAXI_API_AUTH_KEY: "env-key-test" }) });
  const detail = await fetchArticleDetail("123");
  assert.deepEqual(detail.upstreamTags, ["历史", "轮本"]);
  createApp({ store: new MemoryStore(), config: loadConfig({}) });
  await fetchArticleDetail("123").catch(() => {});
  assert.deepEqual(seen, ["env-key-test", null]);
});

test("书架「已标注」只在当前标注配置下确有缓存时显示", async () => {
  const store = new MemoryStore();
  await seedUser(store, "reader");
  const doc = script("500");
  await putJson(store, "script:500", doc);
  await addToLibrary(store, "reader", "500");
  const identity = await annotationCacheIdentity(doc, "fp-old");
  await putJson(store, await annotationCacheKey("500", identity), { ...identity, annotations: [], complete: true, generatedAt: NOW });
  assert.equal((await listLibraryScripts(store, "reader", "fp-old"))[0].hasAnnotations, true);
  assert.equal((await listLibraryScripts(store, "reader", "fp-new"))[0].hasAnnotations, false);
});
