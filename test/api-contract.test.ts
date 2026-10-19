import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { analysisCacheIdentity, persistAnalysisCache } from "../src/core/analysis-cache.ts";
import { annotationCacheIdentity, annotationCacheKey } from "../src/core/annotation-cache.ts";
import { analysisConfigFingerprint } from "../src/core/analyzer.ts";
import { annotationConfigFingerprint } from "../src/core/annotator.ts";
import { ANALYSIS_PROMPT_VERSION, PROMPT_VERSION } from "../src/core/prompt.ts";
import { getUsedToday } from "../src/core/quota.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { getJson, putJson, type KVStore } from "../src/storage/types.ts";
import type { AnalysisDoc, AnnotationDoc, ScriptDoc } from "../src/types.ts";

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }
  async list(prefix: string): Promise<string[]> {
    return [...this.data.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}

class FailingAnnotationStore extends MemoryStore {
  annotationPutAttempts = 0;

  override async put(key: string, value: string): Promise<void> {
    if (key.startsWith(`ann:${script.id}:v3:`)) {
      this.annotationPutAttempts += 1;
      throw new Error("标注缓存持久化失败");
    }
    await super.put(key, value);
  }
}

class CountingAnnotationStore extends MemoryStore {
  readonly annotationSnapshots: AnnotationDoc[] = [];

  override async put(key: string, value: string): Promise<void> {
    if (key.startsWith("ann:")) {
      this.annotationSnapshots.push(JSON.parse(value) as AnnotationDoc);
    }
    await super.put(key, value);
  }
}

const config = (extra: Record<string, string> = {}): AppConfig => loadConfig({
  ACCESS_TOKEN: "reader-token",
  ANNOTATE_PROVIDER: "openai",
  OPENAI_COMPAT_BASE_URL: "https://api.example.com/v1",
  OPENAI_COMPAT_FORMAT: "chat",
  OPENAI_COMPAT_API_KEY: "test-key",
  ANNOTATE_MODEL: "test-model",
  ...extra,
});

const script: ScriptDoc = {
  id: "contract-script",
  url: "https://internal.example/contract-script",
  title: "契约测试本",
  description: "只供测试",
  source: "upload",
  fetchedAt: "2026-08-16T00:00:00.000Z",
  parserVersion: PARSER_VERSION,
  contentHash: "abcdef0123456789abcdef0123456789",
  maybeTruncated: true,
  roles: [
    { name: "甲", roleId: "internal-role", colorIndex: 0, lineCount: 1 },
    { name: "系统音", roleId: null, colorIndex: 1, lineCount: 1, voiceEffect: true },
  ],
  paragraphs: [
    { id: "p1", index: 0, type: "dialogue", role: "甲", text: "测试台词" },
    { id: "p2", index: 1, type: "narration", text: "居中旁白", align: "center" },
    { id: "p3", index: 2, type: "image", text: "插图", src: "https://img.example/test.png" },
    { id: "p4", index: 3, type: "dialogue", role: "系统音", text: "预录", voiceEffect: true },
  ],
};

async function seedReaderState(store: KVStore, appConfig: AppConfig): Promise<void> {
  await putJson(store, `script:${script.id}`, script);
  await putJson(store, `lib:__shared__:${script.id}`, { id: script.id, addedAt: script.fetchedAt });

  const annotation: AnnotationDoc = {
    scriptId: script.id,
    contentHash: script.contentHash,
    promptVersion: PROMPT_VERSION,
    model: appConfig.model,
    configFingerprint: annotationConfigFingerprint(appConfig),
    generatedAt: script.fetchedAt,
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    items: { p1: { performance: "演", scene: "景", subtext: "心" } },
    skipped: [],
  };
  const annotationIdentity = await annotationCacheIdentity(script, annotation.configFingerprint);
  annotation.inputFingerprint = annotationIdentity.inputFingerprint;
  await putJson(store, await annotationCacheKey(script.id, annotationIdentity), annotation);

  const analysisFingerprint = analysisConfigFingerprint(appConfig);
  const analysis: AnalysisDoc = {
    scriptId: script.id,
    contentHash: script.contentHash,
    promptVersion: ANALYSIS_PROMPT_VERSION,
    model: appConfig.model,
    configFingerprint: analysisFingerprint,
    generatedAt: script.fetchedAt,
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    overview: "简介",
    characters: [{ name: "甲", profile: "人物小传" }],
    performanceTips: ["演绎建议"],
    overallScore: 80,
    scoreComment: "评分说明",
    aiProbability: 10,
    aiReason: "痕迹较少",
    truncated: true,
  };
  const analysisIdentity = await analysisCacheIdentity(script, analysisFingerprint);
  await persistAnalysisCache(store, analysisIdentity, analysis);
}

const readerHeaders = { authorization: "Bearer reader-token" };

const dialogueScript = (id: string): ScriptDoc => ({
  ...script,
  id,
  contentHash: `${id}-hash`,
  roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: 20 }],
  paragraphs: Array.from({ length: 20 }, (_, index) => ({
    id: `line-${index}`,
    index,
    type: "dialogue" as const,
    role: "甲",
    text: `第 ${index} 句`,
  })),
});

test("API contract:Bearer 鉴权与阅读器缓存 DTO", async () => {
  const store = new MemoryStore();
  const appConfig = config();
  await seedReaderState(store, appConfig);
  const app = createApp({ store, config: appConfig });

  const unauthorized = await app.request("/api/scripts");
  assert.equal(unauthorized.status, 401);
  assert.equal(typeof (await unauthorized.json() as { error?: unknown }).error, "string");

  const list = await app.request("/api/scripts", { headers: readerHeaders });
  assert.equal(list.status, 200);
  const summaries = await list.json() as Array<Record<string, unknown>>;
  assert.equal(summaries[0]?.id, script.id);
  assert.equal(summaries[0]?.title, script.title);
  assert.equal(summaries[0]?.dialogueCount, 2);
  assert.equal(summaries[0]?.source, script.source);
  assert.equal(summaries[0]?.maybeTruncated, true);
  assert.equal(summaries[0]?.hasAnnotations, true);

  const detail = await app.request(`/api/scripts/${script.id}`, { headers: readerHeaders });
  assert.equal(detail.status, 200);
  const detailJson = await detail.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(detailJson).sort(), [
    "clutter", "description", "id", "maybeTruncated", "paragraphs", "roles", "source", "title",
  ]);
  assert.equal("contentHash" in detailJson, false);
  assert.deepEqual(detailJson.roles, [
    { name: "甲", colorIndex: 0, lineCount: 1 },
    { name: "系统音", colorIndex: 1, lineCount: 1, voiceEffect: true },
  ]);
  assert.deepEqual(detailJson.paragraphs, script.paragraphs);

  const annotations = await app.request(`/api/annotations/${script.id}`, { headers: readerHeaders });
  assert.equal(annotations.status, 200);
  assert.deepEqual(await annotations.json(), {
    items: { p1: { performance: "演", scene: "景", subtext: "心" } },
    skipped: [],
    complete: true,
  });

  const analysis = await app.request(`/api/analysis/${script.id}`, { headers: readerHeaders });
  assert.equal(analysis.status, 200);
  const analysisJson = await analysis.json() as Record<string, unknown>;
  assert.deepEqual(analysisJson, {
    overview: "简介",
    characters: [{ name: "甲", profile: "人物小传" }],
    performanceTips: ["演绎建议"],
    overallScore: 80,
    scoreComment: "评分说明",
    aiProbability: 10,
    aiReason: "痕迹较少",
    truncated: true,
  });
});

test("API contract:管理员身份与设置读取保持独立", async () => {
  const store = new MemoryStore();
  const appConfig = config();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  await putJson(store, "user:admin", {
    slug: "admin",
    name: "管理员",
    passwordHash: "unused",
    salt: "00",
    dailyLimit: null,
    analysisLimit: null,
    uploadLimit: null,
    enabled: true,
    isAdmin: true,
    createdAt: script.fetchedAt,
  });
  await putJson(store, "session:pia-s-contract-admin", {
    slug: "admin",
    createdAt: script.fetchedAt,
    expiresAt,
  });
  const app = createApp({ store, config: appConfig });

  const sharedDenied = await app.request("/api/admin/settings", { headers: readerHeaders });
  assert.equal(sharedDenied.status, 401);

  const settings = await app.request("/api/admin/settings", {
    headers: { authorization: "Bearer pia-s-contract-admin" },
  });
  assert.equal(settings.status, 200);
  const json = await settings.json() as Record<string, unknown>;
  for (const key of ["providers", "presets", "tasks", "assignments", "envDefaults"]) {
    assert.equal(key in json, true, `missing admin settings field ${key}`);
  }
});

test("SSE contract:标注配置错误以 LF error 帧终止", async () => {
  const store = new MemoryStore();
  const appConfig = config({ OPENAI_COMPAT_API_KEY: "" });
  await putJson(store, `script:${script.id}`, script);
  const app = createApp({ store, config: appConfig });
  const response = await app.request(`/api/annotations/${script.id}`, {
    method: "POST",
    headers: {
      ...readerHeaders,
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ force: false }),
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const wire = await response.text();
  assert.match(wire, /event: error\ndata: \{"message":"[^"]+"\}\n\n$/);
  assert.equal(wire.includes("\r\n"), false);
});

test("SSE contract:有效标注缓存以单个权威 done 帧终止", async () => {
  const store = new MemoryStore();
  const appConfig = config();
  await seedReaderState(store, appConfig);
  const app = createApp({ store, config: appConfig });
  const response = await app.request(`/api/annotations/${script.id}`, {
    method: "POST",
    headers: {
      ...readerHeaders,
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ force: false }),
  });

  assert.equal(response.status, 200);
  const wire = await response.text();
  assert.equal(wire, `event: done\ndata: ${JSON.stringify({
    fromCache: true,
    doc: {
      items: { p1: { performance: "演", scene: "景", subtext: "心" } },
      skipped: [],
      complete: true,
    },
  })}\n\n`);
});

test("SSE contract:生成条目后标注缓存持续写失败会退款且不伪装可续标", async (t) => {
  const store = new FailingAnnotationStore();
  const appConfig = config({ DAILY_ANNOTATE_LIMIT: "1" });
  await putJson(store, `script:${script.id}`, script);
  const modelOutput = JSON.stringify([
    { index: 0, performance: "演", scene: "景", subtext: "心" },
  ]);
  const upstreamWire = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: modelOutput }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
  t.mock.method(globalThis, "fetch", async () => new Response(upstreamWire, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }));
  const app = createApp({ store, config: appConfig });

  const response = await app.request(`/api/annotations/${script.id}`, {
    method: "POST",
    headers: {
      ...readerHeaders,
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ force: false }),
  });
  const wire = await response.text();

  assert.equal(response.status, 200);
  assert.match(wire, /event: item\ndata: /);
  assert.match(wire, /event: error\ndata: \{"message":"标注中断\(已退还配额\):标注缓存持久化失败"\}/);
  assert.equal(wire.includes("event: done"), false, "未持久化的结果不得宣称完成");
  assert.equal(store.annotationPutAttempts, 2, "最终结果和失败 partial 均尝试持久化");
  assert.deepEqual(await store.list(`ann:${script.id}:`), [], "不得留下虚假可续标缓存");
  assert.equal(await getUsedToday(store, "__shared__", "annotate"), 0);
});

test("SSE contract:上游中断时 checkpoint 后的最新条目仍全量落成可续标 partial", async (t) => {
  const store = new CountingAnnotationStore();
  const longScript = dialogueScript("checkpoint-interrupted");
  const appConfig = config({
    CHUNK_SIZE: "20",
    ANNOTATION_STARTER_CHUNK_SIZE: "20",
    ANNOTATION_FOLLOWUP_CHUNK_SIZE: "20",
    ANNOTATION_PREFETCH_CONCURRENCY: "1",
  });
  await putJson(store, `script:${longScript.id}`, longScript);
  const partialOutput = JSON.stringify(Array.from({ length: 13 }, (_, index) => ({
    index,
    performance: `演${index}`,
    scene: `景${index}`,
    subtext: `心${index}`,
  })));
  // 故意不发 finish_reason：前 13 条已流式解析，随后由传输层报权威中断。
  const upstreamWire = `data: ${JSON.stringify({
    choices: [{ delta: { content: partialOutput }, finish_reason: null }],
  })}\n\n`;
  t.mock.method(globalThis, "fetch", async () => new Response(upstreamWire, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }));
  const app = createApp({ store, config: appConfig });

  const response = await app.request(`/api/annotations/${longScript.id}`, {
    method: "POST",
    headers: {
      ...readerHeaders,
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ force: false }),
  });
  const wire = await response.text();

  assert.equal(response.status, 200);
  assert.equal((wire.match(/event: item/g) ?? []).length, 13);
  assert.match(wire, /event: error/);
  assert.equal(wire.includes("event: done"), false);
  assert.equal(store.annotationSnapshots.length, 2, "12 条 checkpoint + 中断时最新 partial");
  assert.equal(Object.keys(store.annotationSnapshots[0].items).length, 12);
  assert.equal(Object.keys(store.annotationSnapshots[1].items).length, 13);
  assert.equal(store.annotationSnapshots[1].complete, false);
  assert.equal(await getUsedToday(store, "__shared__", "annotate"), 1, "已保存可续标进度时不退款");
});

test("SSE contract:失败收尾 put 一次性故障时复用有效 checkpoint，不得 partial+退款", async (t) => {
  const longScript = dialogueScript("checkpoint-final-put-failure");
  class FailSecondAnnotationPutStore extends CountingAnnotationStore {
    annotationPutAttempts = 0;

    override async put(key: string, value: string): Promise<void> {
      if (key.startsWith(`ann:${longScript.id}:`)) {
        this.annotationPutAttempts += 1;
        if (this.annotationPutAttempts === 2) throw new Error("one-shot failed partial put");
      }
      await super.put(key, value);
    }
  }
  const store = new FailSecondAnnotationPutStore();
  const appConfig = config({
    DAILY_ANNOTATE_LIMIT: "1",
    CHUNK_SIZE: "20",
    ANNOTATION_STARTER_CHUNK_SIZE: "20",
    ANNOTATION_FOLLOWUP_CHUNK_SIZE: "20",
    ANNOTATION_PREFETCH_CONCURRENCY: "1",
  });
  await putJson(store, `script:${longScript.id}`, longScript);
  const firstTwelve = JSON.stringify(Array.from({ length: 12 }, (_, index) => ({
    index,
    performance: `演${index}`,
    scene: `景${index}`,
    subtext: `心${index}`,
  })));
  const upstreamWire = `data: ${JSON.stringify({
    choices: [{ delta: { content: firstTwelve }, finish_reason: null }],
  })}\n\n`;
  t.mock.method(globalThis, "fetch", async () => new Response(upstreamWire, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }));
  const app = createApp({ store, config: appConfig });

  const response = await app.request(`/api/annotations/${longScript.id}`, {
    method: "POST",
    headers: {
      ...readerHeaders,
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ force: false }),
  });
  const wire = await response.text();

  assert.equal((wire.match(/event: item/g) ?? []).length, 12);
  assert.match(wire, /event: error/);
  assert.equal(wire.includes("已退还配额"), false);
  assert.equal(store.annotationPutAttempts, 2, "checkpoint 成功，失败收尾 put 只故障一次");
  const keys = await store.list(`ann:${longScript.id}:`);
  assert.equal(keys.length, 1);
  const partial = await getJson<AnnotationDoc>(store, keys[0]);
  assert.equal(partial?.complete, false);
  assert.equal(Object.keys(partial?.items ?? {}).length, 12);
  assert.equal(await getUsedToday(store, "__shared__", "annotate"), 1);
});

test("SSE contract:checkpoint 后剧本与缓存被硬删，后续普通失败仍退款且不复活 partial", async (t) => {
  const longScript = dialogueScript("checkpoint-delete-race");
  let checkpointStored!: () => void;
  const checkpointStoredPromise = new Promise<void>((resolve) => {
    checkpointStored = resolve;
  });
  class DeleteRaceStore extends CountingAnnotationStore {
    override async put(key: string, value: string): Promise<void> {
      await super.put(key, value);
      if (key.startsWith(`ann:${longScript.id}:`)) checkpointStored();
    }
  }
  const store = new DeleteRaceStore();
  const appConfig = config({
    DAILY_ANNOTATE_LIMIT: "1",
    CHUNK_SIZE: "20",
    ANNOTATION_STARTER_CHUNK_SIZE: "20",
    ANNOTATION_FOLLOWUP_CHUNK_SIZE: "20",
    ANNOTATION_PREFETCH_CONCURRENCY: "1",
  });
  await putJson(store, `script:${longScript.id}`, longScript);

  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  let upstreamReady!: () => void;
  const upstreamReadyPromise = new Promise<void>((resolve) => {
    upstreamReady = resolve;
  });
  let upstreamCalls = 0;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      if (++upstreamCalls > 1) {
        controller.close(); // 补请求也断流，仍须走删除后的退款与禁止回写边界。
        return;
      }
      upstream = controller;
      upstreamReady();
    },
  }), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }));
  const app = createApp({ store, config: appConfig });
  const response = await app.request(`/api/annotations/${longScript.id}`, {
    method: "POST",
    headers: {
      ...readerHeaders,
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ force: false }),
  });
  const wirePromise = response.text();
  await Promise.race([
    upstreamReadyPromise,
    delay(500, undefined, { ref: false }).then(() => {
      throw new Error("upstream did not start");
    }),
  ]);
  const firstTwelve = JSON.stringify(Array.from({ length: 12 }, (_, index) => ({
    index,
    performance: `演${index}`,
    scene: `景${index}`,
    subtext: `心${index}`,
  })));
  upstream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
    choices: [{ delta: { content: firstTwelve }, finish_reason: null }],
  })}\n\n`));
  await Promise.race([
    checkpointStoredPromise,
    delay(500, undefined, { ref: false }).then(() => {
      throw new Error("checkpoint was not persisted");
    }),
  ]);

  await store.delete(`script:${longScript.id}`);
  for (const key of await store.list(`ann:${longScript.id}:`)) await store.delete(key);
  upstream.close(); // 无终态 EOF，触发普通上游错误，且没有新 item。
  const wire = await wirePromise;

  assert.equal(upstreamCalls, 2, "断流恢复最多补一次");
  assert.equal((wire.match(/event: item/g) ?? []).length, 12);
  assert.match(wire, /event: error\ndata: \{"message":"标注中断\(已退还配额\):/);
  assert.deepEqual(await store.list(`ann:${longScript.id}:`), [], "失败收尾不得复活已删 partial");
  assert.equal(await getUsedToday(store, "__shared__", "annotate"), 0);
  assert.equal(store.annotationSnapshots.length, 1, "只应记录删除前的 checkpoint 写入");
});

test("SSE contract:不支持的上传文件以 error 帧终止", async () => {
  const store = new MemoryStore();
  const app = createApp({ store, config: config() });
  const form = new FormData();
  form.set("file", new File(["data"], "script.exe"));
  const response = await app.request("/api/import-file", {
    method: "POST",
    headers: { ...readerHeaders, accept: "text/event-stream" },
    body: form,
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const wire = await response.text();
  assert.match(wire, /^event: stage\ndata: \{"message":"正在读取文件…"\}\n\nevent: error\ndata: \{"message":"[^"]+"\}\n\n$/);
  assert.equal(wire.includes("event: done"), false);
  assert.match(wire, /\n\n$/);
});
