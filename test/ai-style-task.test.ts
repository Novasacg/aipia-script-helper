import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { AI_STYLE_SAMPLES, aiStyleConfigFingerprint, aiStyleIdentity, persistAiStyle } from "../src/core/ai-style.ts";
import { analysisConfigFingerprint } from "../src/core/analyzer.ts";
import { analysisCacheIdentity, persistAnalysisCache } from "../src/core/analysis-cache.ts";
import { ANALYSIS_PROMPT_VERSION } from "../src/core/prompt.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { configForTask, getSettings, resolvePreset } from "../src/core/settings.ts";
import type { KVStore } from "../src/storage/types.ts";
import type { AnalysisDoc, ScriptDoc } from "../src/types.ts";

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();
  async get(key: string) { return this.data.get(key) ?? null; }
  async put(key: string, value: string) { this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
  async list(prefix: string) { return [...this.data.keys()].filter((key) => key.startsWith(prefix)); }
}

const doc: ScriptDoc = {
  id: "style-task",
  url: "x",
  title: "风格任务测试",
  description: "",
  source: "upload",
  fetchedAt: "2026-10-19T00:00:00.000Z",
  parserVersion: PARSER_VERSION,
  contentHash: "style-task-hash-0123456789",
  maybeTruncated: false,
  roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: 1 }],
  paragraphs: [{ id: "p0", index: 0, type: "dialogue", role: "甲", text: "我一点也不怪你。" }],
};

function settings(aiStyle: string | null) {
  return JSON.stringify({
    providers: [
      { id: "pa", name: "A", provider: "openai", baseUrl: "https://a.example.com/v1", apiKey: "ka", openaiFormat: "chat" },
      { id: "pb", name: "B", provider: "openai", baseUrl: "https://b.example.com/v1", apiKey: "kb", openaiFormat: "chat" },
    ],
    presets: [
      { id: "ma", name: "flash", providerId: "pa", model: "flash" },
      { id: "mb", name: "astra", providerId: "pb", model: "astra" },
    ],
    defaultPreset: "ma",
    assignments: { annotate: null, analysis: null, aiStyle },
  });
}

const output = (rating: number) => JSON.stringify({ aiCues: [], humanCues: [], rating });

test("AI 写作判断任务:未分配时跟随剧本分析；单独分配不影响分析指纹", async () => {
  const store = new MemoryStore();
  const base = loadConfig({ ACCESS_TOKEN: "t" });
  store.data.set("config:settings", settings(null));
  assert.equal(resolvePreset(await getSettings(store), "aiStyle")?.id, "ma");
  const analysisBefore = analysisConfigFingerprint(await configForTask(store, base, "analysis"));
  const styleBefore = aiStyleConfigFingerprint(await configForTask(store, base, "aiStyle"));
  assert.equal(styleBefore, aiStyleConfigFingerprint(await configForTask(store, base, "analysis")));
  store.data.set("config:settings", settings("mb"));
  assert.equal(resolvePreset(await getSettings(store), "aiStyle")?.id, "mb");
  assert.equal(analysisConfigFingerprint(await configForTask(store, base, "analysis")), analysisBefore, "分析缓存指纹不变");
  assert.notEqual(aiStyleConfigFingerprint(await configForTask(store, base, "aiStyle")), styleBefore);
  assert.equal((await getSettings(store)).assignments.aiStyle, "mb");
});

test("路由:切换 AI 写作判断模型后旧结果仍可读、不扣配额;force 才用新模型", async (t) => {
  const store = new MemoryStore();
  store.data.set(`script:${doc.id}`, JSON.stringify(doc));
  store.data.set("config:settings", settings(null));
  const appConfig = loadConfig({ ACCESS_TOKEN: "style-task-token", DAILY_ANALYSIS_LIMIT: "5" });

  const analysisConfig = await configForTask(store, appConfig, "analysis");
  const analysisIdentity = await analysisCacheIdentity(doc, analysisConfigFingerprint(analysisConfig));
  const cachedAnalysis: AnalysisDoc = {
    scriptId: doc.id, contentHash: doc.contentHash, promptVersion: ANALYSIS_PROMPT_VERSION,
    model: "flash", configFingerprint: analysisIdentity.configFingerprint, generatedAt: "2026-10-18T00:00:00.000Z",
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    overview: "简介", characters: [], performanceTips: ["建议"], overallScore: 70, scoreComment: "评语",
    aiProbability: 20, aiReason: "理由",
  };
  await persistAnalysisCache(store, analysisIdentity, cachedAnalysis);
  const legacyIdentity = await aiStyleIdentity(doc, aiStyleConfigFingerprint(analysisConfig));
  await persistAiStyle(store, legacyIdentity, {
    version: 1, scriptId: doc.id, contentHash: doc.contentHash,
    configFingerprint: legacyIdentity.configFingerprint, inputFingerprint: legacyIdentity.inputFingerprint,
    model: "flash", generatedAt: "2026-10-19T00:00:00.000Z", score: 33, samples: [30, 33, 35],
    aiCues: [], humanCues: [], usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });

  store.data.set("config:settings", settings("mb"));
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const urls: string[] = [];
  const sse = (data: unknown) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(typeof input === "string" || input instanceof URL ? input : input.url);
    urls.push(url);
    const body = sse({ choices: [{ delta: { content: output(80) }, finish_reason: null }] })
      + sse({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      + sse("[DONE]");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  const app = createApp({ store, config: appConfig });
  const headers = { authorization: "Bearer style-task-token", "content-type": "application/json" };
  const view = await (await app.request(`/api/analysis/${doc.id}`, { headers })).json() as { overview: string; aiStyle?: { score: number } };
  assert.equal(view.overview, "简介", "分析缓存不受影响");
  assert.equal(view.aiStyle?.score, 33, "旧模型的写作判断仍显示");
  const cached = await (await app.request(`/api/analysis/${doc.id}/ai-style`, { method: "POST", headers, body: "{}" })).json() as { fromCache?: boolean };
  assert.equal(cached.fromCache, true);
  assert.equal(urls.length, 0, "读取旧结果不调用模型");

  const forced = await app.request(`/api/analysis/${doc.id}/ai-style`, { method: "POST", headers, body: JSON.stringify({ force: true }) });
  assert.equal(forced.status, 200);
  assert.equal(((await forced.json()) as { aiStyle: { score: number } }).aiStyle.score, 80);
  assert.equal(urls.length, AI_STYLE_SAMPLES);
  assert.ok(urls.every((url) => url.startsWith("https://b.example.com/")), "重新评估走新分配的模型");
  const after = await (await app.request(`/api/analysis/${doc.id}`, { headers })).json() as { aiStyle?: { score: number } };
  assert.equal(after.aiStyle?.score, 80);
});
