import assert from "node:assert/strict";
import { test, vi, type TestContext } from "vite-plus/test";
import { loadConfig } from "../src/config.ts";
import { parseJsonValue } from "../src/core/json-repair.ts";
import { createLlmClient } from "../src/core/llm.ts";
import { createAnthropicClient } from "../src/core/llm-anthropic.ts";
import { createGeminiCompatClient, resetGeminiExplicitCacheSupport } from "../src/core/llm-gemini.ts";
import { createOpenAIResponsesClient } from "../src/core/llm-openai-responses.ts";
import { governLlmClient, llmGovernorSnapshot, LlmConcurrencyGovernor } from "../src/core/llm-governor.ts";
import { credentialScope, resetReasoningEffortRejections, WarmAnchorCache } from "../src/core/llm-compat.ts";
import { resetFormatFallbackMemory } from "../src/core/llm-format-fallback.ts";
import { createSseParser, isRetryableLlmReadError, LlmResponseLimitError, readUtf8Stream } from "../src/core/llm-stream.ts";
import { retryDelayMs, startLlmStream } from "../src/core/llm-transport.ts";
import { tokenCount } from "../src/core/llm-usage.ts";
import { annotationLockHeld, withAnnotationKeyLock } from "../src/core/annotation-lock.ts";

const req = { instruction: "输出", context: "背景", schema: { type: "object" }, system: "系统", jsonNote: "" };
const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
const config = loadConfig({
  ANTHROPIC_API_KEY: "fixture-credential", ANTHROPIC_BASE_URL: "http://127.0.0.1:9999",
  OPENAI_COMPAT_API_KEY: "fixture-credential", OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:9999/v1",
  ANNOTATE_PROVIDER: "openai", ANNOTATE_MODEL: "test-model", OPENAI_COMPAT_FORMAT: "responses",
});
const sse = (...frames: unknown[]) => new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\r\r").join(""), {
  headers: { "content-type": "text/event-stream" },
});
function local(t: TestContext, mock: typeof fetch) {
  vi.stubGlobal("fetch", mock);
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetGeminiExplicitCacheSupport();
    resetReasoningEffortRejections();
    resetFormatFallbackMemory();
    governLlmClient(createAnthropicClient(config), 6);
  });
}

test("JSON 修复只处理引号外的已知键和尾逗号，原样保留台词和反斜线", () => {
  const text = '他说："好,]"，\\"{performanceTips:别碰,}，\\\\, ]';
  const quoted = JSON.stringify(text);
  assert.deepEqual(parseJsonValue('{performanceTips:[' + quoted + ',],curve:[{turn:' + quoted + ',}],category:"甲",}'),
    { performanceTips: [text], curve: [{ turn: text }], category: "甲" });
  assert.equal(parseJsonValue(quoted), text);
  assert.throws(() => parseJsonValue('{unknown:"原文"}'));
});

test("SSE 分字节 UTF-8、独立 CR 与拆分 CRLF 混用，data 只剥一个空格", async () => {
  const events: unknown[] = [];
  const parser = createSseParser(ev => events.push(ev));
  const bytes = new TextEncoder().encode("event: a\rdata:   中文🌧️\r\ndata:\t尾\n\rdata:下一帧\r\rdata:  EOF");
  await readUtf8Stream(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), parser.push);
  parser.finish();
  assert.deepEqual(events, [
    { event: "a", data: "  中文🌧️\n\t尾" }, { event: "", data: "下一帧" }, { event: "", data: " EOF" },
  ]);
});

test("SSE 单行、多行事件和总字节超限均主动取消 reader，错误不可重试", async () => {
  for (const [text, total] of [["data: 中文中文", 100], ["data: a\ndata: b\n", 100], ["data: a\n\n", 6]] as const) {
    const cancel = vi.fn();
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); }, cancel });
    const parser = createSseParser(() => {}, 12);
    await assert.rejects(readUtf8Stream(body, parser.push, undefined, total), error =>
      error instanceof LlmResponseLimitError && !isRetryableLlmReadError(error));
    assert.equal(cancel.mock.calls.length, 1);
    assert.equal(body.locked, false);
  }
});

test("成功响应体超限对所有供应商生效，含 JSON、分块和声明长度，不触发重试", async t => {
  let calls = 0;
  const cancel = vi.fn();
  local(t, async () => {
    calls++;
    return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(65)); }, cancel }), {
      headers: calls % 2 ? { "content-length": "65" } : {},
    });
  });
  for (const protocol of ["chat", "gemini", "responses", "anthropic", "anthropic"] as const) {
    const client = createLlmClient({ ...config, llmResponseByteLimit: 64,
      ...(protocol === "anthropic" ? { provider: protocol } : { openaiCompatFormat: protocol }) });
    await assert.rejects(client.complete(req), /过大/);
    assert.equal(cancel.mock.calls.length, calls);
  }
  assert.equal(calls, 5);
});

test("HTTP 400/401/403/404 即使错误正文断流也保留状态且只发一次，Retry-After 有上限", async t => {
  let status = 400;
  const fetcher = vi.fn(async () => new Response(new ReadableStream({
    start(c) { c.error(new Error("网关内部信息")); },
  }), { status }));
  local(t, fetcher);
  for (status of [400, 401, 403, 404]) {
    await assert.rejects(startLlmStream({ url: "http://127.0.0.1", body: "", headers: {}, htmlErrorMessage: "" },
      { retryDelaysMs: [0, 0] }), new RegExp("HTTP " + status + ".*读取失败"));
  }
  assert.equal(fetcher.mock.calls.length, 4);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.spyOn(Date, "now").mockReturnValue(0);
  assert.equal(retryDelayMs(2000, "1"), 1100);
  assert.equal(retryDelayMs(2000, new Date(1000).toUTCString()), 1100);
  assert.equal(retryDelayMs(2000, "900"), 30000);
  assert.equal(retryDelayMs(2000, "invalid"), 2200);
});

test("Responses 以 completed 完整正文覆盖残缺 delta 和 done，空顶层字段回退到多输出块", async t => {
  const seen: string[] = [];
  local(t, async () => sse(
    { type: "response.output_text.delta", delta: "缺" },
    { type: "response.output_text.done", text: "次优" },
    { type: "response.completed", response: { status: "completed", output_text: "", output: [
      { content: [{ type: "output_text", text: "完" }] }, { content: [{ type: "output_text", text: "整" }] },
    ], usage: { input_tokens: "12", output_tokens: "2", input_tokens_details: { cached_tokens: "8" } } } },
  ));
  const result = await createOpenAIResponsesClient(config).complete(req, text => seen.push(text));
  assert.equal(result.text, "完整");
  assert.deepEqual(seen, ["缺"]);
  assert.deepEqual(result.usage, { ...usage, inputTokens: 12, outputTokens: 2, cacheReadTokens: 8 });
});

test("Responses done 按块顺序拼接，兼容没有 done 的 delta 及非 SSE JSON", async t => {
  const end = { type: "response.completed", response: { status: "completed" } };
  const responses = [
    sse({ type: "response.output_text.delta", output_index: 1, delta: "漏" },
      { type: "response.output_text.done", output_index: 1, text: "乙" },
      { type: "response.output_text.done", output_index: 0, content_index: 1, text: "甲" },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "序" }, end),
    sse({ type: "response.output_text.delta", delta: "字" }, end),
    Response.json({ status: "completed", output_text: "整段" }),
  ];
  local(t, async () => responses.shift()!);
  for (const expected of ["序甲乙", "字", "整段"]) {
    assert.equal((await createOpenAIResponsesClient(config).complete(req)).text, expected);
  }
});

test("Anthropic 收到响应头后永久挂起，统一 deadline 取消正文并释放 Governor 与标注锁", async t => {
  const deadline = new AbortController();
  const reading = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const timeouts = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  local(t, async () => new Response(new ReadableStream({
    pull() { reading.resolve(); },
    cancel() { cancelled.resolve(); },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }));
  const client = governLlmClient(createAnthropicClient(config), 1);
  const run = withAnnotationKeyLock("deadline", () => client.complete(req));
  await reading.promise;
  assert.equal(llmGovernorSnapshot().active, 1);
  assert.equal(annotationLockHeld("deadline"), true);
  assert.deepEqual(timeouts.mock.calls, [[280_000]]);
  deadline.abort(new DOMException("deadline", "TimeoutError"));
  await assert.rejects(run, { name: "TimeoutError" });
  await cancelled.promise;
  assert.equal(llmGovernorSnapshot().active, 0);
  assert.equal(annotationLockHeld("deadline"), false);
});

test("Anthropic 429 退避可以当场取消，无 SDK 隐藏重试", async t => {
  const waiting = Promise.withResolvers<void>();
  const controller = new AbortController();
  let calls = 0;
  local(t, async () => {
    calls++;
    return Response.json({ error: { message: "busy" } }, { status: 429, headers: { "retry-after": "120" } });
  });
  const original = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => {
    if (ms === 30000) waiting.resolve();
    return original(fn, ms);
  }) as typeof setTimeout);
  const run = createAnthropicClient(config).complete({ ...req, signal: controller.signal });
  await waiting.promise;
  controller.abort();
  await assert.rejects(run, { name: "AbortError" });
  assert.equal(calls, 1);
});

test("同端点不同凭据的 effort、格式和 prompt_cache_key 降级互不影响", async t => {
  const sent: Array<[boolean, boolean, string]> = [];
  local(t, async (_, init) => {
    assert.equal(typeof init?.body, "string");
    const body = JSON.parse(init!.body as string);
    const fields: [boolean, boolean, string] = [!!body.prompt_cache_key, !!body.reasoning, body.text.format.type];
    sent.push(fields);
    const name = ["prompt_cache_key", "reasoning.effort", "json_schema"][sent.length - 1];
    if (name) return new Response(name + " unsupported", { status: 400 });
    return sse({ type: "response.completed", response: { status: "completed", output_text: "完成" } });
  });
  for (const key of ["first-private", "first-private", "second-private"]) {
    const client = createOpenAIResponsesClient({ ...config, openaiCompatApiKey: key });
    await client.complete({ ...req, cacheKey: "key" });
    assert.doesNotMatch(await credentialScope(key), /private/);
  }
  assert.deepEqual(sent.slice(-3), [[false, false, "json_object"], [false, false, "json_object"], [true, true, "json_schema"]]);
});

test("Gemini 显式缓存拒绝按凭据隔离，六小时后重新探测；字符串 token 安全相加", async t => {
  let now = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let attempts = 0;
  local(t, async url => {
    if ((url instanceof Request ? url.url : url.toString()).endsWith("/cachedContents")) {
      attempts++;
      return new Response("unsupported", { status: 404 });
    }
    return Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "结果" }] } }],
      usageMetadata: { promptTokenCount: "21", candidatesTokenCount: "12", thoughtsTokenCount: "3", cachedContentTokenCount: "-1" } });
  });
  for (const key of ["A", "A", "B"]) {
    await createGeminiCompatClient({ ...config, openaiCompatApiKey: key }).createContextCache!({ ...req, context: "甲".repeat(5000) });
  }
  assert.equal(attempts, 2);
  now += 6 * 3600000;
  const client = createGeminiCompatClient({ ...config, openaiCompatApiKey: "A" });
  await client.createContextCache!({ ...req, context: "甲".repeat(5000) });
  assert.equal(attempts, 3);
  assert.deepEqual((await client.complete(req)).usage, { ...usage, inputTokens: 21, outputTokens: 15 });
  assert.deepEqual(["1.5", -1, Infinity, "9007199254740993", true, " 42 "].map(tokenCount), [0, 0, 0, 0, 0, 42]);
});

test("Governor 显式缓存与生成共用一个槽，等待耗时独立，队列压缩后仍按顺序取消和执行", async t => {
  const gate = Promise.withResolvers<null>();
  let now = 10;
  local(t, async () => { throw new Error("不应访问网络"); });
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const client = governLlmClient({
    createContextCache: () => gate.promise,
    complete: async () => ({ usage, text: "", truncated: false, timing: { firstDeltaMs: null, totalMs: 1 } }),
  }, 1);
  const cache = client.createContextCache!(req);
  const waiting = client.complete(req);
  assert.deepEqual(llmGovernorSnapshot(), { limit: 1, active: 1, queued: 1 });
  now += 37;
  gate.resolve(null);
  await cache;
  assert.equal((await waiting).timing?.queueMs, 37);

  const governor = new LlmConcurrencyGovernor(1);
  const order: number[] = [];
  const controllers = Array.from({ length: 600 }, () => new AbortController());
  const tasks = controllers.map((c, i) => governor.run(c.signal, async () => { order.push(i); }));
  const settled = Promise.allSettled(tasks);
  for (let i = 1; i < 400; i++) controllers[i]!.abort();
  await Promise.resolve();
  controllers[590]!.abort();
  assert.equal((await settled).filter(r => r.status === "rejected").length, 400);
  assert.deepEqual(order, controllers.map((_, i) => i).filter(i => i === 0 || (i >= 400 && i !== 590)));
  assert.equal(governor.snapshot().queued, 0);
});

test("暖锚点限制单项与总字节，淘汰最早未使用项并按期过期", () => {
  let now = 0;
  const cache = new WarmAnchorCache({ maxBytes: 12, maxEntryBytes: 6, ttlMs: 5, now: () => now });
  cache.set("a", "甲乙");
  cache.set("b", "乙丙");
  assert.equal(cache.get("a"), "甲乙");
  cache.set("c", "丙丁");
  assert.equal(cache.get("b"), undefined);
  cache.set("d", "太长了");
  assert.equal(cache.get("d"), undefined);
  now = 5;
  assert.equal(cache.get("a"), undefined);
});

test("Anthropic effort 降级只建一个 deadline，成功终态的字符串用量规范化为数字", async t => {
  const deadlines = vi.spyOn(AbortSignal, "timeout");
  const efforts: Array<string | undefined> = [];
  local(t, async (_, init) => {
    assert.equal(typeof init?.body, "string");
    efforts.push(JSON.parse(init!.body as string).output_config.effort);
    if (efforts.length === 1) {
      return Response.json({ type: "error", error: { type: "invalid_request_error", message: "unsupported effort" } }, { status: 400 });
    }
    const events = [
      { type: "message_start", message: { type: "message", id: "msg", model: "fixture", role: "assistant", content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: "10", output_tokens: 0,
          cache_read_input_tokens: "8", cache_creation_input_tokens: "2" } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "{}" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: "5" } },
      { type: "message_stop" },
    ];
    return new Response(events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  const result = await createAnthropicClient(config).complete(req);
  assert.deepEqual(efforts, [config.openaiReasoningEffort, undefined]);
  assert.deepEqual(deadlines.mock.calls, [[280000]]);
  assert.equal(result.text, "{}");
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 8, cacheWriteTokens: 2 });
});

test("成功响应体即使没有长度头也应用默认 16 MiB 上限，取消持续发送的源", async t => {
  const cancel = vi.fn();
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  local(t, async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(chunk); sent++; }, cancel,
  }, { highWaterMark: 0 })));
  const response = await startLlmStream({ url: "http://127.0.0.1", body: "", headers: {}, htmlErrorMessage: "" });
  await assert.rejects(response.arrayBuffer(), LlmResponseLimitError);
  assert.equal(sent, 17);
  assert.equal(cancel.mock.calls.length, 1);
});
