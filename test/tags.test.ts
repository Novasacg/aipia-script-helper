import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { addToLibrary } from "../src/core/library.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { deleteScript } from "../src/core/script-service.ts";
import {
  generateTags, loadTags, normalizeAiTags, parseManualTags, sampleScript, saveAiTags, tagVocabulary, TagValidationError,
} from "../src/core/tags.ts";
import type { LlmClient } from "../src/core/llm-types.ts";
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
const config = (): AppConfig => loadConfig({ ACCESS_TOKEN: "shared-reader-token", OPENAI_COMPAT_API_KEY: "k" });

function script(id: string, paragraphs = 3): ScriptDoc {
  return {
    id, url: `https://m.aipiaxi.com/article/${id}/detail`, title: `剧本 ${id}`, description: "测试简介",
    source: "public-fetch", fetchedAt: NOW, parserVersion: PARSER_VERSION, contentHash: `hash-${id}`, maybeTruncated: false,
    roles: [{ name: "甲", roleId: "role-a", colorIndex: 0, lineCount: paragraphs }],
    paragraphs: Array.from({ length: paragraphs }, (_, i) => ({ id: `p${i}`, index: i, type: "dialogue" as const, role: "甲", text: `第${i}句台词` })),
  };
}

async function seedUser(store: KVStore, slug: string, token: string, isAdmin = false) {
  await putJson(store, `user:${slug}`, {
    slug, name: slug, passwordHash: "x", salt: "00", dailyLimit: null, analysisLimit: null, uploadLimit: null,
    enabled: true, isAdmin, createdAt: NOW,
  });
  await putJson(store, `session:${token}`, { slug, createdAt: NOW, expiresAt: "2999-01-01T00:00:00.000Z" });
}

async function setup() {
  const store = new MemoryStore();
  await seedUser(store, "reader", "pia-s-reader");
  await seedUser(store, "other", "pia-s-other");
  await seedUser(store, "admin", "pia-s-admin", true);
  await putJson(store, "script:100", script("100"));
  await addToLibrary(store, "reader", "100");
  const app = createApp({ store, config: config() });
  const req = (path: string, token: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } });
  return { store, app, req };
}

test("词表接口返回时代/细分/类型,上限 3", async () => {
  const { req } = await setup();
  const res = await req("/api/tags/vocabulary", "pia-s-reader");
  assert.equal(res.status, 200);
  const body: any = await res.json();
  assert.deepEqual(body, tagVocabulary());
  assert.deepEqual(body.eras.map((e: { key: string }) => e.key), ["ancient", "early-modern", "modern", "future", "fantasy"]);
  assert.equal(body.genres.length, 11);
  assert.equal(body.maxGenres, 3);
});

test("人工输入:超过 3 个类型 too_many_genres,未知值 invalid_tag,细分须与时代一致", () => {
  assert.throws(() => parseManualTags({ era: "ancient", genres: ["sad", "funny", "sweet", "healing"] }),
    (e: unknown) => e instanceof TagValidationError && e.code === "too_many_genres");
  assert.throws(() => parseManualTags({ era: "medieval" }), (e: unknown) => e instanceof TagValidationError && e.code === "invalid_tag");
  assert.deepEqual(parseManualTags({ era: "ancient", subEra: "fantasy-other", genres: ["sad", "sad"] }), { era: "ancient", subEra: null, genres: ["sad"] });
  assert.deepEqual(parseManualTags({ era: null, genres: [] }), { era: null, subEra: null, genres: [] });
});

test("AI 输出:截到 3 个类型，丢弃未知值", () => {
  assert.deepEqual(normalizeAiTags({ era: "fantasy", subEra: "fantasy-other", genres: ["sad", "x", "funny", "sweet", "healing"] }),
    { era: "fantasy", subEra: "fantasy-other", genres: ["sad", "funny", "sweet"] });
  assert.deepEqual(normalizeAiTags({ era: "unknown", genres: "sad" }), { era: null, subEra: null, genres: [] });
});

test("采样覆盖开头、中段与结尾", () => {
  const doc = script("200", 600);
  const sample = sampleScript(doc);
  assert.match(sample, /第0句台词/);
  assert.match(sample, /第350句台词/);
  assert.match(sample, /第599句台词/);
});

test("generateTags 带上游提示;AI 标签不覆盖人工标签", async () => {
  const store = new MemoryStore();
  let context = "";
  const client: LlmClient = {
    async complete(req) {
      context = req.context ?? "";
      return { text: JSON.stringify({ era: "ancient", subEra: "ancient-historical", genres: ["intrigue", "drama", "sad", "sweet"] }), truncated: false, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
  };
  const tags = await generateTags(script("300"), config(), ["历史", "宫斗"], client);
  assert.match(context, /历史、宫斗/);
  assert.deepEqual([tags.era, tags.subEra, tags.genres], ["ancient", "ancient-historical", ["intrigue", "drama", "sad"]]);
  assert.equal(tags.source, "ai");
  assert.ok(tags.inputFingerprint);
  assert.equal(await saveAiTags(store, "300", tags), true);
  await putJson(store, "tags:300", { ...tags, source: "manual", genres: ["funny"] });
  assert.equal(await saveAiTags(store, "300", tags), false);
  assert.deepEqual((await loadTags(store, "300"))?.genres, ["funny"]);
});

test("/api/scripts 返回 tags:未打标为 null,打标后为 {era, genres}", async () => {
  const { store, req } = await setup();
  let list: any = await (await req("/api/scripts", "pia-s-reader")).json();
  assert.equal(list[0].tags, null);
  await putJson(store, "tags:100", { era: null, subEra: null, genres: ["daily"], source: "ai", model: "m", tagPromptVersion: 1, inputFingerprint: "f", updatedAt: NOW, updatedBy: "ai" });
  list = await (await req("/api/scripts", "pia-s-reader")).json();
  assert.deepEqual(list[0].tags, { era: null, subEra: null, genres: ["daily"] });
});

test("标签建议:新建 201、重提覆盖 200、共享口令 409、校验 400、不存在 404、每日上限 429", async () => {
  const { store, req } = await setup();
  const post = (token: string, body: unknown, id = "100") =>
    req(`/api/scripts/${id}/tag-suggestions`, token, { method: "POST", body: JSON.stringify(body) });
  assert.equal((await post("pia-s-reader", { era: "ancient", genres: ["sad"] })).status, 201);
  const again = await post("pia-s-reader", { era: "modern", genres: ["funny"] });
  assert.equal(again.status, 200);
  assert.equal(((await again.json()) as any).replaced, true);
  assert.equal((await store.list("tagsug:100:")).length, 1);
  const shared = await post("shared-reader-token", { era: "ancient" });
  assert.equal(shared.status, 409);
  assert.equal(((await shared.json()) as any).code, "shared_identity_unsupported");
  const tooMany = await post("pia-s-other", { era: "ancient", genres: ["sad", "funny", "sweet", "healing"] });
  assert.equal(tooMany.status, 400);
  assert.equal(((await tooMany.json()) as any).code, "too_many_genres");
  assert.equal((await post("pia-s-other", { era: "ancient" }, "999")).status, 404);

  for (let i = 0; i < 20; i++) await putJson(store, `script:s${i}`, script(`s${i}`));
  // reader 已用 2 次(含覆盖),再提交 18 次达到 20 次上限
  for (let i = 0; i < 18; i++) assert.ok([200, 201].includes((await post("pia-s-reader", { era: "future" }, `s${i}`)).status));
  const limited = await post("pia-s-reader", { era: "future" }, "s19");
  assert.equal(limited.status, 429);
  assert.equal(((await limited.json()) as any).code, "suggestion_rate_limited");
});

test("管理员审核:采纳/驳回、人工改过后 409 tags_changed、force=1 覆盖、删除剧本 404", async () => {
  const { store, req } = await setup();
  await req("/api/scripts/100/tag-suggestions", "pia-s-reader", { method: "POST", body: JSON.stringify({ era: "ancient", genres: ["sad"] }) });
  assert.equal((await req("/api/admin/tag-suggestions", "pia-s-reader")).status, 401);
  const list: any = await (await req("/api/admin/tag-suggestions", "pia-s-admin")).json();
  assert.equal(list.items.length, 1);
  const { scriptId, sugId } = list.items[0];
  assert.deepEqual(list.items[0].suggested, { era: "ancient", subEra: null, genres: ["sad"] });

  // 提交建议之后管理员直接改了标签 → 采纳冲突
  await new Promise((r) => setTimeout(r, 5));
  const put = await req("/api/admin/scripts/100/tags", "pia-s-admin", { method: "PUT", body: JSON.stringify({ era: "modern", genres: ["funny"] }) });
  assert.equal(put.status, 200);
  const bad = await req("/api/admin/scripts/100/tags", "pia-s-admin", { method: "PUT", body: JSON.stringify({ genres: ["sad", "funny", "sweet", "daily"] }) });
  assert.equal(((await bad.json()) as any).code, "too_many_genres");
  const conflict = await req(`/api/admin/tag-suggestions/${scriptId}/${sugId}/accept`, "pia-s-admin", { method: "POST" });
  assert.equal(conflict.status, 409);
  assert.equal(((await conflict.json()) as any).code, "tags_changed");
  const forced = await req(`/api/admin/tag-suggestions/${scriptId}/${sugId}/accept?force=1`, "pia-s-admin", { method: "POST" });
  assert.equal(forced.status, 200);
  const saved = await loadTags(store, "100");
  assert.deepEqual([saved?.era, saved?.genres, saved?.source], ["ancient", ["sad"], "manual"]);
  assert.equal(((await (await req("/api/admin/tag-suggestions", "pia-s-admin")).json()) as any).items.length, 0);

  // 未被人工改动时直接采纳;驳回不改标签
  await req("/api/scripts/100/tag-suggestions", "pia-s-other", { method: "POST", body: JSON.stringify({ era: "future" }) });
  const pending = ((await (await req("/api/admin/tag-suggestions", "pia-s-admin")).json()) as any).items[0];
  const rejected = await req(`/api/admin/tag-suggestions/100/${pending.sugId}/reject`, "pia-s-admin", { method: "POST" });
  assert.equal(rejected.status, 200);
  assert.equal((await loadTags(store, "100"))?.era, "ancient");

  await req("/api/scripts/100/tag-suggestions", "pia-s-reader", { method: "POST", body: JSON.stringify({ era: "future" }) });
  const sug = ((await (await req("/api/admin/tag-suggestions", "pia-s-admin")).json()) as any).items[0];
  assert.equal((await req(`/api/admin/tag-suggestions/100/${sug.sugId}/accept`, "pia-s-admin", { method: "POST" })).status, 200);
  assert.equal((await loadTags(store, "100"))?.era, "future");

  await req("/api/scripts/100/tag-suggestions", "pia-s-other", { method: "POST", body: JSON.stringify({ era: "modern" }) });
  const last = ((await (await req("/api/admin/tag-suggestions", "pia-s-admin")).json()) as any).items[0];
  await deleteScript(store, "100");
  assert.equal((await store.list("tags:100")).length, 0);
  assert.equal((await store.list("tagsug:100:")).length, 0);
  assert.equal((await req(`/api/admin/tag-suggestions/100/${last.sugId}/accept`, "pia-s-admin", { method: "POST" })).status, 404);
  assert.equal((await req("/api/admin/scripts/100/tags", "pia-s-admin", { method: "PUT", body: "{}" })).status, 404);
});
