import assert from "node:assert/strict";
import { test } from "node:test";
import {
  annotationCacheIdentity,
  annotationCacheKey,
  annotationCacheDecision,
  countAnnotatedScripts,
  hasAnnotationArtifacts,
  interruptionSettlement,
  isAnnotationCacheValid,
  isAnnotationDocComplete,
  legacyAnnotationKey,
  legacyV2AnnotationKey,
  loadAnnotationCache,
  persistAnnotationCache,
} from "../src/core/annotation-cache.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { getJson, type KVStore } from "../src/storage/types.ts";
import type { AnnotationDoc, ScriptDoc } from "../src/types.ts";

const scriptDoc: ScriptDoc = {
  id: "script-1",
  url: "https://example.com/script-1",
  title: "测试本",
  description: "当前简介",
  source: "upload",
  fetchedAt: "2026-07-01T00:00:00.000Z",
  parserVersion: PARSER_VERSION,
  contentHash: "content-hash",
  maybeTruncated: false,
  roles: [{ name: "甲", roleId: "r1", colorIndex: 0, lineCount: 1 }],
  paragraphs: [{ id: "p1", index: 0, type: "dialogue", role: "甲", text: "台词" }],
};
const cacheIdentity = await annotationCacheIdentity(scriptDoc, "test-fingerprint");
const cacheKey = await annotationCacheKey(scriptDoc.id, cacheIdentity);

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();

  constructor() {
    this.data.set("script:script-1", JSON.stringify(scriptDoc));
  }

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
    return [...this.data.keys()].filter((key) => key.startsWith(prefix));
  }
}

class FailingPutStore extends MemoryStore {
  readonly failingKeys = new Set<string>();

  override async put(key: string, value: string): Promise<void> {
    if (this.failingKeys.has(key)) throw new Error("模拟新代键写入失败");
    await super.put(key, value);
  }
}

class FailingReadStore extends MemoryStore {
  override async get(key: string): Promise<string | null> {
    if (key === `script:${scriptDoc.id}`) throw new Error("模拟 KV 读取故障");
    return super.get(key);
  }
}

const annotationDoc = (label: string, complete: boolean): AnnotationDoc => ({
  scriptId: "script-1",
  contentHash: "content-hash",
  promptVersion: cacheIdentity.promptVersion,
  inputFingerprint: cacheIdentity.inputFingerprint,
  model: "test-model",
  configFingerprint: "test-fingerprint",
  generatedAt: "2026-07-14T00:00:00.000Z",
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  items: {
    p1: { performance: label, scene: label, subtext: label },
  },
  skipped: complete ? [] : ["p2"],
  complete,
});

test("force 在首个 item 前失败时保留旧 canonical 缓存", async () => {
  const store = new MemoryStore();
  const oldDoc = annotationDoc("old", true);
  store.data.set(cacheKey, JSON.stringify(oldDoc));

  const decision = await persistAnnotationCache(store, cacheKey, annotationDoc("empty-partial", false), {
    force: true,
    aborted: false,
    outcome: "failed",
  });

  assert.equal(decision, "preserve");
  assert.deepEqual(await getJson(store, cacheKey), oldDoc);
});

test("force 断连后不提交 partial 或最终结果", async () => {
  const store = new MemoryStore();
  const oldDoc = annotationDoc("old", true);
  store.data.set(cacheKey, JSON.stringify(oldDoc));

  assert.equal(
    annotationCacheDecision({
      force: true,
      aborted: true,
      outcome: "checkpoint",
      docComplete: false,
      existingComplete: true,
    }),
    "preserve",
  );
  const decision = await persistAnnotationCache(store, cacheKey, annotationDoc("new", true), {
    force: true,
    aborted: true,
    outcome: "completed",
  });

  assert.equal(decision, "preserve");
  assert.deepEqual(await getJson(store, cacheKey), oldDoc);
});

test("force 成功完成后替换旧 canonical 缓存", async () => {
  const store = new MemoryStore();
  const oldDoc = annotationDoc("old", true);
  const newDoc = annotationDoc("new", true);
  store.data.set(cacheKey, JSON.stringify(oldDoc));

  const decision = await persistAnnotationCache(store, cacheKey, newDoc, {
    force: true,
    aborted: false,
    outcome: "completed",
  });

  assert.equal(decision, "commit-final");
  assert.deepEqual(await getJson(store, cacheKey), newDoc);
});

test("force 未标完不得覆盖已有完整缓存", async () => {
  const store = new MemoryStore();
  const oldDoc = annotationDoc("old", true);
  store.data.set(cacheKey, JSON.stringify(oldDoc));

  const decision = await persistAnnotationCache(store, cacheKey, annotationDoc("partial-force", false), {
    force: true,
    aborted: false,
    outcome: "completed",
  });

  assert.equal(decision, "preserve");
  assert.deepEqual(await getJson(store, cacheKey), oldDoc);
});

test("非 force 的 completed 与断连竞态不写 final,由失败路径落 partial", async () => {
  const store = new MemoryStore();
  // 空缓存时断连失败应可写 partial(续标进度)
  const partial = annotationDoc("partial", false);

  const completedDecision = await persistAnnotationCache(store, cacheKey, annotationDoc("new-final", true), {
    force: false,
    aborted: true,
    outcome: "completed",
  });
  assert.equal(completedDecision, "preserve");
  assert.equal(await getJson(store, cacheKey), null, "断连后不能短暂提交 complete:true");

  const failedDecision = await persistAnnotationCache(store, cacheKey, partial, {
    force: false,
    aborted: true,
    outcome: "failed",
  });
  assert.equal(failedDecision, "save-partial");
  assert.deepEqual(await getJson(store, cacheKey), partial);
});

test("非 force 失败仍保存可续标 partial", async () => {
  const store = new MemoryStore();
  const partial = annotationDoc("partial", false);

  const decision = await persistAnnotationCache(store, cacheKey, partial, {
    force: false,
    aborted: true,
    outcome: "failed",
  });

  assert.equal(decision, "save-partial");
  assert.deepEqual(await getJson(store, cacheKey), partial);
});

test("checkpoint 不得把 complete 缓存降级为 partial", async () => {
  const store = new MemoryStore();
  const complete = annotationDoc("done", true);
  store.data.set(cacheKey, JSON.stringify(complete));

  const decision = await persistAnnotationCache(store, cacheKey, annotationDoc("racing", false), {
    force: false,
    aborted: false,
    outcome: "checkpoint",
  });

  assert.equal(decision, "preserve");
  assert.deepEqual(await getJson(store, cacheKey), complete);
});

test("isAnnotationDocComplete:缺 complete 字段视为已完成", () => {
  assert.equal(isAnnotationDocComplete({ complete: true }), true);
  assert.equal(isAnnotationDocComplete({ complete: false }), false);
  assert.equal(isAnnotationDocComplete({}), true);
  assert.equal(isAnnotationDocComplete(null), false);
});

test("标注读取必须匹配内容、提示词与全文流水线指纹", () => {
  const cached = annotationDoc("cached", true);
  const expected = cacheIdentity;
  assert.equal(isAnnotationCacheValid(cached, expected), true);
  assert.equal(isAnnotationCacheValid(cached, { ...expected, promptVersion: expected.promptVersion + 1 }), false);
  assert.equal(isAnnotationCacheValid(cached, { ...expected, configFingerprint: "old-guide-rag-pipeline" }), false);
  assert.equal(isAnnotationCacheValid(cached, { ...expected, contentHash: "other-content" }), false);
  assert.equal(isAnnotationCacheValid(cached, { ...expected, inputFingerprint: "other-input" }), false);
});

test("标注 v3 键隔离完整输入，安全旧键可迁移", async () => {
  const store = new MemoryStore();
  const legacy = annotationDoc("legacy", true);
  const key = await annotationCacheKey(legacy.scriptId, cacheIdentity);
  assert.match(key, /^ann:script-1:v3:[a-f0-9]{64}$/);
  assert.notEqual(
    key,
    await annotationCacheKey(legacy.scriptId, { ...cacheIdentity, configFingerprint: "new-model" }),
  );

  store.data.set(legacyAnnotationKey(legacy.scriptId, legacy.contentHash), JSON.stringify(legacy));
  const loaded = await loadAnnotationCache(store, legacy.scriptId, cacheIdentity);
  const migrated = legacy;
  assert.equal(loaded.key, key);
  assert.deepEqual(loaded.doc, migrated);
  assert.deepEqual(await getJson(store, key), migrated);
  assert.equal(await hasAnnotationArtifacts(store, scriptDoc), true);
  assert.equal(await hasAnnotationArtifacts(store, { ...scriptDoc, contentHash: "other-content" }), false);
  assert.equal(await countAnnotatedScripts(store), 1, "v1/v3 两份物理缓存只算一本剧本");
});

test("标注 legacy 命中不受 v3 迁移写失败影响", async () => {
  const store = new FailingPutStore();
  const legacy = annotationDoc("legacy-best-effort", true);
  const key = await annotationCacheKey(legacy.scriptId, cacheIdentity);
  store.data.set(await legacyV2AnnotationKey(legacy.scriptId, cacheIdentity), JSON.stringify(legacy));
  store.failingKeys.add(key);

  const loaded = await loadAnnotationCache(store, legacy.scriptId, cacheIdentity);

  assert.equal(loaded.scriptCurrent, true);
  assert.deepEqual(loaded.doc, { ...legacy, inputFingerprint: cacheIdentity.inputFingerprint });
  assert.equal(await store.get(key), null, "best-effort 写失败时不应伪造 v3 缓存");
});

test("正文相同但标题或简介刷新时不得命中旧标注", async () => {
  const store = new MemoryStore();
  const legacy = annotationDoc("stale-title", true);
  store.data.set(await legacyV2AnnotationKey(legacy.scriptId, cacheIdentity), JSON.stringify(legacy));

  const changedScript = {
    ...scriptDoc,
    title: "新标题",
    description: "新简介",
    fetchedAt: "2026-07-15T00:00:00.000Z",
  };
  store.data.set(`script:${changedScript.id}`, JSON.stringify(changedScript));
  const changedIdentity = await annotationCacheIdentity(changedScript, cacheIdentity.configFingerprint);

  assert.notEqual(changedIdentity.inputFingerprint, cacheIdentity.inputFingerprint);
  assert.notEqual(
    await annotationCacheKey(scriptDoc.id, cacheIdentity),
    await annotationCacheKey(changedScript.id, changedIdentity),
  );
  assert.equal((await loadAnnotationCache(store, changedScript.id, changedIdentity)).doc, null);
  assert.equal(await hasAnnotationArtifacts(store, changedScript), false);
});

test("真正旧 v1 缺 configFingerprint 时不自动盖章当前流水线", async () => {
  const store = new MemoryStore();
  const { inputFingerprint: _input, configFingerprint: _config, ...legacy } = annotationDoc("head-v1", true);
  store.data.set(legacyAnnotationKey(legacy.scriptId, legacy.contentHash), JSON.stringify(legacy));

  assert.equal((await loadAnnotationCache(store, legacy.scriptId, cacheIdentity)).doc, null);
});

test("标注读取的 KV 故障不得伪装成剧本 404", async () => {
  await assert.rejects(
    loadAnnotationCache(new FailingReadStore(), scriptDoc.id, cacheIdentity),
    /模拟 KV 读取故障/,
  );
});

test("旧配置 complete 不再阻挡新配置保存 partial", async () => {
  const store = new MemoryStore();
  const oldComplete = annotationDoc("old", true);
  store.data.set(legacyAnnotationKey(oldComplete.scriptId, oldComplete.contentHash), JSON.stringify(oldComplete));

  const newIdentity = { ...cacheIdentity, configFingerprint: "new-config-fingerprint" };
  const loaded = await loadAnnotationCache(store, oldComplete.scriptId, newIdentity);
  assert.equal(loaded.doc, null);

  const newPartial = { ...annotationDoc("new-partial", false), configFingerprint: newIdentity.configFingerprint };
  const decision = await persistAnnotationCache(store, loaded.key, newPartial, {
    force: false,
    aborted: true,
    outcome: "failed",
  });
  assert.equal(decision, "save-partial");
  assert.deepEqual(await getJson(store, loaded.key), newPartial);
});

test("中断结算:退款与可续标进度互斥,堵退款+免费续标绕过配额", () => {
  // 有新条目:留进度可续标,已烧 LLM 不退款(无论本次是否扣费)
  assert.equal(interruptionSettlement({ charged: true, newItemCount: 3 }), "save-partial");
  assert.equal(interruptionSettlement({ charged: false, newItemCount: 5 }), "save-partial");
  // 无新条目且扣了费:退款且不落可续标缓存(空 partial 会让下次变成免配额续标)
  assert.equal(interruptionSettlement({ charged: true, newItemCount: 0 }), "refund");
  // 续标失败且无新条目:本就没扣费,无事可结
  assert.equal(interruptionSettlement({ charged: false, newItemCount: 0 }), "none");
});

test("剧本删除后标注结果不得回写缓存", async () => {
  const store = new MemoryStore();
  await store.delete("script:script-1");
  await assert.rejects(
    persistAnnotationCache(store, cacheKey, annotationDoc("late", true), {
      force: false,
      aborted: false,
      outcome: "completed",
    }),
    /剧本已被删除/,
  );
  assert.equal(await store.get(cacheKey), null);
});

test("正文 hash 未变但标题/简介在生成期刷新时不得晚写", async () => {
  const store = new MemoryStore();
  store.data.set("script:script-1", JSON.stringify({
    ...scriptDoc,
    title: "生成期新标题",
    fetchedAt: "2026-07-15T00:00:00.000Z",
  }));

  await assert.rejects(
    persistAnnotationCache(store, cacheKey, annotationDoc("late-metadata", true), {
      force: false,
      aborted: false,
      outcome: "completed",
    }),
    /剧本已被删除或内容已更新/,
  );
  assert.equal(await store.get(cacheKey), null);
});
