import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import {
  AI_STYLE_SAMPLES,
  aiStyleConfigFingerprint,
  aiStyleIdentity,
  judgeAiStyle,
  loadAiStyle,
  median,
  persistAiStyle,
} from "../src/core/ai-style.ts";
import { analysisConfigFingerprint } from "../src/core/analyzer.ts";
import { analysisCacheIdentity, persistAnalysisCache } from "../src/core/analysis-cache.ts";
import { ANALYSIS_PROMPT_VERSION } from "../src/core/prompt.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { getUsedToday } from "../src/core/quota.ts";
import { configForTask } from "../src/core/settings.ts";
import type { LlmClient, LlmRequest, LlmResult } from "../src/core/llm-types.ts";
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
  id: "style-test",
  url: "x",
  title: "风格判断测试",
  description: "",
  source: "upload",
  fetchedAt: "2026-10-19T00:00:00.000Z",
  parserVersion: PARSER_VERSION,
  contentHash: "style-hash-0123456789",
  maybeTruncated: false,
  roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: 2 }],
  paragraphs: [
    { id: "p0", index: 0, type: "dialogue", role: "甲", text: "你走吧。。。我不怪你,真的不怪" },
    { id: "p1", index: 1, type: "dialogue", role: "甲", text: "她深吸一口气,指尖泛白,声音很轻却很稳" },
  ],
};

const output = (rating: number, quote = "指尖泛白,声音很轻却很稳") => JSON.stringify({
  aiCues: [{ cue: "模板化动作提示", quote }, { cue: "编造的引文", quote: "这句话正文里根本没有出现过" }],
  humanCues: [{ cue: "不规范标点", quote: "你走吧。。。我不怪你" }],
  rating,
});

function stubClient(texts: (string | null)[]): LlmClient & { requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  let i = 0;
  return {
    requests,
    async complete(req: LlmRequest): Promise<LlmResult> {
      requests.push(req);
      const text = texts[i++ % texts.length];
      return { text, truncated: text === null, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
  };
}

const config = loadConfig({
  ANNOTATE_PROVIDER: "openai",
  OPENAI_COMPAT_BASE_URL: "https://api.example.com/v1",
  OPENAI_COMPAT_FORMAT: "chat",
  OPENAI_COMPAT_API_KEY: "test-key",
  ANNOTATE_MODEL: "test-model",
});

test("中位数:奇偶个数都稳定取整", () => {
  assert.equal(median([90, 20, 85]), 85);
  assert.equal(median([20, 85]), 53);
  assert.equal(median([40]), 40);
});

test("AI 写作判断独立评 3 次取中位数,只保留能在正文找到的引文", async () => {
  const identity = await aiStyleIdentity(doc, aiStyleConfigFingerprint(config));
  const client = stubClient([output(20), output(85), output(90)]);
  const result = await judgeAiStyle(doc, config, identity, client);
  assert.equal(client.requests.length, AI_STYLE_SAMPLES);
  assert.deepEqual(result.samples, [20, 85, 90]);
  assert.equal(result.score, 85);
  assert.equal(result.aiCues[0].quote, "指尖泛白,声音很轻却很稳");
  assert.equal(result.aiCues[1].quote, "", "正文里找不到的“引文”不展示");
  assert.equal(result.humanCues[0].quote, "你走吧。。。我不怪你");
  assert.equal(result.usage.inputTokens, 30);
  // 提示词校准:pia 圈常见写法明确列为中性,避免把括号情绪提示当 AI 证据
  assert.match(client.requests[0].system, /不能当作 AI 证据/);
});

test("单票格式失败只作废该票;有效票少于 2 张时报错而不伪造分数", async () => {
  const identity = await aiStyleIdentity(doc, aiStyleConfigFingerprint(config));
  const tolerated = await judgeAiStyle(doc, config, identity, stubClient(["不是 JSON", output(30), output(40)]));
  assert.deepEqual(tolerated.samples, [30, 40]);
  assert.equal(tolerated.score, 35);
  await assert.rejects(
    judgeAiStyle(doc, config, identity, stubClient([null, "坏输出", output(70)])),
    /输出不合规/,
  );
});

test("AI 写作判断独立缓存:不改动分析指纹,内容变化或剧本删除后失效", async () => {
  const fingerprint = aiStyleConfigFingerprint(config);
  assert.match(fingerprint, /\|aistyle:1$/);
  assert.match(analysisConfigFingerprint(config), /\|pipeline:7$/, "分析缓存指纹保持不变,旧分析缓存继续命中");
  const store = new MemoryStore();
  store.data.set(`script:${doc.id}`, JSON.stringify(doc));
  const identity = await aiStyleIdentity(doc, fingerprint);
  assert.match(identity.key, /^an-aistyle:style-test:v1:[0-9a-f]{64}$/);
  const result = await judgeAiStyle(doc, config, identity, stubClient([output(80)]));
  await persistAiStyle(store, identity, result);
  assert.equal((await loadAiStyle(store, identity))?.score, 80);

  const changed = await aiStyleIdentity({ ...doc, contentHash: "other-hash" }, fingerprint);
  assert.notEqual(changed.key, identity.key);
  store.data.set(`script:${doc.id}`, JSON.stringify({ ...doc, contentHash: "other-hash" }));
  assert.equal(await loadAiStyle(store, identity), null, "剧本内容已更新时不返回旧判断");
  await assert.rejects(persistAiStyle(store, identity, result));
});

test("路由:旧分析缓存保持命中;单独补算 AI 写作判断扣一次配额,之后走缓存", async (t) => {
  const store = new MemoryStore();
  store.data.set(`script:${doc.id}`, JSON.stringify(doc));
  const appConfig = loadConfig({
    ACCESS_TOKEN: "style-reader-token",
    ANNOTATE_PROVIDER: "openai",
    OPENAI_COMPAT_BASE_URL: "https://api.example.com/v1",
    OPENAI_COMPAT_FORMAT: "chat",
    OPENAI_COMPAT_API_KEY: "test-key",
    ANNOTATE_MODEL: "test-model",
    DAILY_ANALYSIS_LIMIT: "5",
  });
  const llmConfig = await configForTask(store, appConfig, "analysis");
  const analysisIdentity = await analysisCacheIdentity(doc, analysisConfigFingerprint(llmConfig));
  const cachedAnalysis: AnalysisDoc = {
    scriptId: doc.id, contentHash: doc.contentHash, promptVersion: ANALYSIS_PROMPT_VERSION,
    model: "test-model", configFingerprint: analysisIdentity.configFingerprint, generatedAt: "2026-10-18T00:00:00.000Z",
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    overview: "简介", characters: [], performanceTips: ["建议"], overallScore: 70, scoreComment: "评语",
    aiProbability: 20, aiReason: "理由",
  };
  await persistAnalysisCache(store, analysisIdentity, cachedAnalysis);

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  const sse = (data: unknown) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(typeof input === "string" || input instanceof URL ? input : input.url);
    assert.ok(url.startsWith("https://api.example.com/"), `不得访问其他地址:${url}`);
    calls += 1;
    const body = sse({ choices: [{ delta: { content: output(75 + calls) }, finish_reason: null }] })
      + sse({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      + sse("[DONE]");
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  const app = createApp({ store, config: appConfig });
  const headers = { authorization: "Bearer style-reader-token", "content-type": "application/json" };
  const before = await (await app.request(`/api/analysis/${doc.id}`, { headers })).json() as Record<string, unknown>;
  assert.equal(before.overview, "简介");
  assert.equal("aiStyle" in before, false);
  assert.equal(calls, 0, "读取旧分析不触发模型调用");

  const generated = await app.request(`/api/analysis/${doc.id}/ai-style`, { method: "POST", headers, body: "{}" });
  assert.equal(generated.status, 200);
  const style = (await generated.json() as { aiStyle: { score: number; samples: number[] } }).aiStyle;
  assert.equal(calls, AI_STYLE_SAMPLES);
  assert.deepEqual(style.samples, [76, 77, 78]);
  assert.equal(style.score, 77);
  assert.equal(await getUsedToday(store, "__shared__", "analyze"), 1);

  const again = await (await app.request(`/api/analysis/${doc.id}/ai-style`, { method: "POST", headers, body: "{}" })).json() as Record<string, unknown>;
  assert.equal(again.fromCache, true);
  assert.equal(calls, AI_STYLE_SAMPLES);
  assert.equal(await getUsedToday(store, "__shared__", "analyze"), 1);

  const after = await (await app.request(`/api/analysis/${doc.id}`, { headers })).json() as { aiStyle?: { score: number }; overview: string };
  assert.equal(after.overview, "简介", "旧分析缓存原样命中");
  assert.equal(after.aiStyle?.score, 77);
  assert.equal(JSON.stringify(after).includes("test-model"), false, "公开视图不泄露模型和指纹");
});

test("路由:新生成分析时并行附带 AI 写作判断;判断失败不影响分析也不多扣配额", async (t) => {
  const analysisOut = JSON.stringify({
    overview: "甲在离别时强作平静，冲突集中在是否原谅。",
    characters: [{ name: "甲", profile: "嘴上说不怪，情绪却在动作里泄露。" }],
    performanceTips: ["把“不怪”说得越轻越好。"],
    overallScore: 66,
    scoreComment: "篇幅短，情绪集中。",
    aiAssessment: { status: "insufficient", evidence: [], counterEvidence: [], limitations: ["篇幅过短"] },
  });
  for (const styleWorks of [true, false]) {
    const store = new MemoryStore();
    store.data.set(`script:${doc.id}`, JSON.stringify(doc));
    const appConfig = loadConfig({
      ACCESS_TOKEN: "style-reader-token",
      ANNOTATE_PROVIDER: "openai",
      OPENAI_COMPAT_BASE_URL: "https://api.example.com/v1",
      OPENAI_COMPAT_FORMAT: "chat",
      OPENAI_COMPAT_API_KEY: "test-key",
      ANNOTATE_MODEL: "test-model",
      DAILY_ANALYSIS_LIMIT: "5",
    });
    const originalFetch = globalThis.fetch;
    const originalWarn = console.warn;
    t.after(() => { globalThis.fetch = originalFetch; console.warn = originalWarn; });
    console.warn = () => {};
    const sse = (data: unknown) => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
    let styleCalls = 0;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      const isStyle = body.includes("不能当作 AI 证据");
      if (isStyle) {
        styleCalls += 1;
        if (!styleWorks) return new Response("bad request", { status: 400 });
      }
      const content = isStyle ? output(82) : analysisOut;
      return new Response(
        sse({ choices: [{ delta: { content }, finish_reason: null }] })
          + sse({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
          + sse("[DONE]"),
        { headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    const app = createApp({ store, config: appConfig });
    const headers = { authorization: "Bearer style-reader-token", "content-type": "application/json" };
    const res = await app.request(`/api/analysis/${doc.id}`, { method: "POST", headers, body: "{}" });
    assert.equal(res.status, 200);
    const body = await res.json() as { overallScore: number; aiStyle?: { score: number } };
    assert.equal(body.overallScore, 66);
    assert.ok(styleCalls >= AI_STYLE_SAMPLES);
    if (styleWorks) assert.equal(body.aiStyle?.score, 82);
    else assert.equal(body.aiStyle, undefined);
    assert.equal(await getUsedToday(store, "__shared__", "analyze"), 1, "附带判断不另扣配额");
    globalThis.fetch = originalFetch;
  }
});
