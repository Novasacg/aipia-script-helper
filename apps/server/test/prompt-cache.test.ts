import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vite-plus/test";
import { loadConfig } from "../src/config.ts";
import { annotateScript, resetAnnotationWarmAnchors } from "../src/core/annotator.ts";
import { resetPromptCacheKeyRejections, resetReasoningEffortRejections, WarmAnchorCache } from "../src/core/llm-compat.ts";
import { resetFormatFallbackMemory } from "../src/core/llm-format-fallback.ts";
import { createGeminiCompatClient, resetGeminiExplicitCacheSupport } from "../src/core/llm-gemini.ts";
import { reviewScript } from "../src/core/script-review.ts";
import { VoiceDirector } from "../src/core/voice-director.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import type { ScriptDoc } from "../src/types.ts";

function makeDoc(id: string, title: string, lines: string[]): ScriptDoc {
  return {
    id,
    url: `https://example.test/${id}`,
    title,
    description: "",
    source: "public-fetch",
    fetchedAt: "2026-12-11T00:00:00Z",
    parserVersion: 13,
    contentHash: `hash-${id}`,
    maybeTruncated: false,
    roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: lines.length }],
    paragraphs: lines.map((text, index) => ({
      id: `p${index}`,
      index,
      type: "dialogue" as const,
      role: "甲",
      text,
    })),
  };
}

function parseBody(init?: RequestInit): Record<string, any> {
  assert.ok(typeof init?.body === "string");
  return JSON.parse(init.body) as Record<string, any>;
}

function responsesSse(output: unknown, usage?: Record<string, unknown>): Response {
  const event = {
    type: "response.completed",
    response: {
      status: "completed",
      output_text: JSON.stringify(output),
      ...(usage ? { usage } : {}),
    },
  };
  return new Response(`data: ${JSON.stringify(event)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function chatSse(output: unknown, usage?: Record<string, unknown>): Response {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(output) }, finish_reason: "stop" }] })}\n\n`,
    ...(usage ? [`data: ${JSON.stringify({ choices: [], usage })}\n\n`] : []),
    "data: [DONE]\n\n",
  ];
  return new Response(chunks.join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function resetAllLlmMemory(): void {
  resetAnnotationWarmAnchors();
  resetFormatFallbackMemory();
  resetReasoningEffortRejections();
  resetPromptCacheKeyRejections();
  resetGeminiExplicitCacheSupport();
}

test("首块漏行补标与后续块都复用首块锚点，并准确累计 cacheWriteTokens 与渲染前缀缓存键", async (t) => {
  resetAllLlmMemory();
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
    resetAllLlmMemory();
  });

  const sent: Array<{ input: Array<{ role: string; content: string }>; prompt_cache_key?: string }> = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    const body = parseBody(init);
    sent.push({ input: body.input, prompt_cache_key: body.prompt_cache_key });
    if (sent.length === 1) {
      // 首块要求 #0、#1，故意只返回 #0，触发同块补请求
      return responsesSse(
        { annotations: [{ index: 0, performance: "轻放试探" }] },
        { input_tokens: 2000, output_tokens: 100, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 456 } },
      );
    }
    if (sent.length === 2) {
      return responsesSse(
        { annotations: [{ index: 1, performance: "压低回应" }] },
        { input_tokens: 2100, output_tokens: 80, input_tokens_details: { cached_tokens: 1920, cache_write_tokens: 0 } },
      );
    }
    return responsesSse(
      { annotations: [{ index: 2, performance: "淡漠封口" }, { index: 3, performance: "收住尾音" }] },
      { input_tokens: 2200, output_tokens: 150, input_tokens_details: { cached_tokens: 1920, cache_write_tokens: 0 } },
    );
  });

  const config = loadConfig({
    ANNOTATE_PROVIDER: "openai",
    ANNOTATE_MODEL: "gpt-6.2-astra",
    OPENAI_COMPAT_FORMAT: "responses",
    OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:8317/v1",
  });
  config.chunkSize = 2;
  config.annotationStarterChunkSize = 2;
  config.annotationFollowupChunkSize = 2;

  const doc = makeDoc("s-repair", "标题甲", ["第一句。", "第二句。", "第三句。", "第四句。"]);
  let finalDoc;
  for await (const ev of annotateScript(doc, config)) {
    if (ev.type === "done") finalDoc = ev.doc;
  }

  assert.ok(finalDoc?.complete);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0]!.input.map((m) => m.role), ["system", "user"]);
  // 首块补标与第二块都复放首块输入，且补标使用中性占位而非“上一批已完成”
  assert.deepEqual(sent[1]!.input.slice(0, 2), sent[0]!.input);
  assert.deepEqual(sent[1]!.input.map((m) => m.role), ["system", "user", "assistant", "user"]);
  assert.notEqual(sent[1]!.input[2]!.content, "上一批已完成。");
  assert.deepEqual(sent[2]!.input.slice(0, 2), sent[0]!.input);
  assert.equal(sent[2]!.input[2]!.content, "上一批已完成。");
  assert.equal(finalDoc.usage.cacheWriteTokens, 456);
  assert.equal(finalDoc.usage.cacheReadTokens, 3840);

  // 同 contentHash 与同四句正文，仅标题改变时，渲染后的前缀不同，cacheKey 应随之变化
  const renamed = makeDoc("s-repair", "标题乙", ["第一句。", "第二句。", "第三句。", "第四句。"]);
  let renamedKey: string | undefined;
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    renamedKey = parseBody(init).prompt_cache_key;
    return responsesSse({
      annotations: [0, 1, 2, 3].map((index) => ({ index, performance: "收声" })),
    });
  });
  config.chunkSize = 10;
  for await (const _ev of annotateScript(renamed, config)) {
    // drain
  }
  assert.equal(renamed.contentHash, doc.contentHash);
  assert.ok(renamedKey && renamedKey !== sent[0]!.prompt_cache_key);
});

test("GPT-6.2 首块复放适用于任意 Responses/Chat 端点，非 GPT-6.2 模型不受影响", async (t) => {
  resetAllLlmMemory();
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
    resetAllLlmMemory();
  });

  const runWith = async (format: "responses" | "chat", baseUrl: string, model: string) => {
    const sent: Array<Array<{ role: string; content: string }>> = [];
    let call = 0;
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      const body = parseBody(init);
      sent.push(format === "responses" ? body.input : body.messages);
      const index = call++;
      const payload = { annotations: [{ index, performance: "收声" }] };
      return format === "responses"
        ? responsesSse(payload, { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: index ? 900 : 0 } })
        : chatSse(payload, { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: index ? 900 : 0, cache_write_tokens: index ? 0 : 128 } });
    });
    const config = loadConfig({
      ANNOTATE_PROVIDER: "openai",
      ANNOTATE_MODEL: model,
      OPENAI_COMPAT_FORMAT: format,
      OPENAI_COMPAT_BASE_URL: baseUrl,
    });
    config.chunkSize = 1;
    config.annotationStarterChunkSize = 1;
    config.annotationFollowupChunkSize = 1;
    let usage;
    for await (const ev of annotateScript(makeDoc(`s-${format}-${model}`, "跨端点", ["一。", "二。"]), config)) {
      if (ev.type === "done") usage = ev.doc.usage;
    }
    return { sent, usage };
  };

  const remoteResponses = await runWith("responses", "https://cpa.piaxi.fun/v1", "codex/gpt-6.2-astra");
  assert.deepEqual(remoteResponses.sent[1]!.map((m) => m.role), ["system", "user", "assistant", "user"]);
  assert.deepEqual(remoteResponses.sent[1]!.slice(0, 2), remoteResponses.sent[0]);

  const chatAstra = await runWith("chat", "https://api.l4dder.dpdns.org/v1", "gpt-6.2-astra");
  assert.deepEqual(chatAstra.sent[1]!.map((m) => m.role), ["system", "user", "assistant", "user"]);
  assert.deepEqual(chatAstra.sent[1]!.slice(0, 2), chatAstra.sent[0]);
  assert.equal(chatAstra.usage?.cacheWriteTokens, 128);

  const deepseek = await runWith("chat", "https://api.deepseek.com/v1", "deepseek-v4-flash");
  assert.deepEqual(deepseek.sent[1]!.map((m) => m.role), ["system", "user"]);
});

test("暂停后在有效期内续标直接复用已预热首块锚点，改 hint 时不串用旧锚点", async (t) => {
  resetAllLlmMemory();
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
    resetAllLlmMemory();
  });

  const sent: Array<Array<{ role: string; content: string }>> = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    const input = parseBody(init).input;
    sent.push(input);
    const last = input.at(-1).content as string;
    const index = last.includes("#1 甲:") ? 1 : 0;
    return responsesSse(
      { annotations: [{ index, performance: "收声" }] },
      { input_tokens: 1500, output_tokens: 40, input_tokens_details: { cached_tokens: 0 } },
    );
  });

  const config = loadConfig({
    ANNOTATE_PROVIDER: "openai",
    ANNOTATE_MODEL: "gpt-6.2-astra",
    OPENAI_COMPAT_FORMAT: "responses",
    OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:8317/v1",
  });
  config.chunkSize = 1;
  config.annotationStarterChunkSize = 1;
  config.annotationFollowupChunkSize = 1;
  const doc = makeDoc("s-resume", "续标测试", ["第一句。", "第二句。"]);

  // 第一次跑完首块后提前中止
  const ac = new AbortController();
  await assert.rejects(async () => {
    for await (const ev of annotateScript(doc, config, { signal: ac.signal })) {
      if (ev.type === "item" && ev.id === "p0") ac.abort();
    }
  }, { name: "AbortError" });
  const firstUserMessage = sent[0]![1];
  assert.ok(firstUserMessage);

  // 续标剩余 #1：直接复用第一次记下的首块锚点
  const beforeResume = sent.length;
  for await (const _ev of annotateScript(doc, config, {
    existingItems: { p0: { performance: "收声", scene: "", subtext: "" } },
  })) {
    // drain
  }
  const resumedReq = sent[beforeResume]!;
  assert.deepEqual(resumedReq.map((m) => m.role), ["system", "user", "assistant", "user"]);
  assert.deepEqual(resumedReq[1], firstUserMessage);

  // 改了 hint 的重标不得复放无 hint 的旧锚点
  const beforeHint = sent.length;
  for await (const _ev of annotateScript(doc, config, {
    hint: "整体更克制",
    existingItems: { p0: { performance: "收声", scene: "", subtext: "" } },
  })) {
    // drain
  }
  assert.deepEqual(sent[beforeHint]!.map((m) => m.role), ["system", "user"]);
});

test("格式回退按端点与 schema 短期记忆，后续分块不再重复试错 400", async (t) => {
  resetAllLlmMemory();
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
    resetAllLlmMemory();
  });

  const formatsSent: Array<string | undefined> = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    const body = parseBody(init);
    const fmt = body.text?.format?.type as string | undefined;
    formatsSent.push(fmt);
    if (fmt === "json_schema") {
      return new Response(JSON.stringify({ error: { message: "json_schema is not supported" } }), { status: 400 });
    }
    // 预热后多个分块可以并发到达，按最后一条用户指令里的目标行作答。
    const instruction = body.input.at(-1).content as string;
    const target = [...instruction.matchAll(/#(\d+) 甲:/g)].at(-1);
    assert.ok(target);
    const index = Number(target[1]);
    return responsesSse({ annotations: [{ index, performance: "收声" }] });
  });

  const config = loadConfig({
    ANNOTATE_PROVIDER: "openai",
    ANNOTATE_MODEL: "gpt-6.2-astra",
    OPENAI_COMPAT_FORMAT: "responses",
    OPENAI_COMPAT_BASE_URL: "https://relay-no-schema.example/v1",
  });
  config.chunkSize = 1;
  config.annotationStarterChunkSize = 1;
  config.annotationFollowupChunkSize = 1;

  for await (const _ev of annotateScript(makeDoc("s-fmt", "格式测试", ["一。", "二。", "三。"]), config)) {
    // drain
  }
  assert.deepEqual(formatsSent, ["json_schema", "json_object", "json_object", "json_object"]);
});

test("VoiceDirector 冷本并发场次先串行预热，后续场次复放首块锚点", async (t) => {
  resetAllLlmMemory();
  const dir = await mkdtemp(join(tmpdir(), "pia-vdir-cache-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
    resetAllLlmMemory();
  });

  const sent: Array<Array<{ role: string; content: string }>> = [];
  let active = 0;
  let maxConcurrentDuringWarmup = 0;
  const firstStarted = Promise.withResolvers<void>();
  const lookup = vi.spyOn(WarmAnchorCache.prototype, "get");
  t.onTestFinished(() => { lookup.mockRestore(); });
  const gate = Promise.withResolvers<void>();
  let warming = true;
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    active += 1;
    const callIdx = sent.length;
    if (warming) maxConcurrentDuringWarmup = Math.max(maxConcurrentDuringWarmup, active);
    const input = parseBody(init).input;
    sent.push(input);
    if (callIdx === 0) {
      firstStarted.resolve();
      await gate.promise;
      warming = false;
    }
    active -= 1;
    const last = input.at(-1).content as string;
    const index = last.includes("#2 甲:") ? 2 : 0;
    return responsesSse(
      {
        arc: "平缓推进",
        beats: [{ from: index, energy: "low", tones: [{ role: "甲", tone: "克制" }] }],
        lines: [{ index, voice: "平静开口。", distance: "normal", cry: "none", phrasing: index === 0 ? "第一场。" : "第二场。", entry: "follow" }],
      },
      { input_tokens: 3000, output_tokens: 120, input_tokens_details: { cached_tokens: callIdx > 0 ? 2800 : 0 } },
    );
  });

  const doc: ScriptDoc = {
    ...makeDoc("s-vdir", "两场戏", ["第一场。"]),
    paragraphs: [
      { id: "p0", index: 0, type: "dialogue", role: "甲", text: "第一场。" },
      { id: "p1", index: 1, type: "bgm", text: "切歌" },
      { id: "p2", index: 2, type: "dialogue", role: "甲", text: "第二场。" },
    ],
  };
  const config = loadConfig({
    ANNOTATE_PROVIDER: "openai",
    ANNOTATE_MODEL: "gpt-6.2-astra",
    OPENAI_COMPAT_FORMAT: "responses",
    OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:8317/v1",
  });
  const store = new FsStore(dir);
  await store.put(`script:${doc.id}`, JSON.stringify(doc));
  const director = new VoiceDirector(store, { concurrency: 3 });

  const scenes = Promise.all([
    director.forLine(doc, 0, config),
    director.forLine(doc, 2, config),
  ]);
  await firstStarted.promise;
  try {
    // 等两个场次都检查过预热状态，首个场次还应在发请求前查一次复放指令。
    await vi.waitFor(() => assert.ok(lookup.mock.calls.length >= 3), { interval: 1 });
    assert.equal(active, 1);
    assert.equal(sent.length, 1);
  } finally {
    gate.resolve();
  }
  const [first, second] = await scenes;
  assert.ok(first && second);
  assert.equal(maxConcurrentDuringWarmup, 1, "冷本首块预热期间不应并发打出第二块");
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0]!.map((m) => m.role), ["system", "user"]);
  assert.deepEqual(sent[1]!.map((m) => m.role), ["system", "user", "assistant", "user"]);
  assert.deepEqual(sent[1]!.slice(0, 2), sent[0]);
});

test("reviewScript 跨剧本共用稳定任务级 prompt_cache_key 以复用长系统提示词", async (t) => {
  resetAllLlmMemory();
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
    resetAllLlmMemory();
  });

  const keys: Array<string | undefined> = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    keys.push(parseBody(init).prompt_cache_key);
    return responsesSse({
      aiRate: 20,
      aiSummary: "自然口语",
      aiCues: [],
      humanCues: [],
      score: {
        overall: 80,
        dimensions: { plot: 8, characters: 8, playability: 8, writing: 8 },
        highlights: ["对白自然"],
        drawbacks: [],
        comment: "完成度高",
      },
    });
  });

  const config = loadConfig({
    ANNOTATE_PROVIDER: "openai",
    ANNOTATE_MODEL: "gpt-6.2-astra",
    OPENAI_COMPAT_FORMAT: "responses",
    OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:8317/v1",
  });
  await reviewScript(makeDoc("rev-a", "剧本甲", ["甲的台词。"]), config);
  await reviewScript(makeDoc("rev-b", "剧本乙", ["乙的台词。"]), config);

  assert.equal(keys.length, 2);
  assert.ok(keys[0] && keys[0].startsWith("pia:rev:"));
  assert.equal(keys[0], keys[1]);
});

test("Gemini 显式缓存过期后，同作业后续请求直接内联不再反复撞 404", async (t) => {
  resetAllLlmMemory();
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
    resetAllLlmMemory();
  });

  const sentCachedNames: Array<string | undefined> = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    const body = parseBody(init);
    sentCachedNames.push(body.cachedContent);
    if (body.cachedContent) {
      return new Response(JSON.stringify({ error: { message: "cached_content expired" } }), { status: 404 });
    }
    const payload = {
      candidates: [{ content: { parts: [{ text: '{"ok":true}' }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
    };
    return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const config = loadConfig({
    ANNOTATE_PROVIDER: "openai",
    ANNOTATE_MODEL: "gemini-4-carbon",
    OPENAI_COMPAT_FORMAT: "gemini",
    OPENAI_COMPAT_BASE_URL: "https://generativelanguage.googleapis.com/v1beta",
    OPENAI_COMPAT_API_KEY: "test-key",
  });
  const client = createGeminiCompatClient(config);
  const req = {
    system: "sys",
    jsonNote: "json",
    schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
    context: "全文",
    instruction: "指令",
    contextCacheName: "cachedContents/expired-1",
  };
  await client.complete(req);
  await client.complete(req);

  // 第一次尝试 cachedContents/expired-1 失败后回退内联；第二次直接内联不再发失效名
  assert.deepEqual(sentCachedNames, ["cachedContents/expired-1", undefined, undefined]);
});

test("仅复放模型访问首块锚点，超长 hint 的无效后缀不影响键，键中不含原文", async t => {
  resetAllLlmMemory();
  const get = vi.spyOn(WarmAnchorCache.prototype, "get");
  const set = vi.spyOn(WarmAnchorCache.prototype, "set");
  t.onTestFinished(() => { get.mockRestore(); set.mockRestore(); resetAllLlmMemory(); });
  const doc = makeDoc("long-hint", "建议", ["第一句。", "第二句。"]);
  const config = loadConfig({ ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_FORMAT: "chat" });
  const run = async (model: string, suffix: string) => {
    const hint = "  " + "私有建议".repeat(125) + suffix;
    for await (const _event of annotateScript(doc, { ...config, model }, {
      hint, client: { complete: async () => ({
        text: JSON.stringify({ annotations: [0, 1].map(index => ({ index, performance: "收声" })) }),
        truncated: false, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }) },
    })) { /* drain */ }
  };
  await run("deepseek", "");
  assert.equal(get.mock.calls.length, 0);
  assert.equal(set.mock.calls.length, 0);
  await run("gpt-6.2", "a".repeat(64000));
  await run("gpt-6.2", "b");
  assert.equal(get.mock.calls.length, 2);
  assert.equal(get.mock.calls[0]![0], get.mock.calls[1]![0]);
  assert.equal(set.mock.calls.length, 1);
  assert.ok(set.mock.calls[0]![0].length < 500);
  assert.doesNotMatch(set.mock.calls[0]![0], /私有建议/);
});
