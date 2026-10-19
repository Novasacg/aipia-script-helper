import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { AutoTagger } from "../src/core/auto-tag.ts";
import { ingestBookmarkletPage, ingestPage, ingestUploadAtGeneration } from "../src/core/script-service.ts";
import { captureScriptGeneration } from "../src/core/script-lifecycle.ts";
import { clutterInputFingerprint, CLUTTER_PROMPT_VERSION, loadClutter } from "../src/core/clutter.ts";
import { loadTags, tagInputFingerprint, TAG_PROMPT_VERSION, type TagDoc } from "../src/core/tags.ts";
import { putJson, type KVStore } from "../src/storage/types.ts";
import type { ScriptDoc } from "../src/types.ts";

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();
  async get(key: string) { return this.data.get(key) ?? null; }
  async put(key: string, value: string) { this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
  async list(prefix: string) { return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort(); }
}
const config = loadConfig({ ANTHROPIC_API_KEY: "k", OPENAI_COMPAT_API_KEY: "k" });
const NOW = "2026-10-19T00:00:00.000Z";

function page(title: string, lines: string[]): string {
  const paras = lines.map((line, i) => `<p class="xj-paragraph" data-id="p${i}" type="conversation" label="甲">甲：${line}</p>`).join("");
  return `<!doctype html><html><head><title>${title} - 爱Pia戏网</title><meta name="description" content="d"></head>` +
    `<body><div class="xj-article">${paras}</div></body></html>`;
}

const fakeClutter = async (doc: ScriptDoc) => ({
  ranges: [], model: "fake", promptVersion: CLUTTER_PROMPT_VERSION,
  inputFingerprint: await clutterInputFingerprint(doc), updatedAt: NOW,
  usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
});
void loadClutter;

function fakeGenerator(opts: { fail?: boolean; delayMs?: number } = {}) {
  const state = { calls: [] as string[], active: 0, maxActive: 0 };
  const generate = async (doc: ScriptDoc, _config: unknown, upstream: string[] = []): Promise<TagDoc> => {
    state.calls.push(doc.id);
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 1));
      if (opts.fail) throw new Error("模型不可用");
      return {
        era: "modern", subEra: null, genres: ["daily"], source: "ai", model: "fake", tagPromptVersion: TAG_PROMPT_VERSION,
        inputFingerprint: await tagInputFingerprint(doc, upstream), updatedAt: NOW, updatedBy: "ai",
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    } finally {
      state.active--;
    }
  };
  return { state, generate };
}

function setup(opts: { fail?: boolean; delayMs?: number } = {}) {
  const store = new MemoryStore();
  const fake = fakeGenerator(opts);
  const logs: string[] = [];
  const tagger = new AutoTagger({ store, config, generate: fake.generate, generateClutter: fakeClutter, fetchUpstream: false, log: (m) => logs.push(m) });
  createApp({ store, config, autoTagger: tagger });
  return { store, tagger, fake, logs };
}

test("新剧本入库(抓取/书签导入)后在后台自动打标签", async () => {
  const { store, tagger, fake } = setup();
  const doc = await ingestPage(store, { id: "8001", fullHtml: page("新本", ["你好", "再见"]), source: "public-fetch" });
  assert.equal(doc.id, "8001");
  const { written } = await ingestBookmarkletPage(store, { id: "8002", fullHtml: page("书签本", ["台词"]), source: "bookmarklet" });
  assert.equal(written, true);
  const token = await captureScriptGeneration(store, "up-8003");
  const upload = await ingestUploadAtGeneration(store, token, { id: "up-8003", fullHtml: page("上传本", ["台词"]), source: "upload" });
  assert.equal(upload.created, true);
  await new Promise((r) => setTimeout(r, 0));
  await tagger.idle();
  assert.deepEqual(fake.state.calls.sort(), ["8001", "8002", "up-8003"]);
  assert.equal((await loadTags(store, "8001"))?.era, "modern");
  assert.equal(fake.state.maxActive, 1, "串行，一次只打一本");
});

test("同一本并发重复入队只打一次;标签已是最新时不再调用模型", async () => {
  const { store, tagger, fake } = setup({ delayMs: 5 });
  await ingestPage(store, { id: "8101", fullHtml: page("并发本", ["甲"]), source: "public-fetch" });
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 5; i++) tagger.schedule("8101");
  await tagger.idle();
  assert.deepEqual(fake.state.calls, ["8101"]);
  // 再次入库同样内容:指纹没变，跳过
  tagger.schedule("8101");
  await tagger.idle();
  assert.deepEqual(fake.state.calls, ["8101"]);
  assert.equal(tagger.outcomes.at(-1)?.outcome, "up-to-date");
});

test("打标签失败不影响导入，也不会重试;人工标签不被覆盖", async () => {
  const { store, tagger, fake, logs } = setup({ fail: true });
  const doc = await ingestPage(store, { id: "8201", fullHtml: page("失败本", ["甲"]), source: "public-fetch" });
  assert.equal(doc.title, "失败本");
  await new Promise((r) => setTimeout(r, 0));
  await tagger.idle();
  assert.deepEqual(fake.state.calls, ["8201"]);
  assert.equal(tagger.outcomes.at(-1)?.outcome, "failed");
  assert.ok(logs.some((l) => l.includes("8201") && l.includes("失败")));
  assert.equal(await loadTags(store, "8201"), null);

  await putJson(store, "tags:8201", { era: "ancient", subEra: null, genres: [], source: "manual", model: null, tagPromptVersion: 1, inputFingerprint: null, updatedAt: NOW, updatedBy: "管理员" });
  tagger.schedule("8201");
  await tagger.idle();
  assert.equal(fake.state.calls.length, 1);
  assert.equal(tagger.outcomes.at(-1)?.outcome, "manual");
});

test("不传 autoTagger 时入库不会触发打标签", async () => {
  const store = new MemoryStore();
  createApp({ store, config });
  await ingestPage(store, { id: "8301", fullHtml: page("普通", ["甲"]), source: "public-fetch" });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await loadTags(store, "8301"), null);
});
