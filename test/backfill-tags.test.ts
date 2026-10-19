import assert from "node:assert/strict";
import test from "node:test";
import { parseBackfillArgs, runBackfill } from "../src/cli/backfill-tags.ts";
import { loadConfig } from "../src/config.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { tagInputFingerprint, TAG_PROMPT_VERSION, type TagDoc } from "../src/core/tags.ts";
import { putJson, type KVStore } from "../src/storage/types.ts";
import type { ScriptDoc } from "../src/types.ts";

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();
  async get(key: string) { return this.data.get(key) ?? null; }
  async put(key: string, value: string) { this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
  async list(prefix: string) { return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort(); }
}
const NOW = "2026-10-19T00:00:00.000Z";
const config = loadConfig({ ANTHROPIC_API_KEY: "k", OPENAI_COMPAT_API_KEY: "k" });
// 非数字本号 + upload 来源:不会联网补抓上游 tag
const script = (id: string): ScriptDoc => ({
  id, url: "", title: `剧本 ${id}`, description: "", source: "upload", fetchedAt: NOW, parserVersion: PARSER_VERSION,
  contentHash: `h-${id}`, maybeTruncated: false, roles: [{ name: "甲", roleId: "a", colorIndex: 0, lineCount: 1 }],
  paragraphs: [{ id: "p1", index: 0, type: "dialogue", role: "甲", text: `台词 ${id}` }],
});
const fakeTags = async (doc: ScriptDoc): Promise<TagDoc> => ({
  era: "modern", subEra: null, genres: ["daily"], source: "ai", model: "fake", tagPromptVersion: TAG_PROMPT_VERSION,
  inputFingerprint: await tagInputFingerprint(doc, []), updatedAt: NOW, updatedBy: "ai",
  usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
});
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const log = console.log; const err = console.error;
  console.log = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.log = log; console.error = err; }
};

test("全部标签已是最新时零成本退出，不调用模型", async () => {
  const store = new MemoryStore();
  for (const id of ["a1", "a2"]) {
    await putJson(store, `script:${id}`, script(id));
    await putJson(store, `tags:${id}`, await fakeTags(script(id)));
  }
  await putJson(store, "script:m1", script("m1"));
  await putJson(store, "tags:m1", { ...(await fakeTags(script("x"))), source: "manual" });
  let calls = 0;
  const r = await quiet(() => runBackfill(store, config, parseBackfillArgs(["--generate"]), async (d) => { calls++; return fakeTags(d); }));
  assert.equal(calls, 0);
  assert.equal(r.modelCalls, 0);
  assert.equal(r.stats.upToDate, 2);
  assert.equal(r.stats.manual, 1);
});

test("每次运行最多生成 --max-generate 本，其余留到下次", async () => {
  const store = new MemoryStore();
  for (let i = 0; i < 5; i++) await putJson(store, `script:n${i}`, script(`n${i}`));
  const r = await quiet(() => runBackfill(store, config, parseBackfillArgs(["--generate", "--max-generate=2"]), fakeTags));
  assert.equal(r.modelCalls, 2);
  assert.equal(r.stats.tagged, 2);
  assert.equal(r.stats.skippedCap, 3);
  const again = await quiet(() => runBackfill(store, config, parseBackfillArgs(["--generate", "--max-generate=30"]), fakeTags));
  assert.equal(again.modelCalls, 3);
  const third = await quiet(() => runBackfill(store, config, parseBackfillArgs(["--generate"]), fakeTags));
  assert.equal(third.modelCalls, 0);
});

test("连续失败达到上限即中止，不会无限重试", async () => {
  const store = new MemoryStore();
  for (let i = 0; i < 10; i++) await putJson(store, `script:f${i}`, script(`f${i}`));
  let calls = 0;
  const r = await quiet(() => runBackfill(store, config, parseBackfillArgs(["--generate", "--concurrency=1", "--max-failures=3"]), async () => {
    calls++;
    throw new Error("模型不可用");
  }));
  assert.equal(r.aborted, true);
  assert.equal(calls, 3);
});

test("token 预算用完后停止生成", async () => {
  const store = new MemoryStore();
  for (let i = 0; i < 4; i++) await putJson(store, `script:t${i}`, script(`t${i}`));
  const r = await quiet(() => runBackfill(store, config, parseBackfillArgs(["--generate", "--concurrency=1", "--max-tokens=200"]), fakeTags));
  assert.equal(r.modelCalls, 2);
  assert.equal(r.stats.skippedBudget, 2);
  assert.throws(() => parseBackfillArgs(["--max-generate=0"]));
});
