import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { createLlmClient } from "../src/core/llm.ts";
import type { LlmRequest, LlmResult, LlmUsage } from "../src/core/llm-types.ts";

const schema = {
  type: "object",
  properties: { value: { type: "number" } },
  required: ["value"],
  additionalProperties: false,
};

const request: LlmRequest = {
  system: "system-rule",
  jsonNote: "native-schema-does-not-need-this-note",
  schema,
  context: "stable-context",
  instruction: "current-instruction",
  maxOutputTokens: 321,
  // Anthropic adaptive thinking 明确禁止采样参数，即使调用方传入也不得下发。
  temperature: 0.25,
};

interface FetchCall {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

interface UsageFixture {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function config(): AppConfig {
  return loadConfig({
    ANNOTATE_PROVIDER: "anthropic",
    ANTHROPIC_BASE_URL: "https://anthropic.example.test",
    ANTHROPIC_API_KEY: "anthropic-contract-secret",
    ANNOTATE_MODEL: "claude-opus-4-8",
  });
}

function sseEvent(event: string, value: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
}

function anthropicWire(
  stopReason: "end_turn" | "stop_sequence" | "max_tokens" | "refusal" | null,
  deltas: string[],
  usage: UsageFixture,
): string {
  const events = [
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: `msg-${stopReason}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-4-8",
        content: [],
        container: null,
        stop_reason: null,
        stop_sequence: null,
        stop_details: null,
        usage: {
          input_tokens: usage.input,
          output_tokens: 1,
          cache_creation_input_tokens: usage.cacheWrite,
          cache_read_input_tokens: usage.cacheRead,
          cache_creation: null,
          inference_geo: null,
          output_tokens_details: null,
          server_tool_use: null,
        },
      },
    }),
    sseEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "", citations: null },
    }),
    ...deltas.map((text) => sseEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    })),
    sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
    sseEvent("message_delta", {
      type: "message_delta",
      delta: {
        container: null,
        stop_reason: stopReason,
        stop_sequence: null,
        stop_details: null,
      },
      usage: {
        input_tokens: usage.input,
        output_tokens: usage.output,
        cache_creation_input_tokens: usage.cacheWrite,
        cache_read_input_tokens: usage.cacheRead,
        output_tokens_details: null,
        server_tool_use: null,
      },
    }),
    sseEvent("message_stop", { type: "message_stop" }),
  ];
  return events.join("");
}

/** 故意跨 SSE 行与 JSON 边界分块，交由真实 Anthropic SDK 解析。 */
function streamResponse(wire: string): Response {
  const cuts = [13, Math.floor(wire.length / 2), wire.length - 9]
    .filter((cut, index, all) => cut > 0 && cut < wire.length && all.indexOf(cut) === index)
    .sort((a, b) => a - b);
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let offset = 0;
      for (const cut of cuts) {
        controller.enqueue(encoder.encode(wire.slice(offset, cut)));
        offset = cut;
      }
      controller.enqueue(encoder.encode(wire.slice(offset)));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function mockFetch(t: TestContext, wires: string[]): FetchCall[] {
  const calls: FetchCall[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const normalized = new Request(input, init);
    calls.push({
      url: normalized.url,
      method: normalized.method,
      headers: new Headers(normalized.headers),
      body: await normalized.text(),
    });
    const wire = wires.shift();
    // 用不可重试的 400 快速暴露意外多请求，避免 SDK 进入退避。
    if (wire === undefined) return new Response("unexpected extra request", { status: 400 });
    return streamResponse(wire);
  });
  return calls;
}

function assertUsageAndTiming(result: LlmResult, usage: LlmUsage): void {
  assert.deepEqual(result.usage, usage);
  assert.ok(result.timing);
  assert.equal(typeof result.timing.firstDeltaMs, "number");
  assert.equal(typeof result.timing.totalMs, "number");
}

function assertRequestContract(call: FetchCall): void {
  assert.equal(call.url, "https://anthropic.example.test/v1/messages");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.get("x-api-key"), "anthropic-contract-secret");
  assert.equal(call.headers.get("anthropic-version"), "2023-06-01");
  assert.equal(call.headers.get("accept"), "application/json");
  assert.equal(call.headers.get("content-type"), "application/json");

  const body = JSON.parse(call.body);
  assert.deepEqual(body, {
    model: "claude-opus-4-8",
    max_tokens: 321,
    thinking: { type: "adaptive" },
    output_config: {
      effort: "high",
      format: { type: "json_schema", schema },
    },
    system: [{
      type: "text",
      text: "system-rule",
      cache_control: { type: "ephemeral" },
    }],
    messages: [{
      role: "user",
      content: [
        { type: "text", text: "stable-context", cache_control: { type: "ephemeral" } },
        { type: "text", text: "current-instruction" },
      ],
    }],
    stream: true,
  });
  assert.equal("temperature" in body, false);
  assert.equal("budget_tokens" in body, false);
  assert.equal("budget_tokens" in (body.thinking as Record<string, unknown>), false);
}

test("createLlmClient Anthropic：end_turn 流式文本、缓存 usage 与请求契约", async (t) => {
  const calls = mockFetch(t, [anthropicWire(
    "end_turn",
    ['{"value":', "1}"],
    { input: 17, output: 5, cacheRead: 7, cacheWrite: 6 },
  )]);
  const client = createLlmClient(config());
  const deltas: string[] = [];

  const result = await client.complete(request, (delta) => deltas.push(delta));

  assert.deepEqual(deltas, ['{"value":', "1}"]);
  assert.equal(result.text, '{"value":1}');
  assert.equal(result.truncated, false);
  assertUsageAndTiming(result, {
    inputTokens: 17,
    outputTokens: 5,
    cacheReadTokens: 7,
    cacheWriteTokens: 6,
  });
  assert.equal(calls.length, 1);
  assertRequestContract(calls[0]!);
});

test("createLlmClient Anthropic：max_tokens 保留 delta/usage 但返回 text:null", async (t) => {
  const calls = mockFetch(t, [anthropicWire(
    "max_tokens",
    ['{"value":'],
    { input: 9, output: 2, cacheRead: 3, cacheWrite: 4 },
  )]);
  const client = createLlmClient(config());
  const deltas: string[] = [];

  const result = await client.complete(request, (delta) => deltas.push(delta));

  assert.deepEqual(deltas, ['{"value":']);
  assert.equal(result.text, null);
  assert.equal(result.truncated, true);
  assertUsageAndTiming(result, {
    inputTokens: 9,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
  });
  assert.equal(calls.length, 1);
  assertRequestContract(calls[0]!);
});

test("createLlmClient Anthropic：stop_sequence 为正常完成终态", async (t) => {
  const calls = mockFetch(t, [anthropicWire(
    "stop_sequence",
    ['{"value":1}'],
    { input: 8, output: 3, cacheRead: 0, cacheWrite: 0 },
  )]);
  const result = await createLlmClient(config()).complete(request);

  assert.equal(result.text, '{"value":1}');
  assert.equal(result.truncated, false);
  assert.equal(calls.length, 1);
});

for (const stopReason of ["refusal", null] as const) {
  test(`createLlmClient Anthropic：${stopReason ?? "缺失"} 终态不得当作成功`, async (t) => {
    const calls = mockFetch(t, [anthropicWire(
      stopReason,
      ['{"value":1}'],
      { input: 8, output: 3, cacheRead: 0, cacheWrite: 0 },
    )]);
    const client = createLlmClient(config());

    await assert.rejects(client.complete(request), /非正常|拒绝|缺失|refusal|missing/i);
    assert.equal(calls.length, 1);
  });
}
