import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { annotateScript, buildAnnotationContext, type AnnotateEvent } from "../src/core/annotator.ts";
import type { LlmClient, LlmRequest } from "../src/core/llm-types.ts";
import type { ScriptDoc } from "../src/types.ts";

const doc: ScriptDoc = {
  id: "output", url: "x", title: "输出校验", description: "", source: "upload",
  fetchedAt: "2026-10-17T00:00:00Z", parserVersion: 1, contentHash: "output", maybeTruncated: false,
  roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: 6 }],
  paragraphs: Array.from({ length: 6 }, (_, index) => ({
    id: `p${index}`, index, type: "dialogue", role: "甲", text: `第${index}句`,
  })),
};
const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
const row = (index: number | string) => ({ index, performance: "咬重'回来'", scene: "站在门边", subtext: "我想留住你" });

test("流式及最终响应统一清洗；无效内容和模糊行号只补缺一次，始终发送全文", async () => {
  for (const streaming of [true, false]) {
    const requests: LlmRequest[] = [];
    const client: LlmClient = {
      async complete(request, onDelta) {
        requests.push(request);
        const rows = requests.length === 1 ? [
          { ...row(0), performance: " \n " },
          { ...row(1), scene: "长".repeat(65) },
          row(2), row("3.2"), row("-4"), row("#5"),
        ] : [row(0), row(1), row(3), row(4)];
        const text = JSON.stringify({ annotations: rows });
        if (streaming) {
          for (let i = 0; i < text.length; i += 7) onDelta?.(text.slice(i, i + 7));
        }
        return { text, truncated: false, usage };
      },
    };
    const events: AnnotateEvent[] = [];
    for await (const event of annotateScript(doc, loadConfig({}), { client })) events.push(event);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].context, buildAnnotationContext(doc));
    assert.equal(requests[1].context, requests[0].context);
    assert.match(requests[1].instruction, /上次这些行未返回合格标注/);
    for (const index of [0, 1, 3, 4]) assert.match(requests[1].instruction, new RegExp(`#${index}\\b`));
    assert.doesNotMatch(requests[1].instruction, /#(?:2|5)\b/);
    const items = events.filter((event) => event.type === "item");
    assert.deepEqual(items.map((event) => event.id), ["p0", "p1", "p2", "p3", "p4", "p5"]);
    for (const event of items) assert.deepEqual(event.item, {
      performance: "咬重“回来”。", scene: "站在门边。", subtext: "我想留住你。",
    });
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.doc.complete, true);
      for (const event of items) assert.deepEqual(done.doc.items[event.id], event.item, "落盘与流式显示一致");
    }
  }
});

test("补请求后仍不合格的行保持缺失；续标只补这些行", async () => {
  const smallDoc = { ...doc, paragraphs: doc.paragraphs.slice(0, 2) };
  let calls = 0;
  let partial: Extract<AnnotateEvent, { type: "done" }> | undefined;
  const client: LlmClient = {
    async complete() {
      calls += 1;
      return { text: JSON.stringify([row(0), { ...row(1), subtext: "暂无。" }]), truncated: false, usage };
    },
  };
  for await (const event of annotateScript(smallDoc, loadConfig({}), { client })) {
    if (event.type === "done") partial = event;
  }
  assert.equal(calls, 2);
  assert.equal(partial?.doc.complete, false);
  assert.deepEqual(partial?.doc.skipped, ["p1"]);
  assert.deepEqual(Object.keys(partial!.doc.items), ["p0"]);
  const resumedClient: LlmClient = {
    async complete(request) {
      assert.match(request.instruction, /#1\b/);
      assert.doesNotMatch(request.instruction, /#0\b/);
      return { text: JSON.stringify([row(1)]), truncated: false, usage };
    },
  };
  for await (const event of annotateScript(smallDoc, loadConfig({}), { existingItems: partial!.doc.items, client: resumedClient })) {
    if (event.type === "done") assert.equal(event.doc.complete, true);
  }
});

test("全部无效不得落成成功，也不得无限补请求", async () => {
  let calls = 0;
  const client: LlmClient = {
    async complete() {
      calls += 1;
      return { text: JSON.stringify(doc.paragraphs.map((p) => ({ ...row(p.index), scene: " " }))), truncated: false, usage };
    },
  };
  await assert.rejects(async () => {
    for await (const event of annotateScript(doc, loadConfig({}), { client })) assert.notEqual(event.type, "item");
  }, /标注全部失败/);
  assert.equal(calls, 2);
});
