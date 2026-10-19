import assert from "node:assert/strict";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { annotateScript } from "../src/core/annotator.ts";
import type { LlmClient, LlmResult } from "../src/core/llm-types.ts";
import type { ScriptDoc } from "../src/types.ts";

const doc: ScriptDoc = {
  id: "concurrent",
  url: "x",
  title: "并发标注测试",
  description: "",
  source: "upload",
  fetchedAt: "2026-07-15T00:00:00.000Z",
  parserVersion: 1,
  contentHash: "concurrent-hash",
  maybeTruncated: false,
  roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: 6 }],
  paragraphs: Array.from({ length: 6 }, (_, index) => ({
    id: `p${index}`,
    index,
    type: "dialogue" as const,
    role: "甲",
    text: `第 ${index} 句`,
  })),
};

const zeroUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

test("标注同时预取 3 组,但仍按正文顺序逐条产出", async () => {
  const config = {
    ...loadConfig({}),
    chunkSize: 2,
    annotationStarterChunkSize: 2,
    annotationFollowupChunkSize: 2,
    annotationPrefetchConcurrency: 3,
  };
  const releases: (() => void)[] = [];
  let active = 0;
  let maxActive = 0;
  const client: LlmClient = {
    complete(_request, onDelta): Promise<LlmResult> {
      const callIndex = releases.length;
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve) => {
        releases.push(() => {
          const first = callIndex * 2;
          // 故意让每组内的后一句先返回,验证输出闸门会恢复正文顺序。
          onDelta?.(JSON.stringify([
            { index: first + 1, performance: `演${first + 1}`, scene: `景${first + 1}`, subtext: `心${first + 1}` },
            { index: first, performance: `演${first}`, scene: `景${first}`, subtext: `心${first}` },
          ]));
          active -= 1;
          resolve({ text: null, truncated: false, usage: zeroUsage });
        });
      });
    },
  };

  const iterator = annotateScript(doc, config, { client });
  assert.equal((await iterator.next()).value.type, "progress");
  assert.equal((await iterator.next()).value.type, "progress");

  const firstItem = iterator.next();
  await waitForImmediate();
  assert.equal(releases.length, 3, "第一组尚未完成时应已同时启动三组");
  assert.equal(maxActive, 3);

  let firstSettled = false;
  void firstItem.then(() => {
    firstSettled = true;
  });
  releases[1]();
  releases[2]();
  await waitForImmediate();
  assert.equal(firstSettled, false, "后组先完成时不得越过第一组上屏");

  releases[0]();
  const events = [(await firstItem).value];
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    events.push(next.value);
    if (next.value.type === "done") break;
  }

  assert.deepEqual(
    events.filter((event) => event.type === "item").map((event) => event.id),
    ["p0", "p1", "p2", "p3", "p4", "p5"],
  );
  assert.equal(events.at(-1)?.type, "done");
});

test("标注预取:任一块失败立即取消兄弟且不再发缺行重试", async () => {
  const config = {
    ...loadConfig({}),
    chunkSize: 2,
    annotationStarterChunkSize: 2,
    annotationFollowupChunkSize: 2,
    annotationPrefetchConcurrency: 3,
  };
  const firstError = new Error("third prefetch failed first");
  const signals: AbortSignal[] = [];
  let calls = 0;
  const client: LlmClient = {
    complete(request): Promise<LlmResult> {
      const callIndex = calls++;
      const signal = request.signal!;
      signals.push(signal);
      if (callIndex === 2) {
        return Promise.reject(firstError);
      }
      return new Promise((_resolve, reject) => {
        const rejectAbort = () => reject(signal.reason);
        if (signal.aborted) rejectAbort();
        else signal.addEventListener("abort", rejectAbort, { once: true });
      });
    },
  };

  const iterator = annotateScript(doc, config, { client });
  assert.equal((await iterator.next()).value.type, "progress");
  assert.equal((await iterator.next()).value.type, "progress");

  await assert.rejects(
    iterator.next(),
    (error: unknown) => error === firstError,
    "生成器必须保留第一个权威错误对象",
  );
  assert.equal(calls, 3, "兄弟失败后不得发起 missing retry");
  assert.equal(signals.length, 3);
  assert.equal(signals.every((signal) => signal.aborted), true, "所有在跑兄弟请求都应收到取消");
  assert.equal(signals.every((signal) => signal.reason === firstError), true, "兄弟取消应传递首个错误");
});

test("标注失败时后组已生成的条目也必须交给路由保存", async () => {
  const config = { ...loadConfig({}), chunkSize: 2, annotationPrefetchConcurrency: 3 };
  const sentinel = new Error("permanent upstream failure");
  let failFirst!: () => void;
  let calls = 0;
  const client: LlmClient = {
    complete(_request, onDelta) {
      const call = calls++;
      if (call === 0) return new Promise((_resolve, reject) => { failFirst = () => reject(sentinel); });
      const first = call * 2;
      // 后一行先到，验证失败收尾同样按正文顺序保存。
      onDelta?.(JSON.stringify([first + 1, first].map((index) => ({
        index, performance: "演", scene: "景", subtext: "心",
      }))));
      return Promise.resolve({ text: null, truncated: false, usage: zeroUsage });
    },
  };
  const ids: string[] = [];
  const consuming = (async () => {
    for await (const event of annotateScript(doc, config, { client })) {
      if (event.type === "item") ids.push(event.id);
    }
  })();
  const rejection = assert.rejects(consuming, (error) => error === sentinel);
  await waitForImmediate();
  failFirst();
  await rejection;
  assert.equal(calls, 3);
  assert.deepEqual(ids, ["p2", "p3", "p4", "p5"]);
});

test("标注请求超时只补缺行，取消则停止，连续超时不无限重试", async () => {
  const smallDoc = { ...doc, paragraphs: doc.paragraphs.slice(0, 2) };
  for (const mode of ["recover", "cancel", "exhaust"] as const) {
    let calls = 0;
    const timeout = new DOMException("request deadline", "TimeoutError");
    const controller = new AbortController();
    const ids: string[] = [];
    const client: LlmClient = {
      async complete(request, onDelta) {
        calls += 1;
        const index = calls === 1 ? 0 : 1;
        onDelta?.(JSON.stringify([{ index, performance: "演", scene: "景", subtext: "心" }]));
        if (mode === "cancel") controller.abort(timeout);
        if (calls === 1 || mode !== "recover") throw timeout;
        assert.doesNotMatch(request.instruction, /#0\b/);
        assert.match(request.instruction, /#1\b/);
        return { text: null, truncated: false, usage: zeroUsage };
      },
    };
    const run = (async () => {
      for await (const event of annotateScript(smallDoc, loadConfig({}), { client, signal: controller.signal })) {
        if (event.type === "item") ids.push(event.id);
        if (event.type === "done") assert.equal(event.doc.complete, true);
      }
    })();
    if (mode === "recover") {
      await run;
      assert.deepEqual(ids, ["p0", "p1"]);
    } else await assert.rejects(run, (error) => error === timeout);
    assert.equal(calls, mode === "cancel" ? 1 : 2);
  }
});

test("标注全部条目已到但请求失败时，空补响应不能把失败改成成功", async () => {
  const smallDoc = { ...doc, paragraphs: doc.paragraphs.slice(0, 2) };
  const timeout = new DOMException("request deadline", "TimeoutError");
  let calls = 0;
  const ids: string[] = [];
  const client: LlmClient = {
    async complete(_request, onDelta) {
      if (++calls === 1) {
        onDelta?.(JSON.stringify([0, 1].map((index) => ({ index, performance: "演", scene: "景", subtext: "心" }))));
        throw timeout;
      }
      return { text: "[]", truncated: false, usage: zeroUsage };
    },
  };
  await assert.rejects(async () => {
    for await (const event of annotateScript(smallDoc, loadConfig({}), { client })) {
      if (event.type === "item") ids.push(event.id);
      assert.notEqual(event.type, "done");
    }
  }, (error) => error === timeout);
  assert.equal(calls, 2);
  assert.deepEqual(ids, ["p0", "p1"], "已解析条目仍交给路由存 partial，但不得重复产出");
});
