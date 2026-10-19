import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { buildAnalysisContext } from "../src/core/analyzer.ts";
import {
  analysisCacheIdentity,
  countAnalyzedScripts,
  isAnalysisCacheValid,
  loadAnalysisCache,
  persistAnalysisCache,
  runAnalysisSingleFlight,
  type AnalysisFlight,
  versionedAnalysisCacheKey,
} from "../src/core/analysis-cache.ts";
import { analysisView } from "../src/http/views.ts";
import { ANALYSIS_PROMPT_VERSION } from "../src/core/prompt.ts";
import { getUsedToday } from "../src/core/quota.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { getSettings } from "../src/core/settings.ts";
import type { KVStore } from "../src/storage/types.ts";
import type { AnalysisDoc, ScriptDoc } from "../src/types.ts";

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();
  constructor() {
    this.data.set(`script:${doc.id}`, JSON.stringify(doc));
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
    if (this.failingKeys.has(key)) throw new Error("模拟 v2 写入失败");
    await super.put(key, value);
  }
}

const doc: ScriptDoc = {
  id: "cache-test",
  url: "x",
  title: "缓存测试",
  description: "",
  source: "upload",
  fetchedAt: "2026-08-04T00:00:00.000Z",
  parserVersion: 1,
  contentHash: "abcdef0123456789",
  maybeTruncated: false,
  roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: 1 }],
  paragraphs: [{ id: "p0", index: 0, type: "dialogue", role: "甲", text: "完整原文" }],
};

test("分析缓存键稳定包含提示词、模型和实际输入身份", async () => {
  const args = ["an", doc.id, doc.contentHash, 1, "openai|model-a", "input-a"] as const;
  const first = await versionedAnalysisCacheKey(...args);
  const same = await versionedAnalysisCacheKey(...args);
  const newPrompt = await versionedAnalysisCacheKey("an", doc.id, doc.contentHash, 2, "openai|model-a", "input-a");
  const newModel = await versionedAnalysisCacheKey("an", doc.id, doc.contentHash, 1, "openai|model-b", "input-a");
  const newInput = await versionedAnalysisCacheKey("an", doc.id, doc.contentHash, 1, "openai|model-a", "input-b");
  const newContent = await versionedAnalysisCacheKey(
    "an",
    doc.id,
    `${doc.contentHash.slice(0, 8)}different-tail`,
    1,
    "openai|model-a",
    "input-a",
  );
  assert.equal(first, same);
  assert.notEqual(first, newPrompt);
  assert.notEqual(first, newModel);
  assert.notEqual(first, newInput);
  assert.notEqual(first, newContent);
  assert.match(first, /^an:cache-test:v2:[0-9a-f]{64}$/);

  const completeIdentity = await analysisCacheIdentity(doc, "fingerprint");
  const truncatedIdentity = await analysisCacheIdentity({ ...doc, maybeTruncated: true }, "fingerprint");
  assert.notEqual(completeIdentity.inputFingerprint, truncatedIdentity.inputFingerprint);
  assert.notEqual(completeIdentity.key, truncatedIdentity.key);
  assert.equal(completeIdentity.legacyKey, truncatedIdentity.legacyKey);
});

test("分析 v1 缓存可复制迁移，v2 保存并校验完整输入指纹", async () => {
  const store = new MemoryStore();
  const identity = await analysisCacheIdentity(doc, "fingerprint");
  const legacy: AnalysisDoc = {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: ANALYSIS_PROMPT_VERSION,
    model: "model-a",
    configFingerprint: identity.configFingerprint,
    generatedAt: "2026-08-04T00:00:00.000Z",
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    overview: "简介",
    characters: [],
    performanceTips: ["建议"],
    overallScore: 80,
    scoreComment: "评语",
    aiProbability: 30,
    aiReason: "理由",
  };
  store.data.set(identity.legacyKey, JSON.stringify(legacy));

  const migrated = await loadAnalysisCache(store, identity);
  assert.equal(migrated?.inputFingerprint, identity.inputFingerprint);
  assert.equal(isAnalysisCacheValid(migrated, identity), true);
  assert.equal(store.data.has(identity.legacyKey), true);
  assert.deepEqual(JSON.parse(store.data.get(identity.key) ?? "null"), migrated);

  const wrongIdentity = { ...identity, inputFingerprint: "different" };
  assert.equal(isAnalysisCacheValid(migrated, wrongIdentity), false);
  assert.equal(await countAnalyzedScripts(store), 1);

  const truncatedIdentity = await analysisCacheIdentity({ ...doc, maybeTruncated: true }, "fingerprint");
  assert.equal(truncatedIdentity.legacyKey, identity.legacyKey);
  assert.equal(await loadAnalysisCache(store, truncatedIdentity), null);
  await assert.rejects(
    persistAnalysisCache(store, identity, { ...legacy, truncated: true }),
    /缓存身份不匹配/,
  );
});

test("分析 legacy 命中不受 v2 迁移写失败影响", async () => {
  const store = new FailingPutStore();
  const identity = await analysisCacheIdentity(doc, "fingerprint");
  const legacy: AnalysisDoc = {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: ANALYSIS_PROMPT_VERSION,
    model: "model-a",
    configFingerprint: identity.configFingerprint,
    generatedAt: "2026-08-04T00:00:00.000Z",
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    overview: "legacy 简介",
    characters: [],
    performanceTips: ["建议"],
    overallScore: 80,
    scoreComment: "评语",
    aiProbability: 30,
    aiReason: "理由",
  };
  store.data.set(identity.legacyKey, JSON.stringify(legacy));
  store.failingKeys.add(identity.key);

  const loaded = await loadAnalysisCache(store, identity);

  assert.equal(loaded?.inputFingerprint, identity.inputFingerprint);
  assert.equal(loaded?.overview, legacy.overview);
  assert.equal(await store.get(identity.key), null, "best-effort 写失败时不应伪造 v2 缓存");
});

test("相同分析缓存键的并发请求只执行一次", async () => {
  const inflight = new Map<string, AnalysisFlight<number>>();
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const generate = async () => {
    calls += 1;
    await gate;
    return calls;
  };
  const first = runAnalysisSingleFlight(inflight, "same", generate);
  const second = runAnalysisSingleFlight(inflight, "same", generate);
  assert.equal(calls, 1);
  release();
  assert.equal(await first, 1);
  assert.equal(await second, 1);
  assert.equal(await runAnalysisSingleFlight(inflight, "same", async () => ++calls), 2);
});

test("分析 singleflight:一个订阅者断开不取消另一个订阅者", async () => {
  const inflight = new Map<string, AnalysisFlight<number>>();
  const firstController = new AbortController();
  const secondController = new AbortController();
  const firstReason = new DOMException("first left", "AbortError");
  let sharedSignal!: AbortSignal;
  let release!: (value: number) => void;
  let calls = 0;
  const gate = new Promise<number>((resolve) => {
    release = resolve;
  });
  const generate = async (signal: AbortSignal) => {
    calls += 1;
    sharedSignal = signal;
    return gate;
  };

  const first = runAnalysisSingleFlight(inflight, "same", generate, firstController.signal);
  const second = runAnalysisSingleFlight(inflight, "same", generate, secondController.signal);
  firstController.abort(firstReason);

  await assert.rejects(first, (error) => error === firstReason);
  assert.equal(sharedSignal.aborted, false);
  assert.equal(calls, 1);
  release(42);
  assert.equal(await second, 42);
  assert.equal(inflight.size, 0);
});

test("分析 singleflight:全部订阅者断开才取消共享生成", async () => {
  const inflight = new Map<string, AnalysisFlight<number>>();
  const firstController = new AbortController();
  const secondController = new AbortController();
  let sharedSignal!: AbortSignal;
  let generationRejected!: (reason: unknown) => void;
  const generate = (signal: AbortSignal) => {
    sharedSignal = signal;
    return new Promise<number>((_resolve, reject) => {
      generationRejected = reject;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };

  const first = runAnalysisSingleFlight(inflight, "same", generate, firstController.signal);
  const second = runAnalysisSingleFlight(inflight, "same", generate, secondController.signal);
  firstController.abort(new DOMException("first left", "AbortError"));
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(sharedSignal.aborted, false);

  secondController.abort(new DOMException("second left", "AbortError"));
  await assert.rejects(second, { name: "AbortError" });
  assert.equal(sharedSignal.aborted, true);
  await Promise.resolve();
  assert.equal(inflight.size, 0);
  // 避免测试夹具在实现缺陷下永久悬挂。
  generationRejected(sharedSignal.reason);
});

test("分析 singleflight:旧取消任务结算前不双跑，等待者仍可立即取消", async () => {
  const inflight = new Map<string, AnalysisFlight<number>>();
  const ownerController = new AbortController();
  const waiterController = new AbortController();
  const leavingController = new AbortController();
  let calls = 0;
  let activeGenerations = 0;
  let maxActiveGenerations = 0;
  let settleCancelled!: () => void;
  const generate = (signal: AbortSignal): Promise<number> => {
    calls += 1;
    activeGenerations += 1;
    maxActiveGenerations = Math.max(maxActiveGenerations, activeGenerations);
    if (calls === 1) {
      return new Promise<number>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          // 模拟 LLM 已取消，但退款/资源清理尚未结束。
          settleCancelled = () => {
            activeGenerations -= 1;
            reject(signal.reason);
          };
        }, { once: true });
      });
    }
    activeGenerations -= 1;
    return Promise.resolve(42);
  };

  const owner = runAnalysisSingleFlight(inflight, "same", generate, ownerController.signal);
  ownerController.abort(new DOMException("owner left", "AbortError"));
  await assert.rejects(owner, { name: "AbortError" });

  const waiter = runAnalysisSingleFlight(inflight, "same", generate, waiterController.signal);
  const leaving = runAnalysisSingleFlight(inflight, "same", generate, leavingController.signal);
  await Promise.resolve();
  assert.equal(calls, 1, "旧任务结算前不得启动新 generate/consumeQuota");

  const leavingReason = new DOMException("waiting subscriber left", "AbortError");
  leavingController.abort(leavingReason);
  await assert.rejects(leaving, (error) => error === leavingReason);
  assert.equal(calls, 1);

  settleCancelled();
  assert.equal(await waiter, 42);
  assert.equal(calls, 2);
  assert.equal(maxActiveGenerations, 1);
  assert.equal(inflight.size, 0);
});

test("分析 singleflight:已取消的订阅者不会启动生成", async () => {
  const inflight = new Map<string, AnalysisFlight<number>>();
  const controller = new AbortController();
  const reason = new DOMException("already gone", "AbortError");
  controller.abort(reason);
  let calls = 0;

  await assert.rejects(
    runAnalysisSingleFlight(inflight, "same", async () => ++calls, controller.signal),
    (error) => error === reason,
  );
  assert.equal(calls, 0);
  assert.equal(inflight.size, 0);
});

test("分析 singleflight:生成失败后清理并允许重试", async () => {
  const inflight = new Map<string, AnalysisFlight<number>>();
  let calls = 0;

  await assert.rejects(
    runAnalysisSingleFlight(inflight, "same", async () => {
      calls += 1;
      throw new Error("first failure");
    }),
    /first failure/,
  );
  assert.equal(inflight.size, 0);
  assert.equal(await runAnalysisSingleFlight(inflight, "same", async () => ++calls), 2);
  assert.equal(inflight.size, 0);
});

test("分析路由:最后订阅者断开会取消 LLM 并退还已扣配额", { timeout: 5_000 }, async (t) => {
  const store = new MemoryStore();
  store.data.set(`script:${doc.id}`, JSON.stringify({ ...doc, parserVersion: PARSER_VERSION }));
  const config = loadConfig({
    ACCESS_TOKEN: "analysis-reader-token",
    ANNOTATE_PROVIDER: "openai",
    OPENAI_COMPAT_BASE_URL: "https://api.example.com/v1",
    OPENAI_COMPAT_FORMAT: "chat",
    OPENAI_COMPAT_API_KEY: "test-key",
    ANNOTATE_MODEL: "test-model",
    DAILY_ANALYSIS_LIMIT: "1",
  });
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  t.after(() => {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  });
  console.error = () => {};

  let upstreamSignal: AbortSignal | undefined;
  let markFetchStarted!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    markFetchStarted = resolve;
  });
  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    upstreamSignal = init?.signal ?? undefined;
    markFetchStarted();
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = () => reject(
        upstreamSignal?.reason ?? new DOMException("upstream aborted", "AbortError"),
      );
      upstreamSignal?.addEventListener("abort", onAbort, { once: true });
      if (upstreamSignal?.aborted) onAbort();
    });
  }) as typeof fetch;

  const requestController = new AbortController();
  const within = <T>(promise: Promise<T>, label: string) => new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`timeout:${label}`)), 500);
    void promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
  const pending = Promise.resolve(createApp({ store, config }).request(`/api/analysis/${doc.id}`, {
    method: "POST",
    headers: {
      authorization: "Bearer analysis-reader-token",
      "content-type": "application/json",
    },
    body: "{}",
    signal: requestController.signal,
  }));
  const startOutcome = await within(Promise.race([
    fetchStarted.then(() => ({ kind: "fetch" as const })),
    pending.then(async (response) => ({
      kind: "response" as const,
      status: response.status,
      body: await response.text(),
    })),
  ]), "fetch-started");
  assert.deepEqual(startOutcome, { kind: "fetch" });
  assert.equal(await getUsedToday(store, "__shared__", "analyze"), 1);

  requestController.abort(new DOMException("client disconnected", "AbortError"));
  await within(pending, "request-settled");
  assert.equal(upstreamSignal?.aborted, true);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await getUsedToday(store, "__shared__", "analyze") === 0) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(await getUsedToday(store, "__shared__", "analyze"), 0);
});

test("剧本删除后分析结果不得回写缓存", async () => {
  const store = new MemoryStore();
  const identity = await analysisCacheIdentity(doc, "fingerprint");
  const result: AnalysisDoc = {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: ANALYSIS_PROMPT_VERSION,
    model: "model-a",
    configFingerprint: identity.configFingerprint,
    generatedAt: "2026-08-04T00:00:00.000Z",
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    overview: "简介",
    characters: [],
    performanceTips: ["建议"],
    overallScore: 80,
    scoreComment: "评语",
    aiProbability: 30,
    aiReason: "理由",
  };
  await store.delete(`script:${doc.id}`);
  await assert.rejects(persistAnalysisCache(store, identity, result), /剧本已被删除/);
  assert.equal(await store.get(identity.key), null);
  assert.equal(await loadAnalysisCache(store, identity), null);
});

test("公开分析结果剥离模型、指纹和 token 用量", () => {
  const internal: AnalysisDoc = {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: 1,
    inputFingerprint: "input-fingerprint",
    model: "model-a",
    configFingerprint: "fingerprint",
    generatedAt: "2026-08-04T00:00:00.000Z",
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    overview: "简介",
    characters: [],
    performanceTips: ["建议"],
    overallScore: 80,
    scoreComment: "评语",
    aiProbability: 30,
    aiReason: "理由",
  };
  const view = analysisView(internal);
  assert.equal(view.overallScore, 80);
  assert.equal("model" in view, false);
  assert.equal("usage" in view, false);
  assert.equal("configFingerprint" in view, false);
  assert.equal("inputFingerprint" in view, false);
});

test("分析上下文不包含旧圣经或检索包装", () => {
  const context = buildAnalysisContext(doc);
  assert.match(context, /完整原文/);
  assert.doesNotMatch(context, /analysis_brief|analysis_retrieval|剧本圣经/);
});

test("旧评分/AI痕迹/简介任务分配自动合并到 analysis", async () => {
  const store = new MemoryStore();
  store.data.set("config:settings", JSON.stringify({
    providers: [{
      id: "provider",
      name: "测试供应商",
      provider: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKey: "key",
      openaiFormat: "chat",
    }],
    presets: [
      { id: "score-model", name: "评分", providerId: "provider", model: "score" },
      { id: "overview-model", name: "简介", providerId: "provider", model: "overview" },
    ],
    assignments: { score: "score-model", overview: "overview-model" },
  }));

  const settings = await getSettings(store);
  assert.equal(settings.assignments.analysis, "overview-model");
});
