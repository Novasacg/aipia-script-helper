import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { loadConfig, type AppConfig, type OpenAICompatFormat, type OpenAIReasoningEffort } from "../src/config.ts";
import { createLlmClient } from "../src/core/llm.ts";
import { resetReasoningEffortRejections } from "../src/core/llm-compat.ts";
import type { LlmRequest, LlmResult, LlmUsage } from "../src/core/llm-types.ts";

const schema = {
  type: "object",
  properties: { value: { type: "number" } },
  required: ["value"],
  additionalProperties: false,
};

const request: LlmRequest = {
  system: "system-rule",
  jsonNote: "return-json",
  schema,
  context: "stable-context",
  instruction: "current-instruction",
  maxOutputTokens: 321,
  temperature: 0.25,
};

interface FetchCall {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: string;
}

function config(
  format: OpenAICompatFormat,
  baseUrl: string,
  model: string,
  effort: OpenAIReasoningEffort = "high",
): AppConfig {
  return loadConfig({
    ANNOTATE_PROVIDER: "openai",
    OPENAI_COMPAT_FORMAT: format,
    OPENAI_COMPAT_BASE_URL: baseUrl,
    OPENAI_COMPAT_API_KEY: "contract-secret",
    ANNOTATE_MODEL: model,
    OPENAI_REASONING_EFFORT: effort,
  });
}

function sseEvent(value: unknown, event = ""): string {
  const eventLine = event ? `event: ${event}\n` : "";
  return `${eventLine}data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
}

/** 把 SSE 拆到事件和 JSON 边界之外，黑盒验证客户端不依赖 fetch 分块方式。 */
function chunkedSseResponse(wire: string): Response {
  const cuts = [11, Math.floor(wire.length / 2), wire.length - 7]
    .filter((cut, index, all) => cut > 0 && cut < wire.length && all.indexOf(cut) === index)
    .sort((a, b) => a - b);
  const chunks: string[] = [];
  let start = 0;
  for (const cut of cuts) {
    chunks.push(wire.slice(start, cut));
    start = cut;
  }
  chunks.push(wire.slice(start));
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function mockResponses(t: TestContext, responses: Array<() => Response>): FetchCall[] {
  const calls: FetchCall[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const response = responses.shift();
    calls.push({
      url: input instanceof Request ? input.url : String(input),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: String(init?.body ?? ""),
    });
    // 额外请求用不会重试的 400 立即失败，避免契约破坏时进入 2s/8s 退避。
    if (response === undefined) return new Response("unexpected extra request", { status: 400 });
    return response();
  });
  return calls;
}

function mockFetch(t: TestContext, wires: string[]): FetchCall[] {
  return mockResponses(t, wires.map((wire) => () => chunkedSseResponse(wire)));
}

function assertUsage(result: LlmResult, usage: LlmUsage): void {
  assert.deepEqual(result.usage, usage);
  assert.ok(result.timing);
  assert.equal(typeof result.timing.totalMs, "number");
  assert.equal(typeof result.timing.firstDeltaMs, "number");
}

function assertJsonHeaders(headers: Headers, gemini = false): void {
  assert.equal(headers.get("authorization"), "Bearer contract-secret");
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("x-goog-api-key"), gemini ? "contract-secret" : null);
}

test("createLlmClient OpenAI chat：请求与 SSE 完成/截断契约", async (t) => {
  const completeWire = [
    sseEvent({ choices: [{ delta: { content: '{"value":' }, finish_reason: null }] }),
    sseEvent({ choices: [{ delta: { content: "1}" }, finish_reason: null }] }),
    sseEvent({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 3,
        prompt_tokens_details: { cached_tokens: 4 },
      },
    }),
    sseEvent("[DONE]"),
  ].join("");
  const truncatedWire = [
    sseEvent({ choices: [{ delta: { content: '{"value":' }, finish_reason: null }] }),
    sseEvent({
      choices: [{ delta: { content: "2" }, finish_reason: "length" }],
      usage: { prompt_tokens: 7, completion_tokens: 2, prompt_cache_hit_tokens: 1 },
    }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [completeWire, truncatedWire]);
  const client = createLlmClient(config("chat", "https://chat.example.test/v1", "chat-model"));

  const deltas: string[] = [];
  const complete = await client.complete(request, (delta) => deltas.push(delta));
  assert.deepEqual(deltas, ['{"value":', "1}"]);
  assert.equal(complete.text, '{"value":1}');
  assert.equal(complete.truncated, false);
  assertUsage(complete, { inputTokens: 12, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 0 });

  const truncatedDeltas: string[] = [];
  const truncated = await client.complete(request, (delta) => truncatedDeltas.push(delta));
  assert.deepEqual(truncatedDeltas, ['{"value":', "2"]);
  assert.equal(truncated.text, null);
  assert.equal(truncated.truncated, true);
  assertUsage(truncated, { inputTokens: 7, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0 });

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, "https://chat.example.test/v1/chat/completions");
    assert.equal(call.method, "POST");
    assertJsonHeaders(call.headers);
  }
  const body = JSON.parse(calls[0]!.body);
  assert.deepEqual(body, {
    model: "chat-model",
    reasoning_effort: "high",
    max_tokens: 321,
    temperature: 0.25,
    response_format: { type: "json_object" },
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: "system", content: "system-rule\nreturn-json" },
      { role: "user", content: "stable-context\n\ncurrent-instruction" },
    ],
  });
  assert.equal(calls[1]!.body, calls[0]!.body);
});

test("createLlmClient 官方 DeepSeek Chat：max 经 json_object 回退不丢失并回收 reasoning_content", async (t) => {
  const expectedText = '{"value":1}';
  const successWire = [
    sseEvent({
      choices: [{
        delta: { reasoning_content: expectedText },
        finish_reason: null,
      }],
    }),
    sseEvent({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 13,
        completion_tokens: 4,
        prompt_tokens_details: { cached_tokens: 5 },
      },
    }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockResponses(t, [
    () => new Response("response_format is not supported", { status: 400 }),
    () => chunkedSseResponse(successWire),
  ]);
  const client = createLlmClient(config(
    "chat",
    "https://api.deepseek.com/v1",
    "deepseek-flash",
    "max",
  ));
  const deltas: string[] = [];

  const result = await client.complete(request, (delta) => deltas.push(delta));

  assert.equal(result.text, expectedText);
  assert.equal(result.truncated, false);
  assert.deepEqual(deltas, []);
  assert.deepEqual(result.usage, {
    inputTokens: 13,
    outputTokens: 4,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
  });
  assert.ok(result.timing);
  assert.equal(result.timing.firstDeltaMs, null);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, "https://api.deepseek.com/v1/chat/completions");
    assert.equal(call.method, "POST");
    assertJsonHeaders(call.headers);
  }

  const invariantBody = {
    model: "deepseek-flash",
    reasoning_effort: "max",
    thinking: { type: "enabled" },
    max_tokens: 321,
    temperature: 0.25,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: "system", content: "system-rule\nreturn-json" },
      { role: "user", content: "stable-context\n\ncurrent-instruction" },
    ],
  };
  assert.deepEqual(JSON.parse(calls[0]!.body), {
    ...invariantBody,
    response_format: { type: "json_object" },
  });
  assert.deepEqual(JSON.parse(calls[1]!.body), invariantBody);
});

test("createLlmClient DeepSeek Responses：自定义端点 max 请求与 SSE 完成/截断契约", async (t) => {
  const completeWire = [
    sseEvent({ type: "response.output_text.delta", delta: '{"value":' }, "response.output_text.delta"),
    sseEvent({ type: "response.output_text.delta", delta: "1}" }, "response.output_text.delta"),
    sseEvent({
      type: "response.completed",
      response: {
        status: "completed",
        usage: { input_tokens: 15, output_tokens: 3, input_tokens_details: { cached_tokens: 5 } },
      },
    }, "response.completed"),
    sseEvent("[DONE]"),
  ].join("");
  const truncatedWire = [
    sseEvent({ type: "response.output_text.delta", delta: '{"value":2' }, "response.output_text.delta"),
    sseEvent({
      type: "response.incomplete",
      response: {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        usage: { input_tokens: 9, output_tokens: 2, input_tokens_details: { cached_tokens: 2 } },
      },
    }, "response.incomplete"),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [completeWire, truncatedWire]);
  const client = createLlmClient(config("responses", "https://responses.example.test/v1", "deepseek-v4-pro", "max"));

  const deltas: string[] = [];
  const complete = await client.complete(request, (delta) => deltas.push(delta));
  assert.deepEqual(deltas, ['{"value":', "1}"]);
  assert.equal(complete.text, '{"value":1}');
  assert.equal(complete.truncated, false);
  assertUsage(complete, { inputTokens: 15, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 0 });

  const truncatedDeltas: string[] = [];
  const truncated = await client.complete(request, (delta) => truncatedDeltas.push(delta));
  assert.deepEqual(truncatedDeltas, ['{"value":2']);
  assert.equal(truncated.text, null);
  assert.equal(truncated.truncated, true);
  assertUsage(truncated, { inputTokens: 9, outputTokens: 2, cacheReadTokens: 2, cacheWriteTokens: 0 });

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, "https://responses.example.test/v1/responses");
    assert.equal(call.method, "POST");
    assertJsonHeaders(call.headers);
  }
  const body = JSON.parse(calls[0]!.body);
  assert.deepEqual(body, {
    model: "deepseek-v4-pro",
    reasoning: { effort: "max" },
    max_output_tokens: 321,
    store: false,
    stream: true,
    input: [
      { role: "system", content: "system-rule\nreturn-json" },
      { role: "user", content: "stable-context\n\ncurrent-instruction" },
    ],
    text: {
      format: {
        type: "json_schema",
        name: "pia_output",
        strict: true,
        schema,
      },
    },
  });
  assert.equal("temperature" in body, false);
  assert.equal(calls[1]!.body, calls[0]!.body);
});

const explicitEffortScenarios = [
  { name: "官方 DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash" },
  { name: "官方 OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-5.5" },
  { name: "Claude 兼容端点", baseUrl: "https://claude.example.test/v1", model: "claude-opus-4-8" },
  { name: "自定义模型端点", baseUrl: "https://custom.example.test/v1", model: "private-model" },
  { name: "GPT 网关", baseUrl: "https://sub2api.piaxi.fun/v1", model: "gpt-5.5" },
].flatMap((scenario) => (["max", "xhigh"] as const).map((effort) => ({ ...scenario, effort })));

for (const scenario of explicitEffortScenarios) {
  test(`createLlmClient ${scenario.name} ${scenario.effort} Responses：json_schema → json_object → prompt 回退不降档`, async (t) => {
    const expectedText = '{"value":1}';
    const successWire = [
      sseEvent(
        { type: "response.output_text.delta", delta: expectedText },
        "response.output_text.delta",
      ),
      sseEvent({
        type: "response.completed",
        response: {
          status: "completed",
          usage: {
            input_tokens: 17,
            output_tokens: 4,
            input_tokens_details: { cached_tokens: 6 },
          },
        },
      }, "response.completed"),
    ].join("");
    const calls = mockResponses(t, [
      () => new Response("json_schema is not supported", { status: 400 }),
      () => new Response("json_object is not supported", { status: 422 }),
      () => chunkedSseResponse(successWire),
    ]);
    const client = createLlmClient(config(
      "responses",
      scenario.baseUrl,
      scenario.model,
      scenario.effort,
    ));
    const deltas: string[] = [];

    const result = await client.complete(request, (delta) => deltas.push(delta));

    assert.equal(result.text, expectedText);
    assert.equal(result.truncated, false);
    assert.deepEqual(deltas, [expectedText]);
    assertUsage(result, {
      inputTokens: 17,
      outputTokens: 4,
      cacheReadTokens: 6,
      cacheWriteTokens: 0,
    });
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(call.url, `${scenario.baseUrl}/responses`);
      assert.equal(call.method, "POST");
      assertJsonHeaders(call.headers);
    }

    const invariantBody = {
      model: scenario.model,
      ...(new URL(scenario.baseUrl).host === "sub2api.piaxi.fun" ? { service_tier: "fast" } : {}),
      reasoning: { effort: scenario.effort },
      max_output_tokens: 321,
      store: false,
      stream: true,
      input: [
        { role: "system", content: "system-rule\nreturn-json" },
        { role: "user", content: "stable-context\n\ncurrent-instruction" },
      ],
    };
    assert.deepEqual(JSON.parse(calls[0]!.body), {
      ...invariantBody,
      text: {
        format: {
          type: "json_schema",
          name: "pia_output",
          strict: true,
          schema,
        },
      },
    });
    assert.deepEqual(JSON.parse(calls[1]!.body), {
      ...invariantBody,
      text: { format: { type: "json_object" } },
    });
    assert.deepEqual(JSON.parse(calls[2]!.body), invariantBody);
  });
}

for (const scenario of explicitEffortScenarios) {
  test(`createLlmClient ${scenario.name} ${scenario.effort} Chat：json_object → prompt 回退不降档`, async (t) => {
    const successWire = sseEvent({
      choices: [{ delta: { content: '{"value":1}' }, finish_reason: "stop" }],
    });
    const calls = mockResponses(t, [
      () => new Response("response_format is not supported", { status: 400 }),
      () => chunkedSseResponse(successWire),
    ]);
    const client = createLlmClient(config("chat", scenario.baseUrl, scenario.model, scenario.effort));

    const result = await client.complete(request);

    assert.equal(result.text, '{"value":1}');
    assert.equal(calls.length, 2);
    const bodies = calls.map((call) => JSON.parse(call.body) as Record<string, unknown>);
    for (const [index, body] of bodies.entries()) {
      assert.equal(calls[index]!.url, `${scenario.baseUrl}/chat/completions`);
      assert.equal(body.model, scenario.model);
      assert.equal(body.reasoning_effort, scenario.effort);
      assert.equal("reasoning" in body, false);
      assert.equal(body.service_tier, new URL(scenario.baseUrl).host === "sub2api.piaxi.fun" ? "fast" : undefined);
      assert.deepEqual(body.thinking, scenario.model.startsWith("deepseek-") ? { type: "enabled" } : undefined);
      assert.equal(body.temperature, scenario.model.startsWith("claude-") ? undefined : 0.25);
    }
    const { response_format: firstFormat, ...firstBody } = bodies[0]!;
    assert.deepEqual(firstFormat, { type: "json_object" });
    assert.deepEqual(bodies[1], firstBody, "格式回退只移除 response_format，不得调整思考档位");
  });
}

const okChatWire = [
  sseEvent({ choices: [{ delta: { content: '{"value":1}' }, finish_reason: null }] }),
  sseEvent({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
  sseEvent("[DONE]"),
].join("");
const okResponsesWire = [
  sseEvent({ type: "response.output_text.delta", delta: '{"value":1}' }, "response.output_text.delta"),
  sseEvent({
    type: "response.completed",
    response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } },
  }, "response.completed"),
].join("");

for (const format of ["chat", "responses"] as const) {
  for (const effort of ["max", "xhigh"] as const) {
    test(`createLlmClient ${format}：上游拒绝 ${effort} 参数时去掉 effort 重发一次，不换档`, async (t) => {
      resetReasoningEffortRejections();
      t.after(resetReasoningEffortRejections);
      const field = format === "chat" ? "reasoning_effort" : "reasoning.effort";
      const message = `Unsupported ${field}: ${effort}; supported values: low, medium, high`;
      const okWire = format === "chat" ? okChatWire : okResponsesWire;
      const calls = mockResponses(t, [
        () => new Response(message, { status: 400 }),
        () => chunkedSseResponse(okWire),
        () => chunkedSseResponse(okWire),
      ]);
      const client = createLlmClient(config(format, "https://custom.example.test/v1", "private-model", effort));

      const result = await client.complete(request);
      assert.equal(result.text, '{"value":1}');
      assert.equal(calls.length, 2);
      const [first, second] = calls.map((call) => JSON.parse(call.body));
      assert.equal(format === "chat" ? first.reasoning_effort : first.reasoning.effort, effort);
      assert.equal("reasoning_effort" in second, false, "重发去掉参数，不静默换成其它档位");
      assert.equal("reasoning" in second, false);
      // 结构化输出格式不因 effort 回退而降级
      if (format === "chat") assert.deepEqual(second.response_format, first.response_format);
      else assert.deepEqual(second.text, first.text);

      await client.complete(request);
      assert.equal(calls.length, 3, "已记住该供应商拒绝 effort，后续请求不再先失败一次");
      const third = JSON.parse(calls[2]!.body);
      assert.equal("reasoning_effort" in third || "reasoning" in third, false);
    });
  }

  test(`createLlmClient ${format}：与 effort 无关的 400 原样报错，不重发`, async (t) => {
    resetReasoningEffortRejections();
    t.after(resetReasoningEffortRejections);
    const calls = mockResponses(t, [() => new Response("model not found: private-model", { status: 400 })]);
    const client = createLlmClient(config(format, "https://custom.example.test/v1", "private-model", "max"));
    await assert.rejects(client.complete(request), /LLM HTTP 400: model not found/);
    assert.equal(calls.length, 1);
  });
}

test("createLlmClient Gemini：max 配置不泄漏，请求与 SSE 完成/截断契约", async (t) => {
  const completeWire = [
    sseEvent({ candidates: [{ content: { parts: [{ text: '{"value":' }] } }] }),
    sseEvent({ candidates: [{ content: { parts: [{ text: "1}" }] } }] }),
    sseEvent({
      candidates: [{ finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 18, candidatesTokenCount: 3, cachedContentTokenCount: 6 },
    }),
    sseEvent("[DONE]"),
  ].join("");
  const truncatedWire = [
    sseEvent({ candidates: [{ content: { parts: [{ text: '{"value":2' }] } }] }),
    sseEvent({
      candidates: [{ finishReason: "MAX_TOKENS" }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, cachedContentTokenCount: 3 },
    }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [completeWire, truncatedWire]);
  const client = createLlmClient(config("gemini", "https://gemini.example.test/v1beta", "gemini-model", "max"));

  const deltas: string[] = [];
  const complete = await client.complete(request, (delta) => deltas.push(delta));
  assert.deepEqual(deltas, ['{"value":', "1}"]);
  assert.equal(complete.text, '{"value":1}');
  assert.equal(complete.truncated, false);
  assertUsage(complete, { inputTokens: 18, outputTokens: 3, cacheReadTokens: 6, cacheWriteTokens: 0 });

  const truncatedDeltas: string[] = [];
  const truncated = await client.complete(request, (delta) => truncatedDeltas.push(delta));
  assert.deepEqual(truncatedDeltas, ['{"value":2']);
  assert.equal(truncated.text, null);
  assert.equal(truncated.truncated, true);
  assertUsage(truncated, { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0 });

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(
      call.url,
      "https://gemini.example.test/v1beta/models/gemini-model:streamGenerateContent?alt=sse",
    );
    assert.equal(call.method, "POST");
    assertJsonHeaders(call.headers, true);
  }
  const body = JSON.parse(calls[0]!.body);
  assert.deepEqual(body, {
    systemInstruction: { parts: [{ text: "system-rule\nreturn-json" }] },
    contents: [{
      role: "user",
      parts: [{ text: "stable-context\n\ncurrent-instruction" }],
    }],
    generationConfig: {
      maxOutputTokens: 321,
      temperature: 0.25,
      responseMimeType: "application/json",
      responseSchema: schema,
    },
  });
  assert.equal(calls[1]!.body, calls[0]!.body);
});

test("createLlmClient Gemini：schema → JSON → prompt 逐级回退且请求不漂移", async (t) => {
  const expectedText = '{"value":1}';
  const successWire = sseEvent({
    candidates: [{
      content: { parts: [{ text: expectedText }] },
      finishReason: "STOP",
    }],
  });
  const calls = mockResponses(t, [
    () => new Response("responseSchema is not supported", { status: 400 }),
    () => new Response("responseMimeType is not supported", { status: 422 }),
    () => chunkedSseResponse(successWire),
  ]);
  const client = createLlmClient(config(
    "gemini",
    "https://gemini-fallback.example.test/v1beta",
    "models/gemini-prefixed-model",
  ));
  const deltas: string[] = [];

  const result = await client.complete(request, (delta) => deltas.push(delta));

  assert.equal(result.text, expectedText);
  assert.equal(result.truncated, false);
  assert.deepEqual(deltas, [expectedText]);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.equal(
      call.url,
      "https://gemini-fallback.example.test/v1beta/models/gemini-prefixed-model:streamGenerateContent?alt=sse",
    );
    assert.equal(call.method, "POST");
    assertJsonHeaders(call.headers, true);
  }

  const bodies = calls.map((call) => JSON.parse(call.body) as Record<string, unknown>);
  const invariantBody = {
    systemInstruction: { parts: [{ text: "system-rule\nreturn-json" }] },
    contents: [{
      role: "user",
      parts: [{ text: "stable-context\n\ncurrent-instruction" }],
    }],
  };
  const invariantGeneration = { maxOutputTokens: 321, temperature: 0.25 };
  for (const body of bodies) {
    assert.deepEqual(
      {
        systemInstruction: body.systemInstruction,
        contents: body.contents,
      },
      invariantBody,
    );
  }
  assert.deepEqual(bodies.map((body) => body.generationConfig), [
    {
      ...invariantGeneration,
      responseMimeType: "application/json",
      responseSchema: schema,
    },
    {
      ...invariantGeneration,
      responseMimeType: "application/json",
    },
    invariantGeneration,
  ]);
});

test("createLlmClient Gemini：三级格式全失败时保留末级 prompt 诊断", async (t) => {
  const finalSentinel = "FINAL_PROMPT_REJECTION_SENTINEL";
  const calls = mockResponses(t, [
    () => new Response("responseSchema is not supported", { status: 400 }),
    () => new Response("responseMimeType is not supported", { status: 422 }),
    () => new Response(finalSentinel, { status: 400 }),
  ]);
  const client = createLlmClient(config(
    "gemini",
    "https://gemini-fallback-failure.example.test/v1beta",
    "gemini-model",
  ));
  let caught: unknown;

  try {
    await client.complete(request);
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof Error, "all-level Gemini fallback unexpectedly succeeded");
  assert.equal(caught.message.includes(finalSentinel), true);
  assert.equal(calls.length, 3);
});

const missingTerminalCases = [
  {
    name: "OpenAI chat",
    format: "chat" as const,
    baseUrl: "https://chat-eof.example.test/v1",
    model: "chat-model",
    wire: sseEvent({ choices: [{ delta: { content: '{"value":1}' }, finish_reason: null }] }),
  },
  {
    name: "OpenAI responses",
    format: "responses" as const,
    baseUrl: "https://responses-eof.example.test/v1",
    model: "responses-model",
    wire: sseEvent(
      { type: "response.output_text.delta", delta: '{"value":1}' },
      "response.output_text.delta",
    ),
  },
  {
    name: "Gemini",
    format: "gemini" as const,
    baseUrl: "https://gemini-eof.example.test/v1beta",
    model: "gemini-model",
    wire: sseEvent({ candidates: [{ content: { parts: [{ text: '{"value":1}' }] } }] }),
  },
];
const missingTerminalError = /终态|提前结束|不完整|意外中断/i;

for (const scenario of missingTerminalCases) {
  test(`createLlmClient ${scenario.name}：即使 delta 是合法 JSON，无终态 EOF 也必须失败`, async (t) => {
    const calls = mockFetch(t, [scenario.wire]);
    const deltas: string[] = [];
    const client = createLlmClient(config(scenario.format, scenario.baseUrl, scenario.model));

    await assert.rejects(
      client.complete(request, (delta) => deltas.push(delta)),
      missingTerminalError,
    );
    assert.deepEqual(deltas, ['{"value":1}']);
    assert.equal(calls.length, 1);
  });
}

test("createLlmClient OpenAI chat：异常 finish_reason 不得当作成功", async (t) => {
  const wire = [
    sseEvent({ choices: [{ delta: { content: '{"value":1}' }, finish_reason: null }] }),
    sseEvent({ choices: [{ delta: {}, finish_reason: "content_filter" }] }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const client = createLlmClient(config("chat", "https://chat-filter.example.test/v1", "chat-model"));

  await assert.rejects(client.complete(request), /非正常|异常|content_filter/i);
  assert.equal(calls.length, 1);
});

test("createLlmClient OpenAI responses：failed 与非 token 截断都必须失败", async (t) => {
  const failedWire = sseEvent({
    type: "response.failed",
    response: { status: "failed", error: null },
  }, "response.failed");
  const nonTokenIncompleteWire = sseEvent({
    type: "response.incomplete",
    response: {
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
      usage: { input_tokens: 5, output_tokens: 1 },
    },
  }, "response.incomplete");
  const calls = mockFetch(t, [failedWire, nonTokenIncompleteWire]);
  const client = createLlmClient(config(
    "responses",
    "https://responses-terminal.example.test/v1",
    "responses-model",
  ));

  await assert.rejects(client.complete(request), /失败|failed/i);
  await assert.rejects(client.complete(request), /非正常|不完整|content_filter/i);
  assert.equal(calls.length, 2);
});

test("createLlmClient OpenAI responses：refusal.done 不得当作空成功", async (t) => {
  const wire = [
    sseEvent({ type: "response.refusal.done", refusal: "policy refusal" }, "response.refusal.done"),
    sseEvent({
      type: "response.completed",
      response: { status: "completed", usage: { input_tokens: 5, output_tokens: 1 } },
    }, "response.completed"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const client = createLlmClient(config("responses", "https://responses-refusal.example.test/v1", "responses-model"));

  await assert.rejects(client.complete(request), /拒绝|refusal/i);
  assert.equal(calls.length, 1);
});

test("createLlmClient Gemini：promptFeedback.blockReason 必须作为阻断失败", async (t) => {
  const wire = [
    sseEvent({
      promptFeedback: {
        blockReason: "SAFETY",
        blockReasonMessage: "blocked by safety policy",
      },
      usageMetadata: { promptTokenCount: 4 },
    }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const client = createLlmClient(config("gemini", "https://gemini-block.example.test/v1beta", "gemini-model"));

  await assert.rejects(client.complete(request), /阻断|拒绝|安全|SAFETY/i);
  assert.equal(calls.length, 1);
});

test("createLlmClient Gemini：非成功 finishReason 必须失败", async (t) => {
  const wire = [
    sseEvent({ candidates: [{ content: { parts: [{ text: '{"value":1}' }] } }] }),
    sseEvent({
      candidates: [{ finishReason: "SAFETY" }],
      usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2 },
    }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const deltas: string[] = [];
  const client = createLlmClient(config("gemini", "https://gemini-safety.example.test/v1beta", "gemini-model"));

  await assert.rejects(
    client.complete(request, (delta) => deltas.push(delta)),
    /安全|非正常|异常终止|SAFETY/i,
  );
  assert.deepEqual(deltas, ['{"value":1}']);
  assert.equal(calls.length, 1);
});

test("createLlmClient Gemini：thought parts 不得进入 onDelta 或最终文本", async (t) => {
  const wire = [
    sseEvent({
      candidates: [{
        content: {
          parts: [
            { text: "私有思考，不应外泄。", thought: true },
            { text: '{"value":1}' },
          ],
        },
        finishReason: "STOP",
      }],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 3, cachedContentTokenCount: 2 },
    }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const deltas: string[] = [];
  const client = createLlmClient(config("gemini", "https://gemini-thought.example.test/v1beta", "gemini-model"));

  const result = await client.complete(request, (delta) => deltas.push(delta));

  assert.deepEqual(deltas, ['{"value":1}']);
  assert.equal(result.text, '{"value":1}');
  assert.equal(result.truncated, false);
  assertUsage(result, { inputTokens: 11, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0 });
  assert.equal(calls.length, 1);
});

const corruptSseCases = [
  {
    name: "OpenAI chat",
    format: "chat" as const,
    baseUrl: "https://chat-corrupt.example.test/v1",
    model: "chat-model",
    terminal: sseEvent({ choices: [{ delta: {}, finish_reason: "stop" }] }),
  },
  {
    name: "OpenAI responses",
    format: "responses" as const,
    baseUrl: "https://responses-corrupt.example.test/v1",
    model: "responses-model",
    terminal: sseEvent({
      type: "response.completed",
      response: { status: "completed" },
    }, "response.completed"),
  },
  {
    name: "Gemini",
    format: "gemini" as const,
    baseUrl: "https://gemini-corrupt.example.test/v1beta",
    model: "gemini-model",
    terminal: sseEvent({ candidates: [{ finishReason: "STOP" }] }),
  },
];

for (const scenario of corruptSseCases) {
  test(`createLlmClient ${scenario.name}：损坏 JSON data 帧不得被后续正常终态掩盖`, async (t) => {
    const wire = `data: {not-valid-json}\n\n${scenario.terminal}`;
    const calls = mockFetch(t, [wire]);
    const client = createLlmClient(config(scenario.format, scenario.baseUrl, scenario.model));

    await assert.rejects(client.complete(request), /损坏|格式|JSON|帧/i);
    assert.equal(calls.length, 1);
  });
}

test("createLlmClient OpenAI chat：content_filter 后再 stop 仍是冲突终态", async (t) => {
  const wire = [
    sseEvent({ choices: [{ delta: {}, finish_reason: "content_filter" }] }),
    sseEvent({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const client = createLlmClient(config("chat", "https://chat-conflict.example.test/v1", "chat-model"));

  await assert.rejects(client.complete(request), /冲突|非正常|content_filter/i);
  assert.equal(calls.length, 1);
});

test("createLlmClient OpenAI responses：failed 后再 completed 必须拒绝冲突终态", async (t) => {
  const wire = [
    sseEvent({
      type: "response.failed",
      response: { status: "failed", error: null },
    }, "response.failed"),
    sseEvent({
      type: "response.completed",
      response: { status: "completed" },
    }, "response.completed"),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const client = createLlmClient(config(
    "responses",
    "https://responses-conflict.example.test/v1",
    "responses-model",
  ));

  await assert.rejects(client.complete(request), /冲突|failed|失败/i);
  assert.equal(calls.length, 1);
});

test("createLlmClient OpenAI responses：顶层 error 事件不得被 completed 洗成成功", async (t) => {
  const wire = [
    sseEvent({ type: "error", code: "upstream_error", message: "request failed", param: null }, "error"),
    sseEvent({
      type: "response.completed",
      response: { status: "completed", output_text: '{"value":1}' },
    }, "response.completed"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const client = createLlmClient(config("responses", "https://responses-error.example.test/v1", "responses-model"));

  await assert.rejects(client.complete(request), /错误|error/i);
  assert.equal(calls.length, 1);
});

test("createLlmClient Gemini：STOP 与 MAX_TOKENS 冲突终态必须失败", async (t) => {
  const wire = [
    sseEvent({ candidates: [{ content: { parts: [{ text: '{"value":1}' }] }, finishReason: "STOP" }] }),
    sseEvent({ candidates: [{ finishReason: "MAX_TOKENS" }] }),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const client = createLlmClient(config("gemini", "https://gemini-conflict.example.test/v1beta", "gemini-model"));

  await assert.rejects(client.complete(request), /冲突|终态/i);
  assert.equal(calls.length, 1);
});

test("createLlmClient OpenAI responses：空 refusal.done 与最终空 refusal block 也必须拒绝", async (t) => {
  const emptyDoneWire = [
    sseEvent({ type: "response.refusal.done", refusal: "" }, "response.refusal.done"),
    sseEvent({
      type: "response.completed",
      response: { status: "completed" },
    }, "response.completed"),
  ].join("");
  const emptyFinalBlockWire = sseEvent({
    type: "response.completed",
    response: {
      status: "completed",
      output: [{
        type: "message",
        content: [{ type: "refusal", refusal: "" }],
      }],
    },
  }, "response.completed");
  const calls = mockFetch(t, [emptyDoneWire, emptyFinalBlockWire]);
  const client = createLlmClient(config(
    "responses",
    "https://responses-empty-refusal.example.test/v1",
    "responses-model",
  ));

  await assert.rejects(client.complete(request), /拒绝|refusal/i);
  await assert.rejects(client.complete(request), /拒绝|refusal/i);
  assert.equal(calls.length, 2);
});

test("createLlmClient OpenAI responses：非 SSE completed JSON 返回文本与 usage", async (t) => {
  const payload = {
    status: "completed",
    output: [{
      type: "message",
      content: [{ type: "output_text", text: '{"value":1}' }],
    }],
    usage: { input_tokens: 21, output_tokens: 3, input_tokens_details: { cached_tokens: 7 } },
  };
  const calls = mockResponses(t, [() => jsonResponse(payload)]);
  const client = createLlmClient(config(
    "responses",
    "https://responses-json.example.test/v1",
    "responses-model",
  ));

  const result = await client.complete(request);

  assert.equal(result.text, '{"value":1}');
  assert.equal(result.truncated, false);
  assert.deepEqual(result.usage, {
    inputTokens: 21,
    outputTokens: 3,
    cacheReadTokens: 7,
    cacheWriteTokens: 0,
  });
  assert.equal(calls.length, 1);
});

test("createLlmClient OpenAI responses：非 SSE failed/refusal JSON 必须拒绝", async (t) => {
  const failed = {
    status: "failed",
    error: { message: "upstream failed" },
  };
  const refusal = {
    status: "completed",
    output: [{
      type: "message",
      content: [{ type: "refusal", refusal: "policy refusal" }],
    }],
  };
  const calls = mockResponses(t, [() => jsonResponse(failed), () => jsonResponse(refusal)]);
  const client = createLlmClient(config(
    "responses",
    "https://responses-json-errors.example.test/v1",
    "responses-model",
  ));

  await assert.rejects(client.complete(request), /失败|failed/i);
  await assert.rejects(client.complete(request), /拒绝|refusal/i);
  assert.equal(calls.length, 2);
});

test("createLlmClient Gemini：非 SSE STOP JSON 成功且过滤 thought parts", async (t) => {
  const payload = {
    candidates: [{
      content: {
        parts: [
          { text: "private thought", thought: true },
          { text: '{"value":1}' },
        ],
      },
      finishReason: "STOP",
    }],
    usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 3, cachedContentTokenCount: 4 },
  };
  const calls = mockResponses(t, [() => jsonResponse(payload)]);
  const deltas: string[] = [];
  const client = createLlmClient(config("gemini", "https://gemini-json.example.test/v1beta", "gemini-model"));

  const result = await client.complete(request, (delta) => deltas.push(delta));

  assert.deepEqual(deltas, ['{"value":1}']);
  assert.equal(result.text, '{"value":1}');
  assert.equal(result.truncated, false);
  assertUsage(result, { inputTokens: 14, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 0 });
  assert.equal(calls.length, 1);
});

test("createLlmClient Gemini：非 SSE MAX_TOKENS JSON 返回截断", async (t) => {
  const payload = {
    candidates: [{
      content: { parts: [{ text: '{"value":' }] },
      finishReason: "MAX_TOKENS",
    }],
    usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2, cachedContentTokenCount: 1 },
  };
  const calls = mockResponses(t, [() => jsonResponse(payload)]);
  const client = createLlmClient(config(
    "gemini",
    "https://gemini-json-truncated.example.test/v1beta",
    "gemini-model",
  ));

  const result = await client.complete(request);

  assert.equal(result.text, null);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.usage, {
    inputTokens: 9,
    outputTokens: 2,
    cacheReadTokens: 1,
    cacheWriteTokens: 0,
  });
  assert.equal(calls.length, 1);
});

test("createLlmClient Gemini：非 SSE promptFeedback block JSON 必须拒绝", async (t) => {
  const payload = {
    promptFeedback: { blockReason: "SAFETY" },
    usageMetadata: { promptTokenCount: 3 },
  };
  const calls = mockResponses(t, [() => jsonResponse(payload)]);
  const client = createLlmClient(config(
    "gemini",
    "https://gemini-json-block.example.test/v1beta",
    "gemini-model",
  ));

  await assert.rejects(client.complete(request), /拒绝|阻断|安全|SAFETY/i);
  assert.equal(calls.length, 1);
});

test("createLlmClient OpenAI chat：非 SSE JSON 响应明确拒绝", async (t) => {
  const payload = {
    choices: [{
      message: { content: '{"value":1}' },
      finish_reason: "stop",
    }],
    usage: { prompt_tokens: 6, completion_tokens: 3 },
  };
  const calls = mockResponses(t, [() => jsonResponse(payload)]);
  const client = createLlmClient(config("chat", "https://chat-json.example.test/v1", "chat-model"));

  await assert.rejects(client.complete(request), /流|响应格式|结束/i);
  assert.equal(calls.length, 1);
});

test("createLlmClient MiMo Chat：只走 prompt 模式且不发 response_format", async (t) => {
  const wire = [
    sseEvent({ choices: [{ delta: { content: '{"value":1}' }, finish_reason: null }] }),
    sseEvent({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 6, completion_tokens: 3 },
    }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const client = createLlmClient(config("chat", "https://mimo.example.test/v1", "mimo-v2.5-pro", "max"));

  const result = await client.complete(request);

  assert.equal(result.text, '{"value":1}');
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0]!.body) as Record<string, unknown>;
  assert.equal("response_format" in body, false);
  assert.deepEqual(body.thinking, { type: "enabled" });
  assert.equal(body.reasoning_effort, "max");
  assert.equal("reasoning" in body, false);
});

test("createLlmClient Claude Chat：max 原样发送且不注入 DeepSeek 字段或重新引入 temperature", async (t) => {
  const wire = [
    sseEvent({ choices: [{ delta: { content: '{"value":1}' }, finish_reason: null }] }),
    sseEvent({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    sseEvent("[DONE]"),
  ].join("");
  const calls = mockFetch(t, [wire]);
  const client = createLlmClient(config("chat", "https://claude.example.test/v1", "claude-opus-4-8", "max"));

  const result = await client.complete(request);

  assert.equal(result.text, '{"value":1}');
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0]!.body) as Record<string, unknown>;
  assert.equal(body.reasoning_effort, "max");
  for (const field of ["reasoning", "thinking", "temperature"]) {
    assert.equal(field in body, false, `${field} must not be added to Claude Chat`);
  }
});
