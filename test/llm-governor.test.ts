import assert from "node:assert/strict";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { loadConfig } from "../src/config.ts";
import { LlmConcurrencyGovernor } from "../src/core/llm-governor.ts";
import { createLlmClient } from "../src/core/llm.ts";
import type { LlmRequest } from "../src/core/llm-types.ts";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

test("LLM governor 限制 active 并严格按 FIFO 启动", async () => {
  const governor = new LlmConcurrencyGovernor(2);
  const starts: number[] = [];
  const releases = new Map<number, () => void>();
  let active = 0;
  let maxActive = 0;

  const calls = [1, 2, 3, 4].map((id) => governor.run(undefined, () => new Promise<number>((resolve) => {
    starts.push(id);
    active += 1;
    maxActive = Math.max(maxActive, active);
    releases.set(id, () => {
      active -= 1;
      resolve(id);
    });
  })));

  assert.deepEqual(starts, [1, 2]);
  assert.deepEqual(governor.snapshot(), { limit: 2, active: 2, queued: 2 });

  releases.get(2)!();
  await waitForImmediate();
  assert.deepEqual(starts, [1, 2, 3]);

  releases.get(1)!();
  await waitForImmediate();
  assert.deepEqual(starts, [1, 2, 3, 4], "后来请求不得越过队首");
  assert.equal(maxActive, 2);

  releases.get(3)!();
  releases.get(4)!();
  assert.deepEqual(await Promise.all(calls), [1, 2, 3, 4]);
  assert.deepEqual(governor.snapshot(), { limit: 2, active: 0, queued: 0 });
});

test("LLM governor 排队取消立即返回原 reason，且永不启动上游", async () => {
  const governor = new LlmConcurrencyGovernor(1);
  const firstGate = deferred<void>();
  const first = governor.run(undefined, () => firstGate.promise);
  const controller = new AbortController();
  const reason = new Error("调用方已断开");
  let secondStarted = false;
  const second = governor.run(controller.signal, async () => {
    secondStarted = true;
  });

  assert.deepEqual(governor.snapshot(), { limit: 1, active: 1, queued: 1 });
  controller.abort(reason);
  assert.equal(await second.catch((error) => error), reason);
  assert.equal(secondStarted, false);
  assert.deepEqual(governor.snapshot(), { limit: 1, active: 1, queued: 0 });

  firstGate.resolve();
  await first;
  await waitForImmediate();
  assert.equal(secondStarted, false);
  assert.deepEqual(governor.snapshot(), { limit: 1, active: 0, queued: 0 });
});

test("LLM governor 失败也会释放槽位", async () => {
  const governor = new LlmConcurrencyGovernor(1);
  const firstGate = deferred<void>();
  const failure = new Error("上游失败");
  const first = governor.run(undefined, () => firstGate.promise);
  let secondStarted = false;
  const second = governor.run(undefined, async () => {
    secondStarted = true;
    return "ok";
  });

  const firstOutcome = first.catch((error) => error);
  firstGate.reject(failure);
  assert.equal(await firstOutcome, failure);
  assert.equal(await second, "ok");
  assert.equal(secondStarted, true);
  assert.deepEqual(governor.snapshot(), { limit: 1, active: 0, queued: 0 });
});

test("LLM governor 失败后先让调用方取消排队兄弟，再启动下一项", async () => {
  const governor = new LlmConcurrencyGovernor(1);
  const shared = new AbortController();
  const firstGate = deferred<void>();
  const failure = new Error("首块失败");
  let siblingStarted = false;
  let laterStarted = false;
  let later!: Promise<string>;

  const first = governor.run(shared.signal, () => firstGate.promise).catch((error) => {
    // 模拟 annotator catch 在 abort 前同步触发其他逻辑；新 run 不得趁 settlement 窗口
    // 提前 drain 旧队首兄弟。
    later = governor.run(undefined, async () => {
      laterStarted = true;
      return "later-ok";
    });
    shared.abort(error);
    return error;
  });
  const sibling = governor.run(shared.signal, async () => {
    siblingStarted = true;
  }).catch((error) => error);

  firstGate.reject(failure);
  assert.equal(await first, failure);
  assert.equal(await sibling, failure);
  assert.equal(siblingStarted, false, "兄弟不得在失败 catch 取消前抢先启动");
  assert.equal(laterStarted, true, "已取消的兄弟不得卡住后续独立请求");
  assert.equal(await later, "later-ok");
  assert.deepEqual(governor.snapshot(), { limit: 1, active: 0, queued: 0 });
});

const request: LlmRequest = {
  system: "system",
  jsonNote: "json",
  schema: { type: "object" },
  context: "context",
  instruction: "instruction",
};

function chatResponse(): Response {
  const frame = JSON.stringify({
    choices: [{ delta: { content: '{"value":1}' }, finish_reason: "stop" }],
  });
  return new Response(`data: ${frame}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function geminiResponse(): Response {
  return Response.json({
    candidates: [{ content: { parts: [{ text: '{"value":2}' }] }, finishReason: "STOP" }],
    usageMetadata: {},
  });
}

test("createLlmClient 跨客户端共享上限，缺省 limit 不会重置全局值", async (t: TestContext) => {
  const firstFetch = deferred<Response>();
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    urls.push(String(input));
    if (urls.length === 1) return firstFetch.promise;
    return geminiResponse();
  });

  const chat = createLlmClient({
    ...loadConfig({
      ANNOTATE_PROVIDER: "openai",
      OPENAI_COMPAT_FORMAT: "chat",
      OPENAI_COMPAT_BASE_URL: "https://chat.example.test/v1",
      OPENAI_COMPAT_API_KEY: "test-key",
    }),
    llmMaxConcurrency: 1,
  });
  const gemini = createLlmClient({
    ...loadConfig({
      ANNOTATE_PROVIDER: "openai",
      OPENAI_COMPAT_FORMAT: "gemini",
      OPENAI_COMPAT_BASE_URL: "https://gemini.example.test/v1beta",
      OPENAI_COMPAT_API_KEY: "test-key",
    }),
    llmMaxConcurrency: undefined,
  });

  const chatCall = chat.complete(request);
  const geminiCall = gemini.complete(request);
  assert.equal(urls.length, 1, "Chat 占用槽位时 Gemini 不得发起 fetch");
  assert.match(urls[0], /\/chat\/completions$/);

  firstFetch.resolve(chatResponse());
  assert.equal((await chatCall).text, '{"value":1}');
  await waitForImmediate();
  assert.equal(urls.length, 2);
  assert.match(urls[1], /\/models\/.+:streamGenerateContent\?alt=sse$/);
  assert.equal((await geminiCall).text, '{"value":2}');
});

test("LLM_MAX_CONCURRENCY 默认为 6 且支持环境配置", () => {
  assert.equal(loadConfig({}).llmMaxConcurrency, 6);
  assert.equal(loadConfig({ LLM_MAX_CONCURRENCY: "3" }).llmMaxConcurrency, 3);
  assert.equal(loadConfig({ LLM_MAX_CONCURRENCY: "0" }).llmMaxConcurrency, 1);
});
