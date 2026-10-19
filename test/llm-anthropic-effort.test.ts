import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../src/config.ts";
import { createAnthropicClient } from "../src/core/llm-anthropic.ts";
import type { LlmRequest } from "../src/core/llm-types.ts";

const schema = {
  type: "object",
  properties: { value: { type: "number" } },
  required: ["value"],
  additionalProperties: false,
};
const request: LlmRequest = {
  system: "Return the requested JSON.",
  jsonNote: "JSON only",
  schema,
  context: "Context",
  instruction: "Return value 1.",
  maxOutputTokens: 1234,
  temperature: 0.25,
};

function config(model: string, effort: string) {
  return loadConfig({
    ANNOTATE_PROVIDER: "anthropic",
    ANTHROPIC_BASE_URL: "https://anthropic-effort.example.test",
    ANTHROPIC_API_KEY: "effort-test-key",
    ANNOTATE_MODEL: model,
    OPENAI_REASONING_EFFORT: effort,
  });
}

function event(type: string, data: Record<string, unknown>): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

function sseResponse(wire: string): Response {
  const bytes = new TextEncoder().encode(wire);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      // Split inside the first SSE event, so the real SDK must assemble it.
      controller.enqueue(bytes.slice(0, 17));
      controller.enqueue(bytes.slice(17));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

function completion(model: string): Response {
  return sseResponse([
    event("message_start", {
      message: {
        id: "msg_effort",
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
      },
    }),
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: '{"value":' } }),
    event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "1}" } }),
    event("content_block_stop", { index: 0 }),
    event("message_delta", {
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 8 },
    }),
    event("message_stop", {}),
  ].join(""));
}

function captureRequests(t: TestContext, response: () => Response) {
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const actual = new Request(input, init);
    assert.equal(actual.url, "https://anthropic-effort.example.test/v1/messages");
    assert.equal(actual.method, "POST");
    bodies.push(JSON.parse(await actual.text()) as Record<string, unknown>);
    if (bodies.length > 1) return new Response("unexpected retry", { status: 400 });
    return response();
  });
  return bodies;
}

for (const [model, effort] of [["claude-haiku-5-5", "max"], ["claude-opus-4-8", "xhigh"]]) {
  test(`Anthropic ${model}：${effort} 经 SDK 发出，保留 adaptive、schema 和流式结果`, async (t) => {
    const bodies = captureRequests(t, () => completion(model!));
    const deltas: string[] = [];
    const result = await createAnthropicClient(config(model!, effort!))
      .complete(request, (delta) => deltas.push(delta));

    assert.equal(bodies.length, 1);
    const body = bodies[0]!;
    assert.deepEqual(body.output_config, {
      effort,
      format: { type: "json_schema", schema },
    });
    assert.deepEqual(body.thinking, { type: "adaptive" });
    assert.equal(body.max_tokens, request.maxOutputTokens);
    assert.equal(body.stream, true);
    assert.equal("temperature" in body, false);
    assert.equal("budget_tokens" in body, false);
    assert.equal("budget_tokens" in (body.thinking as Record<string, unknown>), false);
    assert.deepEqual(deltas, ['{"value":', "1}"]);
    assert.equal(result.text, '{"value":1}');
    assert.equal(result.truncated, false);
    assert.deepEqual(result.usage, {
      inputTokens: 12, outputTokens: 8, cacheReadTokens: 3, cacheWriteTokens: 2,
    });
  });
}

test("Anthropic：拒绝 max 时保留接口错误，不降档重试", async (t) => {
  const message = "output_config.effort: max is not supported for this model";
  const bodies = captureRequests(t, () => new Response(JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message },
  }), { status: 400, headers: { "content-type": "application/json" } }));

  await assert.rejects(
    createAnthropicClient(config("claude-haiku-5-5", "max")).complete(request),
    /output_config\.effort: max is not supported/,
  );
  assert.equal(bodies.length, 1);
  assert.equal((bodies[0]!.output_config as Record<string, unknown>).effort, "max");
});

test("Anthropic：max 请求的 SSE 错误继续向调用方抛出", async (t) => {
  const bodies = captureRequests(t, () => sseResponse(event("error", {
    error: { type: "invalid_request_error", message: "effort max rejected by upstream" },
  })));

  await assert.rejects(
    createAnthropicClient(config("claude-haiku-5-5", "max")).complete(request),
    /effort max rejected by upstream/,
  );
  assert.equal(bodies.length, 1);
});
