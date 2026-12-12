import assert from "node:assert/strict";
import { test, vi, type TestContext } from "vite-plus/test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { analysisCacheIdentity, loadAnalysisCache, persistAnalysisCache } from "../src/core/analysis-cache.ts";
import { analysisConfigFingerprint } from "../src/core/analyzer.ts";
import { annotationCacheIdentity, annotationCacheKey, hasCurrentAnnotationCacheForMeta, loadAnnotationCache, persistAnnotationCache } from "../src/core/annotation-cache.ts";
import { AnnotationJob, AnnotationJobRegistry } from "../src/core/annotation-jobs.ts";
import { annotationConfigFingerprint, annotateScript } from "../src/core/annotator.ts";
import { peakQuota, planIntensityCurve } from "../src/core/intensity-curve.ts";
import { createSseParser } from "../src/core/llm-stream.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { PROMPT_VERSION } from "../src/core/prompt.ts";
import { getUsedToday } from "../src/core/quota.ts";
import { captureScriptGeneration, ScriptUnavailableError } from "../src/core/script-lifecycle.ts";
import { persistReviewCache, reviewCacheIdentity } from "../src/core/script-review.ts";
import { deleteScript, loadScript } from "../src/core/script-service.ts";
import { createSession, createUser } from "../src/core/users.ts";
import { putJson } from "../src/storage/types.ts";
import type { AnalysisDoc, AnnotationDoc, ScriptDoc, ScriptReviewDoc } from "../src/types.ts";
import { MemoryStore } from "./memory-store.ts";

const usage = { inputTokens: 3, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0 };
const row = { performance: "收住", scene: "", subtext: "" };
const analysis = { overview: "一个故事", characters: [], performanceTips: ["轻声开口"] };
const review = {
  aiRate: 30, aiSummary: "有生活感", aiCues: [], humanCues: [],
  score: { overall: 76, dimensions: { plot: 7, characters: 8, playability: 8, writing: 7 },
    highlights: [], drawbacks: [], comment: "自然" },
};
const annPath = "/api/annotations/wave";
const anPath = "/api/analysis/wave";
const config = loadConfig({ ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_FORMAT: "chat",
  OPENAI_COMPAT_API_KEY: "fixture-secret", OPENAI_COMPAT_BASE_URL: "http://127.0.0.1:9999/v1",
  ANNOTATE_MODEL: "fixture", GEO_IP_ENABLED: "false" });

function script(ids = ["a", "b"]): ScriptDoc {
  return {
    id: "wave", contentHash: "hash", title: "剧本", description: "简介", url: "", source: "upload",
    parserVersion: PARSER_VERSION, fetchedAt: "2026-01-01", maybeTruncated: false,
    roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: ids.length }],
    paragraphs: ids.map((id, index) => ({ id, index, type: "dialogue", role: "甲", text: "第" + index + "句。" })),
  };
}

function chat(output: unknown, stop = true): Response {
  const payload = { choices: [{ delta: { content: JSON.stringify(output) }, finish_reason: stop ? "stop" : null }],
    usage: { prompt_tokens: "3", completion_tokens: "2", prompt_cache_hit_tokens: "1" } };
  return new Response("data: " + JSON.stringify(payload) + "\n\n", { headers: { "content-type": "text/event-stream" } });
}

function frames(text: string) {
  const events: Array<{ event: string; data: any }> = [];
  const parser = createSseParser(({ event, data }) => events.push({ event, data: data ? JSON.parse(data) : null }));
  parser.push(text);
  parser.finish();
  return events;
}

async function records(doc: ScriptDoc) {
  const identity = await analysisCacheIdentity(doc);
  const annIdentity = await annotationCacheIdentity(doc);
  const annKey = await annotationCacheKey(doc.id, annIdentity);
  const revIdentity = await reviewCacheIdentity(doc);
  const common = { scriptId: doc.id, contentHash: doc.contentHash, generatedAt: "2026-01-01", usage, model: "old-model" };
  const ann: AnnotationDoc = { ...common, promptVersion: PROMPT_VERSION, configFingerprint: annotationConfigFingerprint(config),
    items: { a: row, b: row }, skipped: [], complete: true, inputFingerprint: annIdentity.inputFingerprint };
  const an: AnalysisDoc = { ...common, ...analysis, promptVersion: identity.promptVersion, configFingerprint: analysisConfigFingerprint(config) };
  const rev: ScriptReviewDoc = { ...common, ...review, promptVersion: revIdentity.promptVersion, pipelineVersion: revIdentity.pipelineVersion,
    configFingerprint: "fixture" };
  return { identity, annIdentity, annKey, revIdentity, ann, an, rev };
}

async function fixture(t: TestContext, options: Partial<typeof config> = {}, doc = script()) {
  const store = new MemoryStore();
  await putJson(store, "script:wave", doc);
  const user = await createUser(store, { name: "reader", password: "fixture-only", isAdmin: false, dailyLimit: 5, analysisLimit: 5 });
  assert.ok(!("error" in user));
  const token = await createSession(store, user.slug);
  const app = createApp({ store, config: { ...config, ...options } });
  const headers = { authorization: "Bearer " + token };
  const post = (path: string, body?: unknown) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
  const postRaw = (path: string, body: string) => app.request(path, { method: "POST", headers, body });
  const get = (path: string) => app.request(path, { headers });
  const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error("无匹配的模型桩"));
  vi.stubGlobal("fetch", fetcher);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  t.onTestFinished(() => { app.dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  return { store, post, postRaw, get, doc, fetcher, errors, slug: user.slug, ...await records(doc) };
}

const commit = { force: false, aborted: false, outcome: "completed" } as const;

test("标注、取消、分析与独立评审拒绝非对象、错误字段和损坏 JSON，不调用模型", async t => {
  const { post, postRaw, fetcher, store } = await fixture(t);
  for (const path of [annPath, annPath + "/cancel", anPath, anPath + "/review"]) {
    assert.equal((await postRaw(path, "{")).status, 400);
    for (const body of [null, [], { force: "false" }, { hint: 7 }, "文本"]) {
      assert.equal((await post(path, body)).status, 400, path + JSON.stringify(body));
    }
  }
  assert.equal((await post(annPath + "/cancel", { jobId: 7 })).status, 400);
  assert.equal(fetcher.mock.calls.length, 0);
  assert.deepEqual(await store.list("quota:"), []);
});

test("缺终态后验证失败，全部预览也不能落成进度或在下一次直接转正", async t => {
  const { post, fetcher, store, annKey, slug } = await fixture(t);
  const result = { annotations: [0, 1].map(index => ({ index, performance: "预览" })) };
  fetcher.mockResolvedValueOnce(chat(result, false)).mockResolvedValueOnce(chat({ annotations: [] }))
    .mockResolvedValueOnce(chat({ annotations: [0, 1].map(index => ({ index, performance: "正式" })) }));
  const failure = frames(await (await post(annPath)).text());
  assert.equal(failure.filter(f => f.event === "item").length, 2);
  assert.equal(failure.at(-1)?.event, "error");
  assert.equal(await store.get(annKey), null);
  assert.equal(await getUsedToday(store, slug, "annotate"), 0);
  const done = frames(await (await post(annPath)).text()).at(-1)!;
  assert.equal(done.event, "done");
  assert.equal(done.data.doc.items.a.performance, "正式");
  assert.equal(fetcher.mock.calls.length, 3);
  assert.equal(await getUsedToday(store, slug, "annotate"), 1);
});

test("断流重试覆盖旧预览，两次内容不一致时以完整终态 JSON 为准且进度不重复", async t => {
  const { post, fetcher, store, annKey } = await fixture(t, { openaiCompatFormat: "responses" });
  const output = (performance: string) => JSON.stringify({ annotations: [0, 1].map(index => ({ index, performance })) });
  const delta = (text: string) => "data: " + JSON.stringify({ type: "response.output_text.delta", delta: output(text) }) + "\n\n";
  fetcher.mockResolvedValueOnce(new Response(delta("断流")))
    .mockResolvedValueOnce(new Response(delta("第二稿") + "data: " + JSON.stringify({
      type: "response.completed", response: { status: "completed", output_text: output("核验结果") },
    }) + "\n\n"));
  const events = frames(await (await post(annPath)).text());
  assert.equal(events.at(-1)?.event, "done");
  const items = events.filter(e => e.event === "item");
  assert.equal(items[0]!.data.item.performance, "断流");
  assert.ok(items.every(e => e.data.done <= 2));
  assert.equal(items.at(-1)?.data.item.performance, "核验结果");
  assert.equal(JSON.parse((await store.get(annKey))!).items.a.performance, "核验结果");
});

test("历史全行 partial 仍须复核；续标不重复扣额", async t => {
  const { post, store, annKey, ann, slug, fetcher } = await fixture(t);
  await putJson(store, annKey, { ...ann, complete: false });
  fetcher.mockResolvedValueOnce(chat({ annotations: [0, 1].map(index => ({ index, performance: "复核过" })) }));
  const last = frames(await (await post(annPath)).text()).at(-1)!;
  assert.equal(fetcher.mock.calls.length, 1);
  assert.equal(last.data.doc.items.a.performance, "复核过");
  assert.equal(await getUsedToday(store, slug, "annotate"), 0);
});

test("跨批次失败仅保存已确认行和真实用量，续标从原有用量累计且换模型可读", async t => {
  const { post, store, annKey, fetcher, slug, annIdentity } = await fixture(t, { chunkSize: 1 });
  fetcher.mockResolvedValueOnce(chat({ annotations: [{ index: 0, ...row }] }))
    .mockResolvedValueOnce(chat({ annotations: [{ index: 1, performance: "未验证" }] }, false))
    .mockResolvedValueOnce(chat({ annotations: [] }, false))
    .mockResolvedValueOnce(chat({ annotations: [{ index: 1, performance: "正式" }] }));
  assert.equal(frames(await (await post(annPath)).text()).at(-1)?.event, "error");
  const partial = JSON.parse((await store.get(annKey))!);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.items, { a: row });
  assert.deepEqual(partial.usage, usage);
  await putJson(store, annKey, { ...partial, model: "different", configFingerprint: "different|pipeline:" + annIdentity.pipelineVersion });
  assert.equal(frames(await (await post(annPath)).text()).at(-1)?.event, "done");
  const final = (await loadAnnotationCache(store, "wave", annIdentity)).doc!;
  assert.equal(final.complete, true);
  assert.equal(final.items.b!.performance, "正式");
  assert.deepEqual(final.usage, { ...usage, inputTokens: 6, outputTokens: 4, cacheReadTokens: 2 });
  assert.equal(await getUsedToday(store, slug, "annotate"), 1);
});

test("强标结果缺行时仍按原样保留旧 partial，返回旧进度", async t => {
  const { post, store, annKey, ann, fetcher } = await fixture(t);
  const original = { ...ann, items: { a: row }, complete: false };
  await putJson(store, annKey, original);
  fetcher.mockResolvedValueOnce(chat({ annotations: [{ index: 1, performance: "新" }] }))
    .mockResolvedValueOnce(chat({ annotations: [] }));
  const last = frames(await (await post(annPath, { force: true })).text()).at(-1)!;
  assert.equal(last.data.preserved, true);
  assert.deepEqual(last.data.doc.items, original.items);
  assert.equal(await store.get(annKey), JSON.stringify(original));
});

test("原型名称作为段落 ID 正常标注、保存、读取及订阅，空任务不返回继承属性", async t => {
  const ids = ["constructor", "toString", "__proto__"];
  const { post, store, annIdentity, fetcher } = await fixture(t, {}, script(ids));
  fetcher.mockResolvedValueOnce(chat({ annotations: ids.map((_, index) => ({ index, ...row })) }));
  const last = frames(await (await post(annPath)).text()).at(-1)!;
  assert.equal(last.data.doc.complete, true);
  assert.equal(fetcher.mock.calls.length, 1);
  const cached = (await loadAnnotationCache(store, "wave", annIdentity)).doc!;
  const job = new AnnotationJob({ key: "k", ownerSlug: "reader", scriptId: "wave", force: false });
  for (const id of ids) assert.equal(job.item(id), null);
  job.seedItems(cached.items);
  for (const id of ids) {
    assert.deepEqual(job.item(id), row);
    assert.ok(Object.hasOwn(job.snapshot().items, id));
    assert.ok(Object.hasOwn(last.data.doc.items, id));
  }
});

test("损坏标注与分析缓存按未命中返回，保留原文件与合法旧格式", async t => {
  const { store, annIdentity, annKey, ann, identity, an } = await fixture(t);
  for (const items of [{}, [], null, { a: row }, { a: { performance: 1 }, b: row }, { a: row, b: null }]) {
    const raw = JSON.stringify({ ...ann, items });
    await store.put(annKey, raw);
    assert.equal((await loadAnnotationCache(store, "wave", annIdentity)).doc, null);
    assert.equal(await store.get(annKey), raw);
  }
  await putJson(store, annKey, { ...ann, complete: undefined });
  assert.ok((await loadAnnotationCache(store, "wave", annIdentity)).doc);
  for (const invalid of [{ overview: "" }, { overview: false }, { characters: [null] }, { performanceTips: [1] }]) {
    const raw = JSON.stringify({ ...an, inputFingerprint: identity.inputFingerprint, ...invalid });
    await store.put(identity.key, raw);
    assert.equal(await loadAnalysisCache(store, identity), null);
    assert.equal(await store.get(identity.key), raw);
  }
});

test("仅变更标题、简介或截断状态，晚到分析不能覆盖或清理新版", async t => {
  const { store, doc, identity, an } = await fixture(t);
  for (const patch of [{ title: "新标题" }, { description: "新简介" }, { maybeTruncated: true }]) {
    const next = { ...doc, ...patch };
    await putJson(store, "script:wave", next);
    const current = await analysisCacheIdentity(next);
    await persistAnalysisCache(store, current, { ...an, truncated: next.maybeTruncated, overview: "新版" });
    await assert.rejects(persistAnalysisCache(store, identity, an), ScriptUnavailableError);
    assert.equal((await loadAnalysisCache(store, current))?.overview, "新版");
  }
});

test("相同 ID 和正文删除重建后拒绝旧标注、分析和评审提交，新代可正常写入", async t => {
  const { store, doc, annKey, ann, identity, an, revIdentity, rev } = await fixture(t);
  const generation = await captureScriptGeneration(store, doc.id);
  await deleteScript(store, doc.id);
  await putJson(store, "script:wave", doc);
  await assert.rejects(persistAnnotationCache(store, annKey, ann, { ...commit, generation }), ScriptUnavailableError);
  await assert.rejects(persistAnalysisCache(store, identity, an, generation), ScriptUnavailableError);
  await assert.rejects(persistReviewCache(store, revIdentity, rev, generation), ScriptUnavailableError);
  const current = (await loadScript(store, doc.id))!;
  const fresh = await captureScriptGeneration(store, doc.id);
  assert.notEqual(generation.epoch, fresh.epoch);
  const latest = await analysisCacheIdentity(current);
  assert.equal(identity.key, latest.key);
  await persistAnalysisCache(store, latest, an, fresh);
  assert.equal(await persistAnnotationCache(store, annKey, ann, { ...commit, generation: fresh }), "commit-final");
});

test("标注、分析和评审锁内最后一次异步读取期间取消，都不能执行 put", async t => {
  const { store, doc, annKey, ann, identity, an, revIdentity, rev } = await fixture(t);
  const generation = await captureScriptGeneration(store, doc.id);
  const read = store.get.bind(store);
  const writes = vi.spyOn(store, "put");
  for (const kind of ["ann", "an", "review"]) {
    const ac = new AbortController();
    const get = vi.spyOn(store, "get").mockImplementation(async key => {
      const value = await read(key);
      if (key === (kind === "ann" ? annKey : "script:wave")) ac.abort();
      return value;
    });
    const run = kind === "ann" ? persistAnnotationCache(store, annKey, ann, { ...commit, generation, signal: ac.signal })
      : kind === "an" ? persistAnalysisCache(store, identity, an, generation, ac.signal)
      : persistReviewCache(store, revIdentity, rev, generation, ac.signal);
    await assert.rejects(run, { name: "AbortError" });
    get.mockRestore();
    assert.equal(ac.signal.aborted, true);
  }
  assert.equal(writes.mock.calls.length, 0);
});

for (const path of [anPath, anPath + "/review"]) {
  test(path + " 预检空窗内同键已完成，二次读缓存不生成、不双扣", async t => {
    const { post, store, fetcher, slug } = await fixture(t);
    fetcher.mockImplementation(async () => chat(path === anPath ? analysis : review));
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const read = store.get.bind(store);
    let slow = true;
    vi.spyOn(store, "get").mockImplementation(async key => {
      const value = await read(key);
      if (slow && key.startsWith("quota:") && key.includes(":analyze:")) {
        slow = false;
        blocked.resolve();
        await release.promise;
      }
      return value;
    });
    const first = post(path);
    await blocked.promise;
    const fast = await post(path);
    release.resolve();
    const delayed = await first;
    assert.equal(fast.status, 200);
    assert.equal(delayed.status, 200);
    assert.deepEqual(await delayed.json(), { ...await fast.json() as object, fromCache: true });
    assert.equal(fetcher.mock.calls.length, 1);
    assert.equal(await getUsedToday(store, slug, "analyze"), 1);
  });
}

async function firstEvent(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  const event = frames(text)[0]!;
  await reader.cancel();
  return event;
}

test("首帧、GET 与旁观快照共享 jobId，不同有效 hint 明示未采用，断开连接移除所有订阅", async t => {
  const { post, get, fetcher } = await fixture(t);
  const jobs = vi.spyOn(AnnotationJobRegistry.prototype, "start");
  const started = Promise.withResolvers<void>();
  fetcher.mockImplementation(async () => {
    started.resolve();
    return new Response(new ReadableStream());
  });
  const hint = "慢".repeat(500);
  const first = await firstEvent(await post(annPath, { hint: "  " + hint + "忽略后缀" }));
  await started.promise;
  const job = jobs.mock.calls[0]![0];
  assert.equal(first.event, "ping");
  assert.equal(first.data.jobId, job.id);
  assert.equal(job.hintHash.length, 64);
  const status = await (await get(annPath)).json() as { running: { jobId: string } };
  assert.equal(status.running.jobId, job.id);
  for (const [value, applied] of [[hint, true], ["不同的建议", false]] as const) {
    const snapshot = await firstEvent(await post(annPath, { hint: value, force: true }));
    assert.equal(snapshot.event, "snapshot");
    assert.equal(snapshot.data.jobId, job.id);
    assert.equal(snapshot.data.hintApplied, applied);
    assert.equal(snapshot.data.force, false);
  }
  for (let i = 0; i < 12; i++) {
    assert.equal((await firstEvent(await get(annPath + "/stream"))).data.jobId, job.id);
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(job.listenerCounts, { events: 0, finished: 1 }, "只剩注册表的注销监听");
  assert.equal(fetcher.mock.calls.length, 1);
  assert.equal((await post(annPath + "/cancel", { jobId: job.id })).status, 200);
  await job.finished;
  assert.deepEqual(job.listenerCounts, { events: 0, finished: 0 });
});

test("删除主动终止旧标注并解除注册，旧 jobId 不得误杀同正文新任务", async t => {
  const { post, get, store, fetcher, doc } = await fixture(t);
  const jobs = vi.spyOn(AnnotationJobRegistry.prototype, "start");
  const started = Promise.withResolvers<void>();
  const upstreamCancelled = Promise.withResolvers<void>();
  fetcher.mockImplementation(async () => {
    started.resolve();
    return new Response(new ReadableStream({ cancel() { upstreamCancelled.resolve(); } }));
  });
  const first = await post(annPath);
  const old = jobs.mock.calls[0]![0];
  await started.promise;
  await deleteScript(store, doc.id);
  await upstreamCancelled.promise;
  assert.equal(old.cancelled, true);
  await putJson(store, "script:wave", doc);
  assert.equal((await get(annPath)).status, 404);
  const second = await post(annPath);
  const fresh = jobs.mock.calls[1]![0];
  assert.notEqual(fresh.id, old.id);
  assert.equal((await post(annPath + "/cancel", { jobId: old.id })).status, 409);
  assert.equal(fresh.cancelled, false);
  assert.equal((await post(annPath + "/cancel", { jobId: fresh.id })).status, 200);
  for (const res of [first, second]) assert.equal(frames(await res.text()).at(-1)?.event, "cancelled");
  assert.deepEqual(await store.list("ann:"), []);
});

for (const phase of ["read", "put"]) {
  test("最终提交与取消互斥，暂停在 " + phase + " 阶段", async t => {
    const { post, store, annKey, ann, fetcher } = await fixture(t);
    await putJson(store, annKey, ann);
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let generated = false;
    fetcher.mockImplementation(async () => {
      generated = true;
      return chat({ annotations: [0, 1].map(index => ({ index, performance: "正式新稿" })) });
    });
    const block = async (key: string) => {
      if (generated && key === annKey) {
        reached.resolve();
        await release.promise;
      }
    };
    const read = store.get.bind(store);
    const put = store.put.bind(store);
    if (phase === "read") vi.spyOn(store, "get").mockImplementation(async key => { await block(key); return read(key); });
    else vi.spyOn(store, "put").mockImplementation(async (key, raw) => { await block(key); return put(key, raw); });
    const response = await post(annPath, { force: true });
    await reached.promise;
    const cancel = await post(annPath + "/cancel");
    release.resolve();
    assert.equal(cancel.status, phase === "read" ? 200 : 409);
    const last = frames(await response.text()).at(-1)!;
    assert.equal(last.event, phase === "read" ? "cancelled" : "done");
    const saved = JSON.parse((await store.get(annKey))!);
    assert.equal(saved.items.a.performance, phase === "read" ? row.performance : "正式新稿");
  });
}

test("普通用户 SSE 只含受控错误与事件号，日志中的 Responses 上游诊断已脱敏", async t => {
  const { post, errors, fetcher } = await fixture(t, { openaiCompatFormat: "responses" });
  const message = "internal-router tenant-007 fixture-secret Bearer other-private api_key=secondary";
  fetcher.mockResolvedValueOnce(new Response("data: " + JSON.stringify({
    type: "response.failed", response: { status: "failed", error: { message } },
  }) + "\n\n"));
  const body = await (await post(annPath)).text();
  const last = frames(body).at(-1)!;
  assert.equal(last.event, "error");
  assert.match(last.data.errorId, /^[0-9a-f]{8}$/);
  assert.doesNotMatch(body, /internal-router|tenant-|fixture-secret|other-private|secondary/);
  const log = JSON.stringify(errors.mock.calls);
  assert.ok(log.includes(last.data.errorId));
  assert.match(log, /internal-router/);
  assert.doesNotMatch(log, /fixture-secret|other-private|secondary/);
});

test("慢订阅合并进度与条目快照，所有终态按序送达，监听可独立撤销", async () => {
  for (const terminal of ["done", "error", "cancelled"]) {
    const job = new AnnotationJob({ key: "k", ownerSlug: "owner", scriptId: "wave", force: false });
    const gate = Promise.withResolvers<void>();
    const seen: string[] = [];
    const removed = vi.fn();
    const off = job.onFinished(removed);
    off();
    let latest = 0;
    const sub = job.subscribe(async (name, data) => {
      seen.push(name);
      if (seen.length === 1) await gate.promise;
      if (name === "snapshot") latest = Object.keys((data as { items: object }).items).length;
    });
    job.emit("progress", { done: 0, total: 1000 });
    await Promise.resolve();
    for (let i = 1; i <= 1000; i++) {
      job.emit("item", { id: String(i), item: row, done: i, total: 1000 });
      job.emit("progress", { done: i, total: 1000 });
    }
    job.emit(terminal, {});
    gate.resolve();
    await sub.drained();
    sub.unsubscribe();
    assert.equal(seen.at(-1), terminal);
    assert.equal(latest, 1000);
    assert.ok(seen.length <= 66);
    assert.equal(removed.mock.calls.length, 0);
    assert.deepEqual(job.listenerCounts, { events: 0, finished: 0 });
  }
});

test("强度规划排除非目标行、漏排自然回落，补齐后峰值和 prev 一致，最终强度遵循规划", async () => {
  const doc = script(Array.from({ length: 30 }, (_, i) => "p" + i));
  const plan = (indices: number[]) => planIntensityCurve({
    complete: async () => ({ text: JSON.stringify({ curve: indices.map(index => ({ index, intensity: 5, turn: "突转" })) }),
      truncated: false, usage }),
  }, doc, "", { ...usage });
  assert.equal((await plan([100, 300])).planned, 0);
  const { curve, planned } = await plan([0, 10, 15, 21, 400]);
  assert.equal(planned, 4);
  const points = [...curve.values()];
  assert.equal(points.length, 30);
  assert.equal(points[0]!.intensity, 5);
  assert.ok(points[1]!.intensity < 5);
  assert.ok(points.filter(p => p.intensity >= 4).length <= peakQuota(30).high);
  assert.equal(points.filter(p => p.intensity === 5).length, 1);
  for (let i = 1; i < points.length; i++) assert.deepEqual(points[i]!.prev, { index: i - 1, intensity: points[i - 1]!.intensity });
  const response = JSON.stringify({ annotations: doc.paragraphs.map(p => ({ index: p.index, ...row, intensity: 1 })) });
  let done: AnnotationDoc | undefined;
  for await (const event of annotateScript(doc, config, { curve,
    client: { complete: async () => ({ text: response, truncated: false, usage }) } })) {
    if (event.type === "done") done = event.doc;
  }
  assert.ok(done?.complete);
  for (const p of doc.paragraphs) assert.equal(done.items[p.id]!.intensity, curve.get(p.index)!.intensity);
});

test("普通暂停保留首个已确认批次的 checkpoint，未终态预览不写入且不重复退款", async t => {
  const { post, store, fetcher, annKey, slug } = await fixture(t, { chunkSize: 1 });
  const checkpoint = Promise.withResolvers<void>();
  const saved = store.put.bind(store);
  vi.spyOn(store, "put").mockImplementation(async (key, raw) => {
    await saved(key, raw);
    if (key === annKey) checkpoint.resolve();
  });
  fetcher.mockResolvedValueOnce(chat({ annotations: [{ index: 0, ...row }] }))
    .mockResolvedValueOnce(new Response(new ReadableStream()));
  const response = await post(annPath);
  await checkpoint.promise;
  const cancellation = await post(annPath + "/cancel");
  assert.equal(cancellation.status, 200);
  const last = frames(await response.text()).at(-1)!;
  assert.equal(last.event, "cancelled");
  assert.equal(last.data.saved, true);
  assert.equal(last.data.refunded, false);
  const doc = JSON.parse((await store.get(annKey))!);
  assert.equal(doc.complete, false);
  assert.deepEqual(doc.items, { a: row });
  assert.deepEqual(doc.usage, usage);
  assert.equal(await getUsedToday(store, slug, "annotate"), 1);
});

test("仅终态正文里的正式 annotations 可确认，前置说明的示例数组和残缺根对象不能冒充结果", async () => {
  const doc = script(["a"]);
  for (const [text, calls] of [
    ['示例 [{"index":0,"performance":"错误示例"}]\n{"annotations":[{"index":0,"performance":"正式"}]}', 1],
    ['{"examples":[{"index":0,"performance":"错误示例"}],"annotations":', 2],
  ] as const) {
    let count = 0;
    let done: AnnotationDoc | undefined;
    for await (const event of annotateScript(doc, config, { client: { complete: async (_, onDelta) => {
      const content = count++ === 0 ? text : '{"annotations":[{"index":0,"performance":"正式"}]}';
      onDelta?.(content);
      return { text: content, truncated: false, usage };
    } } })) {
      if (event.type === "item") assert.equal(event.item.performance, "正式");
      if (event.type === "done") done = event.doc;
    }
    assert.equal(done?.items.a.performance, "正式");
    assert.equal(count, calls);
  }
});

test("标注校验记忆按总字节淘汰，硬删除后即使键和值相同也重新校验", async t => {
  const { annIdentity, store, doc } = await fixture(t);
  const meta = { id: doc.id, contentHash: doc.contentHash, annInputFingerprint: annIdentity.inputFingerprint };
  // 两份原始字符串共同超过 16 MiB；用无效结构避免触发有效文档的 ann-meta 回填捷径。
  const a = "ann:wave:old-a";
  const b = "ann:wave:old-b";
  const padding = " ".repeat(4 * 1024 * 1024);
  const raw = '{"a":1}' + padding;
  await store.put(a, raw);
  await store.put(b, '{"b":2}' + padding);
  const parse = vi.spyOn(JSON, "parse");
  const reads = () => parse.mock.calls.filter(([text]) => text === raw).length;
  const check = (key: string) => hasCurrentAnnotationCacheForMeta(store, meta, [key]);
  assert.equal(await check(a), false);
  assert.equal(await check(a), false);
  assert.equal(reads(), 1);
  await check(b);
  await check(a);
  assert.equal(reads(), 2);
  await deleteScript(store, doc.id);
  await store.put(a, raw);
  await check(a);
  assert.equal(reads(), 3);
});
