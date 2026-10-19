import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { loadConfig, type AppConfig, type OpenAICompatFormat } from "../src/config.ts";
import { createLlmClient } from "../src/core/llm.ts";
import type { LlmRequest } from "../src/core/llm-types.ts";

const SAFE_ERROR_PREFIX = "SAFE_DIAGNOSTIC_PREFIX";
const TAIL_SECRET = "TAIL_SECRET_MUST_NOT_APPEAR";
const ERROR_CHUNK_BYTES = 512;
const ERROR_CHUNKS = 64;

const request: LlmRequest = {
  system: "transport-system",
  jsonNote: "return-json",
  schema: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  },
  context: "short-context",
  instruction: "short-instruction",
};

interface Scenario {
  name: string;
  format: OpenAICompatFormat;
  baseUrl: string;
  model: string;
  success: () => Response;
}

function config(scenario: Scenario): AppConfig {
  return loadConfig({
    ANNOTATE_PROVIDER: "openai",
    OPENAI_COMPAT_FORMAT: scenario.format,
    OPENAI_COMPAT_BASE_URL: scenario.baseUrl,
    OPENAI_COMPAT_API_KEY: "transport-test-key",
    ANNOTATE_MODEL: scenario.model,
  });
}

function sseResponse(wire: string): Response {
  return new Response(wire, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

const scenarios: Scenario[] = [
  {
    name: "OpenAI Chat",
    format: "chat",
    baseUrl: "https://chat.transport.invalid/v1",
    model: "chat-transport-model",
    success: () => sseResponse(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "{\"ok\":true}" }, finish_reason: "stop" }] })}\n\n`,
    ),
  },
  {
    name: "OpenAI Responses",
    format: "responses",
    baseUrl: "https://responses.transport.invalid/v1",
    model: "responses-transport-model",
    success: () => sseResponse([
      `event: response.output_text.delta\ndata: ${JSON.stringify({
        type: "response.output_text.delta",
        delta: "{\"ok\":true}",
      })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: { status: "completed" },
      })}\n\n`,
    ].join("")),
  },
  {
    name: "Gemini",
    format: "gemini",
    baseUrl: "https://gemini.transport.invalid/v1beta",
    model: "gemini-transport-model",
    success: () => sseResponse(
      `data: ${JSON.stringify({
        candidates: [{ content: { parts: [{ text: "{\"ok\":true}" }] }, finishReason: "STOP" }],
      })}\n\n`,
    ),
  },
];

function installImmediateBackoff(t: TestContext): number[] {
  const delays: number[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  const replacement = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay === 2_000 || delay === 8_000) {
      delays.push(delay);
      queueMicrotask(() => Reflect.apply(callback, undefined, args));
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return Reflect.apply(originalSetTimeout, globalThis, [callback, delay, ...args]) as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  t.mock.method(globalThis, "setTimeout", replacement);
  return delays;
}

function mockSequence(
  t: TestContext,
  responses: Array<() => Response>,
  observe?: (init: RequestInit | undefined, call: number) => void,
): { calls: () => number } {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    observe?.(init, calls);
    const next = responses.shift();
    return next?.() ?? new Response("unexpected extra request", { status: 400 });
  });
  return { calls: () => calls };
}

async function captureError(operation: Promise<unknown>): Promise<Error> {
  let caught: unknown;
  try {
    await operation;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, "operation unexpectedly succeeded");
  return caught;
}

function settleWithin<T>(operation: Promise<T>, milliseconds = 100): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`operation did not settle within ${milliseconds}ms`)),
      milliseconds,
    );
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

for (const scenario of scenarios) {
  test(`LLM transport ${scenario.name}: request startup rejects redirects`, async (t) => {
    const redirects: Array<RequestInit["redirect"]> = [];
    mockSequence(t, [scenario.success], (init) => redirects.push(init?.redirect));

    const result = await createLlmClient(config(scenario)).complete(request);

    assert.equal(result.truncated, false);
    assert.deepEqual(redirects, ["error"]);
  });
}

test("LLM transport retry: 429 then 503 retries twice and a third successful response wins", async (t) => {
  const scenario = scenarios[0]!;
  const delays = installImmediateBackoff(t);
  const fetchMock = mockSequence(t, [
    () => new Response("rate limited", { status: 429 }),
    () => new Response("temporarily unavailable", { status: 503 }),
    scenario.success,
  ]);

  const result = await createLlmClient(config(scenario)).complete(request);

  assert.equal(result.text, '{"ok":true}');
  assert.equal(fetchMock.calls(), 3);
  assert.deepEqual(delays, [2_000, 8_000]);
});

test("LLM transport retry: a third 503 is final after exactly two backoffs", async (t) => {
  const scenario = scenarios[1]!;
  const delays = installImmediateBackoff(t);
  const fetchMock = mockSequence(t, [
    () => new Response("unavailable-1", { status: 503 }),
    () => new Response("unavailable-2", { status: 503 }),
    () => new Response("unavailable-final", { status: 503 }),
  ]);

  const error = await captureError(createLlmClient(config(scenario)).complete(request));

  assert.match(error.message, /LLM HTTP 503/);
  assert.equal(fetchMock.calls(), 3);
  assert.deepEqual(delays, [2_000, 8_000]);
});

interface TrackedErrorResponse {
  response: Response;
  bytesEnqueued: () => number;
  cancels: () => number;
}

function trackedLargeErrorResponse(withContentLength: boolean): TrackedErrorResponse {
  const encoder = new TextEncoder();
  let chunkIndex = 0;
  let bytesEnqueued = 0;
  let cancels = 0;
  const body = new ReadableStream({
    type: "bytes",
    pull(controller) {
      if (chunkIndex >= ERROR_CHUNKS) {
        controller.close();
        return;
      }
      let text = "x".repeat(ERROR_CHUNK_BYTES);
      if (chunkIndex === 0) text = `${SAFE_ERROR_PREFIX} `.padEnd(ERROR_CHUNK_BYTES, "x");
      if (chunkIndex === ERROR_CHUNKS - 1) {
        text = `${"x".repeat(ERROR_CHUNK_BYTES - TAIL_SECRET.length)}${TAIL_SECRET}`;
      }
      chunkIndex += 1;
      const bytes = encoder.encode(text);
      bytesEnqueued += bytes.byteLength;
      controller.enqueue(bytes);
    },
    cancel() {
      cancels += 1;
    },
  });
  const headers = withContentLength
    ? { "content-length": String(ERROR_CHUNK_BYTES * ERROR_CHUNKS) }
    : undefined;
  return {
    response: new Response(body, { status: 400, headers }),
    bytesEnqueued: () => bytesEnqueued,
    cancels: () => cancels,
  };
}

for (const withContentLength of [true, false]) {
  test(`LLM transport error body: oversized 400 ${withContentLength ? "with" : "without"} Content-Length is bounded and cancelled`, async (t) => {
    const scenario = scenarios[0]!;
    const tracked = trackedLargeErrorResponse(withContentLength);
    mockSequence(t, [() => tracked.response]);

    const error = await captureError(createLlmClient(config(scenario)).complete(request));

    assert.match(error.message, /LLM HTTP 400/);
    assert.equal(error.message.includes(TAIL_SECRET), false);
    if (withContentLength) {
      assert.match(error.message, /上游错误正文过大/);
      assert.equal(tracked.bytesEnqueued(), 0, "declared oversized error body was read");
    } else {
      assert.match(error.message, new RegExp(SAFE_ERROR_PREFIX));
      assert.ok(tracked.bytesEnqueued() > 0, "error diagnostic prefix was not read");
      assert.ok(
        tracked.bytesEnqueued() <= 5 * 1024,
        `error response read ${tracked.bytesEnqueued()} bytes instead of a bounded prefix`,
      );
    }
    assert.equal(tracked.cancels(), 1, "bounded error response reader was not cancelled");
  });
}

test("LLM transport HTML guard: a 200 text/html body is cancelled before the Base URL error", async (t) => {
  const scenario = scenarios[2]!;
  let pulls = 0;
  let cancels = 0;
  const body = new ReadableStream({
    type: "bytes",
    pull(controller) {
      pulls += 1;
      controller.enqueue(new TextEncoder().encode("<html>not an API response</html>"));
      controller.close();
    },
    cancel() {
      cancels += 1;
    },
  });
  const fetchMock = mockSequence(t, [
    () => new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
  ]);

  const error = await captureError(createLlmClient(config(scenario)).complete(request));

  assert.match(error.message, /Base URL/);
  assert.equal(fetchMock.calls(), 1);
  assert.equal(pulls, 0, "HTML response body was read before rejection");
  assert.equal(cancels, 1, "HTML response body was not cancelled");
});

interface GatedBackoff {
  scheduled: Promise<number>;
  release: () => void;
  waitReal: (milliseconds: number) => Promise<void>;
}

function installGatedBackoff(t: TestContext): GatedBackoff {
  const originalSetTimeout = globalThis.setTimeout;
  let resolveScheduled!: (delay: number) => void;
  const scheduled = new Promise<number>((resolve) => {
    resolveScheduled = resolve;
  });
  let release: (() => void) | undefined;
  const replacement = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay === 2_000 || delay === 8_000) {
      release = () => Reflect.apply(callback, undefined, args);
      resolveScheduled(delay);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return Reflect.apply(originalSetTimeout, globalThis, [callback, delay, ...args]) as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  t.mock.method(globalThis, "setTimeout", replacement);
  return {
    scheduled,
    release: () => release?.(),
    waitReal: (milliseconds) => new Promise<void>((resolve) => {
      Reflect.apply(originalSetTimeout, globalThis, [resolve, milliseconds]);
    }),
  };
}

test("LLM transport abort: aborting during backoff rejects within 100ms and sends no next request", async (t) => {
  const scenario = scenarios[0]!;
  const backoff = installGatedBackoff(t);
  const fetchMock = mockSequence(t, [() => new Response("rate limited", { status: 429 })]);
  const controller = new AbortController();
  const operation = createLlmClient(config(scenario)).complete({ ...request, signal: controller.signal });
  await backoff.scheduled;

  controller.abort(new DOMException("test abort", "AbortError"));
  const observed = await Promise.race([
    operation.then(
      () => "fulfilled" as const,
      () => "rejected" as const,
    ),
    backoff.waitReal(90).then(() => "pending" as const),
  ]);
  if (observed === "pending") backoff.release();
  await captureError(operation);

  assert.equal(observed, "rejected", "backoff ignored abort for at least 90ms");
  assert.equal(fetchMock.calls(), 1);
});

test("LLM transport deadline: one complete call creates one total 280s deadline across retries", async (t) => {
  const scenario = scenarios[1]!;
  installImmediateBackoff(t);
  let timeoutCalls = 0;
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    timeoutCalls += 1;
    assert.equal(milliseconds, 280_000);
    return new AbortController().signal;
  });
  const fetchMock = mockSequence(t, [
    () => new Response("rate limited", { status: 429 }),
    () => new Response("temporarily unavailable", { status: 503 }),
    scenario.success,
  ]);

  const result = await createLlmClient(config(scenario)).complete(request);

  assert.equal(result.truncated, false);
  assert.equal(fetchMock.calls(), 3);
  assert.equal(timeoutCalls, 1);
});

test("LLM transport errors: echoed configured credentials are redacted without hiding format compatibility", async (t) => {
  const scenario = scenarios[0]!;
  const fakeKey = "transport-test-key";
  const echoed = `response_format is not supported; echoed Bearer ${fakeKey}; raw ${fakeKey}`;
  const fetchMock = mockSequence(t, [
    () => new Response(echoed, { status: 400 }),
    () => new Response(echoed, { status: 400 }),
  ]);

  const error = await captureError(createLlmClient(config(scenario)).complete(request));

  assert.match(error.message, /response_format/);
  assert.match(error.message, /\[REDACTED\]/);
  assert.equal(error.message.includes(`Bearer ${fakeKey}`), false);
  assert.equal(error.message.includes(fakeKey), false);
  assert.equal(fetchMock.calls(), 2, "redaction hid the compatibility signal and prevented format fallback");
});

test("LLM transport retry: a non-ending 503 body is cancelled before backoff instead of awaiting EOF", async (t) => {
  const scenario = scenarios[0]!;
  const delays = installImmediateBackoff(t);
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  let cancels = 0;
  const firstBody = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      controller.enqueue(new TextEncoder().encode("temporarily unavailable"));
      // 故意不 close：有重试余额时不得等待错误体 EOF。
    },
    cancel() {
      cancels += 1;
    },
  });
  const fetchMock = mockSequence(t, [
    () => new Response(firstBody, { status: 503 }),
    scenario.success,
  ]);

  const operation = createLlmClient(config(scenario)).complete(request);
  const quickOutcome = await Promise.race([
    operation.then(
      () => "success" as const,
      () => "error" as const,
    ),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 90)),
  ]);
  if (quickOutcome === "pending" && cancels === 0) {
    // 只为清理当前缺口：放行旧实现后再精确报告门禁失败，不留 280s 悬挂任务。
    streamController.close();
  }
  const result = await settleWithin(operation);

  assert.deepEqual(
    {
      quickOutcome,
      cancels,
      fetchCalls: fetchMock.calls(),
      delays,
      text: result.text,
    },
    {
      quickOutcome: "success",
      cancels: 1,
      fetchCalls: 2,
      delays: [2_000],
      text: '{"ok":true}',
    },
  );
});

const malformedStreamCases = [
  {
    scenario: scenarios[0]!,
    wire: "data: {broken-chat-json\n\n",
  },
  {
    scenario: scenarios[1]!,
    wire: "event: response.output_text.delta\ndata: {broken-responses-json\n\n",
  },
  {
    scenario: scenarios[2]!,
    wire: "data: {broken-gemini-json\n\n",
  },
];

for (const { scenario, wire } of malformedStreamCases) {
  test(`LLM transport ${scenario.name}: malformed SSE cancels once and releases the reader lock`, async (t) => {
    let cancels = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(wire));
        // 故意不 close：拒绝必须由损坏帧触发，不得依赖 EOF 或 280s deadline。
      },
      cancel() {
        cancels += 1;
      },
    });
    const response = new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
    mockSequence(t, [() => response]);

    const error = await captureError(
      settleWithin(createLlmClient(config(scenario)).complete(request)),
    );

    assert.match(error.message, /损坏/);
    assert.deepEqual(
      { cancels, locked: body.locked },
      { cancels: 1, locked: false },
      "malformed SSE must cancel exactly once and release its response reader lock",
    );
  });
}

interface SharedStreamScenario {
  scenario: Scenario;
  deltaEvent: (delta: string) => string;
  terminalEvent: (trailingNewline: boolean) => string;
}

const sharedStreamScenarios: SharedStreamScenario[] = [
  {
    scenario: scenarios[0]!,
    deltaEvent: (delta) =>
      `data: ${JSON.stringify({ choices: [{ delta: { content: delta }, finish_reason: null }] })}\n\n`,
    terminalEvent: (trailingNewline) =>
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}${trailingNewline ? "\n\n" : ""}`,
  },
  {
    scenario: scenarios[1]!,
    deltaEvent: (delta) => [
      "event: response.output_text.delta\n",
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta })}\n\n`,
    ].join(""),
    terminalEvent: (trailingNewline) => [
      "event: response.completed\n",
      `data: ${JSON.stringify({
        type: "response.completed",
        response: { status: "completed" },
      })}`,
      trailingNewline ? "\n\n" : "",
    ].join(""),
  },
  {
    scenario: scenarios[2]!,
    deltaEvent: (delta) =>
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: delta }] } }] })}\n\n`,
    terminalEvent: (trailingNewline) =>
      `data: ${JSON.stringify({ candidates: [{ finishReason: "STOP" }] })}${trailingNewline ? "\n\n" : ""}`,
  },
];

interface TrackedSseStream {
  response: Response;
  body: ReadableStream<Uint8Array>;
  cancels: () => number;
}

function trackedSseStream(chunks: Uint8Array[], close: boolean): TrackedSseStream {
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (close) controller.close();
    },
    cancel() {
      cancels += 1;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    }),
    body,
    cancels: () => cancels,
  };
}

function utf8AndSseBoundaryChunks(wire: string): Uint8Array[] {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(wire);
  const byteOffset = (characterOffset: number) => encoder.encode(wire.slice(0, characterOffset)).byteLength;
  const insideMarker = (marker: string, bytesIntoMarker: number) => {
    const offset = wire.indexOf(marker);
    assert.notEqual(offset, -1, `missing UTF-8 split marker ${marker}`);
    return byteOffset(offset) + bytesIntoMarker;
  };
  const firstLineEnd = wire.indexOf("\n");
  const firstEventEnd = wire.indexOf("\n\n");
  assert.notEqual(firstLineEnd, -1, "test wire has no SSE line boundary");
  assert.notEqual(firstEventEnd, -1, "test wire has no SSE event boundary");
  const cuts = [
    insideMarker("中", 1),
    insideMarker("🙂", 2),
    byteOffset(firstLineEnd),
    byteOffset(firstEventEnd + 1),
  ]
    .filter((cut, index, all) => cut > 0 && cut < bytes.byteLength && all.indexOf(cut) === index)
    .sort((a, b) => a - b);
  const chunks: Uint8Array[] = [];
  let start = 0;
  for (const cut of cuts) {
    chunks.push(bytes.slice(start, cut));
    start = cut;
  }
  chunks.push(bytes.slice(start));
  return chunks;
}

for (const { scenario, deltaEvent, terminalEvent } of sharedStreamScenarios) {
  test(`LLM shared stream ${scenario.name}: onDelta error identity wins and cleans up the upstream reader`, async (t) => {
    const sentinel = new Error(`ON_DELTA_SENTINEL_${scenario.format}`);
    const encoder = new TextEncoder();
    const tracked = trackedSseStream([encoder.encode(deltaEvent('{"ok":'))], false);
    mockSequence(t, [() => tracked.response]);

    const error = await captureError(createLlmClient(config(scenario)).complete(request, () => {
      throw sentinel;
    }));

    assert.equal(error, sentinel, "complete replaced the onDelta authority error");
    assert.deepEqual(
      { cancels: tracked.cancels(), locked: tracked.body.locked },
      { cancels: 1, locked: false },
      "onDelta failure must cancel exactly once and release the response reader lock",
    );
  });

  test(`LLM shared stream ${scenario.name}: UTF-8 and SSE boundary splits preserve text and deltas`, async (t) => {
    const expectedDeltas = ["中文", "🙂边界"];
    const wire = [
      deltaEvent(expectedDeltas[0]!),
      deltaEvent(expectedDeltas[1]!),
      terminalEvent(true),
    ].join("");
    const tracked = trackedSseStream(utf8AndSseBoundaryChunks(wire), true);
    mockSequence(t, [() => tracked.response]);
    const deltas: string[] = [];

    const result = await createLlmClient(config(scenario)).complete(
      request,
      (delta) => deltas.push(delta),
    );

    assert.deepEqual(deltas, expectedDeltas);
    assert.equal(result.text, expectedDeltas.join(""));
  });

  test(`LLM shared stream ${scenario.name}: terminal frame without trailing newline completes at natural EOF`, async (t) => {
    const expected = '{"ok":true}';
    const wire = `${deltaEvent(expected)}${terminalEvent(false)}`;
    assert.equal(wire.endsWith("\n"), false, "fixture unexpectedly has a trailing newline");
    const tracked = trackedSseStream([new TextEncoder().encode(wire)], true);
    mockSequence(t, [() => tracked.response]);
    const deltas: string[] = [];

    const result = await createLlmClient(config(scenario)).complete(
      request,
      (delta) => deltas.push(delta),
    );

    assert.deepEqual(deltas, [expected]);
    assert.equal(result.text, expected);
    assert.deepEqual(
      { cancels: tracked.cancels(), locked: tracked.body.locked },
      { cancels: 0, locked: false },
      "natural EOF must release the response reader without cancelling it",
    );
  });
}

test("LLM shared stream OpenAI Chat: CRLF multiline data fields form one SSE event", async (t) => {
  const scenario = scenarios[0]!;
  const expected = '{"ok":true}';
  const firstDataLine = `{"choices":[{"delta":{"content":${JSON.stringify(expected)}},`;
  const secondDataLine = '"finish_reason":"stop"}]}';
  const wire = `data: ${firstDataLine}\r\ndata: ${secondDataLine}\r\n\r\n`;
  const tracked = trackedSseStream([new TextEncoder().encode(wire)], true);
  mockSequence(t, [() => tracked.response]);
  const deltas: string[] = [];

  const result = await createLlmClient(config(scenario)).complete(
    request,
    (delta) => deltas.push(delta),
  );

  assert.deepEqual(deltas, [expected]);
  assert.equal(result.text, expected);
  assert.equal(result.truncated, false);
  assert.deepEqual(
    { cancels: tracked.cancels(), locked: tracked.body.locked },
    { cancels: 0, locked: false },
  );
});

for (const { scenario } of sharedStreamScenarios) {
  test(`LLM shared stream ${scenario.name}: abort interrupts a pending body read with the original reason`, async (t) => {
    const sentinel = new Error(`PENDING_READ_ABORT_SENTINEL_${scenario.format}`);
    const controller = new AbortController();
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    let resolveReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      resolveReadStarted = resolve;
    });
    let cancels = 0;
    const body = new ReadableStream<Uint8Array>({
      start(activeController) {
        streamController = activeController;
      },
      pull() {
        resolveReadStarted();
        return new Promise<void>(() => {});
      },
      cancel() {
        cancels += 1;
      },
    }, { highWaterMark: 0 });
    const response = new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    });
    mockSequence(t, [() => response]);

    const operation = createLlmClient(config(scenario)).complete({
      ...request,
      signal: controller.signal,
    });
    const settled = operation.then(
      (value) => ({ kind: "fulfilled" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    await settleWithin(readStarted);
    controller.abort(sentinel);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const quick = await Promise.race([
      settled,
      new Promise<{ kind: "pending" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "pending" }), 90);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (quick.kind === "pending") streamController.close();
    const final = await settled;

    assert.equal(quick.kind, "rejected", "abort left reader.read pending for at least 90ms");
    if (quick.kind === "rejected") {
      assert.equal(quick.error, sentinel, "complete replaced the external abort reason");
    }
    assert.equal(final.kind, "rejected");
    if (final.kind === "rejected") assert.equal(final.error, sentinel);
    assert.deepEqual(
      { cancels, locked: body.locked },
      { cancels: 1, locked: false },
      "abort must cancel the pending upstream read exactly once and release its lock",
    );
  });
}

test("LLM transport HTML guard: a never-settling body cancel cannot delay the Base URL error", async (t) => {
  const scenario = scenarios[2]!;
  let releaseCancel!: () => void;
  const cancelGate = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancels += 1;
      return cancelGate;
    },
  });
  mockSequence(t, [
    () => new Response(body, { status: 200, headers: { "content-type": "text/html" } }),
  ]);

  const operation = createLlmClient(config(scenario)).complete(request);
  const settled = operation.then(
    (value) => ({ kind: "fulfilled" as const, value }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const quick = await Promise.race([
    settled,
    new Promise<{ kind: "pending" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "pending" }), 90);
    }),
  ]);
  if (timer) clearTimeout(timer);
  const cancelsBeforeCleanup = cancels;
  releaseCancel();
  const final = await settled;

  assert.equal(final.kind, "rejected");
  if (final.kind === "rejected") {
    assert.ok(final.error instanceof Error);
    assert.match(final.error.message, /Base URL/);
  }
  assert.deepEqual(
    { quick: quick.kind, cancels: cancelsBeforeCleanup },
    { quick: "rejected", cancels: 1 },
    "authority error awaited a never-settling HTML body cancel",
  );
});

test("LLM transport Chat: a never-settling reader cancel cannot delay malformed-SSE rejection or lock release", async (t) => {
  const scenario = scenarios[0]!;
  let releaseCancel!: () => void;
  const cancelGate = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {broken-chat-json\n\n"));
      // 故意不 close，cancel gate 也在快速拒绝取证前永不 settle。
    },
    cancel() {
      cancels += 1;
      return cancelGate;
    },
  });
  mockSequence(t, [
    () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
  ]);

  const operation = createLlmClient(config(scenario)).complete(request);
  const settled = operation.then(
    (value) => ({ kind: "fulfilled" as const, value }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const quick = await Promise.race([
    settled,
    new Promise<{ kind: "pending" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "pending" }), 90);
    }),
  ]);
  if (timer) clearTimeout(timer);
  const beforeCleanup = { cancels, locked: body.locked };
  releaseCancel();
  const final = await settled;

  assert.equal(final.kind, "rejected");
  if (final.kind === "rejected") {
    assert.ok(final.error instanceof Error);
    assert.match(final.error.message, /损坏/);
  }
  assert.deepEqual(
    { quick: quick.kind, ...beforeCleanup },
    { quick: "rejected", cancels: 1, locked: false },
    "malformed-SSE rejection awaited cancel cleanup or retained the reader lock",
  );
});
