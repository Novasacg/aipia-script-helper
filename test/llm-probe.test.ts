import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { loadConfig } from "../src/config.ts";
import { modelsEndpoint, probeModel } from "../src/core/llm-probe.ts";
import { openAIProviderOptions, openAIResponsesOptions, openAIUsesResponsesApi } from "../src/core/llm-compat.ts";
import { createLlmClient } from "../src/core/llm.ts";
import type { LlmRequest } from "../src/core/llm-types.ts";

test("openai 兼容:baseUrl 已含 /v1,直接拼 /models", () => {
  assert.equal(modelsEndpoint("openai", "https://api.deepseek.com/v1"), "https://api.deepseek.com/v1/models");
  // 容错末尾斜杠
  assert.equal(modelsEndpoint("openai", "https://api.moonshot.cn/v1/"), "https://api.moonshot.cn/v1/models");
  // 不替用户填的 /v1 之外的路径(如智谱 /api/paas/v4)
  assert.equal(
    modelsEndpoint("openai", "https://open.bigmodel.cn/api/paas/v4"),
    "https://open.bigmodel.cn/api/paas/v4/models",
  );
});

test("anthropic:根地址补 /v1/models(带 limit),空地址回落官方", () => {
  assert.equal(modelsEndpoint("anthropic", "https://api.ailjf.cc"), "https://api.ailjf.cc/v1/models?limit=1000");
  assert.equal(modelsEndpoint("anthropic", ""), "https://api.anthropic.com/v1/models?limit=1000");
  // 用户多填了 /v1 时不重复
  assert.equal(modelsEndpoint("anthropic", "https://api.ailjf.cc/v1"), "https://api.ailjf.cc/v1/models?limit=1000");
  assert.equal(modelsEndpoint("anthropic", "https://api.ailjf.cc/v1/"), "https://api.ailjf.cc/v1/models?limit=1000");
});

test("sub2api 中转:使用 Responses API,启用 fast 服务档位和高度思考", () => {
  assert.equal(openAIUsesResponsesApi("https://sub2api.piaxi.fun/v1"), true);
  assert.equal(openAIUsesResponsesApi("https://api.deepseek.com/v1"), false);
  assert.equal(openAIUsesResponsesApi("https://api.deepseek.com/v1", "responses"), true);
  assert.equal(openAIUsesResponsesApi("https://sub2api.piaxi.fun/v1", "chat"), false);
  assert.deepEqual(openAIResponsesOptions("https://sub2api.piaxi.fun/v1"), {
    service_tier: "fast",
    reasoning: { effort: "high" },
  });
  assert.deepEqual(openAIResponsesOptions("https://api.deepseek.com/v1"), { reasoning: { effort: "high" } });

  // 若将来临时退回 chat completions,仍保持同一档位语义。
  assert.deepEqual(openAIProviderOptions("https://sub2api.piaxi.fun/v1"), {
    service_tier: "fast",
    reasoning_effort: "high",
  });
  assert.deepEqual(openAIProviderOptions("https://api.deepseek.com/v1"), { reasoning_effort: "high" });
});

test("openai 格式:环境变量可指定,未指定时 sub2api 自动推断 responses", () => {
  assert.equal(
    loadConfig({ ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_BASE_URL: "https://sub2api.piaxi.fun/v1" })
      .openaiCompatFormat,
    "responses",
  );
  assert.equal(
    loadConfig({
      ANNOTATE_PROVIDER: "openai",
      OPENAI_COMPAT_BASE_URL: "https://sub2api.piaxi.fun/v1",
      OPENAI_COMPAT_FORMAT: "chat",
    }).openaiCompatFormat,
    "chat",
  );
  assert.equal(
    loadConfig({ ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_BASE_URL: "https://api.deepseek.com/v1" })
      .openaiCompatFormat,
    "chat",
  );
});

function chatResponse(): Response {
  const frame = JSON.stringify({
    choices: [{ delta: { content: '{"ok":true}' }, finish_reason: "stop" }],
  });
  return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function probeConfig() {
  return {
    ...loadConfig({
      ANNOTATE_PROVIDER: "openai",
      OPENAI_COMPAT_FORMAT: "chat",
      OPENAI_COMPAT_BASE_URL: "https://probe.example.test/v1",
      OPENAI_COMPAT_API_KEY: "test-key",
    }),
    llmMaxConcurrency: 1,
  };
}

interface ProbeFetchState {
  firstSignal?: AbortSignal;
  fetchCalls: number;
}

function mockHangingFirstFetch(t: TestContext): ProbeFetchState {
  const state: ProbeFetchState = { fetchCalls: 0 };
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    state.fetchCalls += 1;
    if (state.fetchCalls > 1) return chatResponse();
    state.firstSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      const signal = state.firstSignal!;
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort);
        reject(signal.reason);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  });
  return state;
}

const followupRequest: LlmRequest = {
  system: "system",
  jsonNote: "json",
  schema: { type: "object" },
  context: "context",
  instruction: "instruction",
};

async function assertFollowupGetsSlot(config: ReturnType<typeof probeConfig>): Promise<void> {
  const followup = createLlmClient(config).complete(followupRequest);
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    followup,
    new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("探测结束后 LLM 槽位未释放")), 250);
    }),
  ]).finally(() => clearTimeout(watchdog));
  assert.equal(result.text, '{"ok":true}');
}

test("模型探测超时会中止上游并释放全局 LLM 槽位", async (t: TestContext) => {
  const state = mockHangingFirstFetch(t);
  const config = probeConfig();

  const timedOut = await probeModel(config, { timeoutMs: 5 });
  assert.deepEqual(timedOut, { ok: false, message: "测试超时(60 秒未返回)" });
  assert.equal(state.firstSignal?.aborted, true);
  assert.equal((state.firstSignal?.reason as Error).message, "测试超时(60 秒未返回)");

  await assertFollowupGetsSlot(config);
  assert.equal(state.fetchCalls, 2);
});

test("模型探测跟随 HTTP 断连立即中止上游并释放槽位", async (t: TestContext) => {
  const state = mockHangingFirstFetch(t);
  const config = probeConfig();
  const external = new AbortController();
  const reason = new Error("管理员已离开测试页");

  const probing = probeModel(config, { signal: external.signal, timeoutMs: 60_000 });
  assert.equal(state.fetchCalls, 1);
  external.abort(reason);
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const disconnected = await Promise.race([
    probing,
    new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("HTTP 断连未快速结束模型探测")), 250);
    }),
  ]).finally(() => clearTimeout(watchdog));

  assert.deepEqual(disconnected, { ok: false, message: reason.message });
  assert.equal(state.firstSignal?.aborted, true);
  assert.equal(state.firstSignal?.reason, reason);

  await assertFollowupGetsSlot(config);
  assert.equal(state.fetchCalls, 2);
});
