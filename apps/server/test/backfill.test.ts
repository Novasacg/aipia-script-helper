import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { parseBackfillArgs, runBackfill } from "../src/cli/backfill-tags.ts";
import { parseClutterArgs, runClutterBackfill } from "../src/cli/backfill-clutter.ts";
import { TokenBudget } from "../src/cli/backfill-common.ts";
import { loadConfig } from "../src/config.ts";
import { ingestPage } from "../src/core/script-service.ts";
import { saveManualTags } from "../src/core/tags.ts";
import * as llm from "../src/core/llm.ts";
import type { LlmClient } from "../src/core/llm-types.ts";
import { MemoryStore } from "./memory-store.ts";

const base = loadConfig({ ANTHROPIC_API_KEY: "local-only" });
const usage = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 };
const tags = { era: null, subEra: null, genres: [] };

async function seed() {
  const store = new MemoryStore();
  for (const id of ["1", "2", "3", "4"]) {
    await ingestPage(store, { id, source: "bookmarklet", fullHtml: '<div class="xj-article"><p>夜幕降临</p></div>' });
  }
  return store;
}

for (const [label, parse, run, payload] of [
  ["tags", parseBackfillArgs, runBackfill, tags],
  ["clutter", parseClutterArgs, runClutterBackfill, { ranges: [] }],
] as const) {
  test(label + " 参数区分显式关闭、裸开关、空筛选与非法数值", () => {
    const opts = parse(["--force=false", "--generate=false", "--ids=2,1,2"]);
    assert.deepEqual(opts.ids, ["2", "1"]);
    assert.equal(opts.force, false);
    assert.equal(opts.generate, false);
    assert.deepEqual(parse(["--generate", "--force"]), parse(["--force=true", "--generate=true"]));
    for (const bad of ["--ids=", "--ids", "--ids=, ,", "--generate=", "--generate=0", "--force=yes",
      "--force=true=false", "--max-failures=0", "--max-tokens=1.5", "--limit=1e4", "--concurrency=9",
      "--max-generate=9007199254740992"]) assert.throws(() => parse([bad]), bad);
  });

  test(label + " 干跑不建客户端，生成前重读并发删除的剧本", async t => {
    const store = await seed();
    const client = vi.spyOn(llm, "createLlmClient").mockImplementation(() => { throw Error("不应调用"); });
    t.onTestFinished(() => { client.mockRestore(); });
    const opts = parse(["--generate=false", "--ids=1,1,2"]);
    assert.equal((await run(store, base, opts)).stats.pending, 2);
    assert.equal(client.mock.calls.length, 0);
    const read = store.get.bind(store);
    let count = 0;
    vi.spyOn(store, "get").mockImplementation(async key => {
      if (key === "script:1" && ++count === 2) return null;
      return read(key);
    });
    client.mockReturnValue({ complete: async () => ({ text: JSON.stringify(payload), truncated: false, usage }) });
    const result = await run(store, base, { ...opts, generate: true });
    assert.equal(result.modelCalls, 1);
    assert.equal(result.stats.missing, 1);
  });

  test(label + " 四路共享预算，余额不足不派发，结算后可复用预占", async t => {
    const store = await seed();
    let active = 0, peak = 0;
    const fake: LlmClient = {
      async complete() {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>(resolve => setImmediate(resolve));
        active--;
        return { text: JSON.stringify(payload), truncated: false, usage: { ...usage, inputTokens: 1500 } };
      },
    };
    const client = vi.spyOn(llm, "createLlmClient").mockReturnValue(fake);
    t.onTestFinished(() => { client.mockRestore(); });
    const opts = parse(["--generate", "--concurrency=4", "--max-tokens=8000"]);
    const small = await run(store, base, { ...opts, maxTokens: 10 });
    assert.equal(small.modelCalls, 0);
    assert.equal(small.stats.skippedBudget, 4);
    const result = await run(store, base, opts);
    assert.equal(peak, 1);
    assert.ok(result.modelCalls >= 2 && result.modelCalls < 4);
    assert.equal(result.tokens.input + result.tokens.output, result.modelCalls * 1550);
    assert.ok(result.tokens.input + result.tokens.output <= opts.maxTokens);
    assert.equal(Number(result.stats.skippedBudget) + result.modelCalls, 4);
  });

  test(label + " 无效输出重试和抛错用量分别结算", async t => {
    const store = await seed();
    let calls = 0;
    const client = vi.spyOn(llm, "createLlmClient").mockReturnValue({
      async complete() {
        if (++calls === 1) return { text: "{}", truncated: false, usage };
        throw Object.assign(Error("失败"), { usage });
      },
    });
    t.onTestFinished(() => { client.mockRestore(); });
    const result = await run(store, base, parse(["--generate", "--ids=1"]));
    assert.equal(result.stats.failed, 1);
    assert.equal(result.tokens.attempts, 2);
    assert.equal(result.tokens.input, 200);
    assert.equal(result.tokens.output, 100);
    assert.equal(await store.get(label + ":1"), null);
  });

  test(label + " 连续保存失败达到上限即中止", async t => {
    const store = await seed();
    const client = vi.spyOn(llm, "createLlmClient").mockReturnValue({
      complete: async () => ({ text: JSON.stringify(payload), truncated: false, usage }),
    });
    t.onTestFinished(() => { client.mockRestore(); });
    vi.spyOn(store, "put").mockRejectedValue(Error("磁盘不可写"));
    const result = await run(store, base, parse(["--generate", "--max-failures=2", "--concurrency=1"]));
    assert.equal(result.stats.failed, 2);
    assert.equal(result.aborted, true);
    assert.equal(result.modelCalls, 2);
    assert.equal(result.tokens.input, 200);
  });
}

test("未知用量保留整笔预算，等待中的任务不能重复使用", async () => {
  const budget = new TokenBudget(100);
  const release = Promise.withResolvers<void>();
  const first = budget.run(100, () => false, async () => { await release.promise; throw Error("断流"); });
  const next = budget.run(100, () => false, async () => ({ usage }));
  release.resolve();
  await Promise.all([assert.rejects(first), assert.rejects(next)]);
  assert.equal(budget.tokens.unknownReserved, 100);
  assert.equal(budget.tokens.attempts, 1);
});

test("强制回填也跳过人工标签，不读取已有标签的原始正文", async () => {
  const store = await seed();
  await saveManualTags(store, "1", tags, "编辑");
  const read = vi.spyOn(store, "get");
  const result = await runBackfill(store, base, parseBackfillArgs(["--force", "--ids=1"]));
  assert.equal(result.stats.manual, 1);
  assert.equal(result.stats.pending, 0);
  assert.equal(read.mock.calls.filter(([key]) => key.startsWith("article:")).length, 0);
});
