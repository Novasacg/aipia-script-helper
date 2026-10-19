import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { getUsedToday } from "../src/core/quota.ts";
import { getJson, putJson, type KVStore } from "../src/storage/types.ts";
import type { AnnotationDoc, ScriptDoc } from "../src/types.ts";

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

const config = (): AppConfig => loadConfig({
  ACCESS_TOKEN: "reader-token",
  ANNOTATE_PROVIDER: "openai",
  OPENAI_COMPAT_BASE_URL: "https://api.example.com/v1",
  OPENAI_COMPAT_FORMAT: "chat",
  OPENAI_COMPAT_API_KEY: "test-key",
  ANNOTATE_MODEL: "test-model",
  DAILY_ANNOTATE_LIMIT: "5",
  CHUNK_SIZE: "20",
  ANNOTATION_STARTER_CHUNK_SIZE: "20",
  ANNOTATION_FOLLOWUP_CHUNK_SIZE: "20",
  ANNOTATION_PREFETCH_CONCURRENCY: "1",
});

const owner = { authorization: "Bearer reader-token" };
const other = { authorization: "Bearer pia-s-other-user" };
const sse = { accept: "text/event-stream", "content-type": "application/json" };

const script = (id: string): ScriptDoc => ({
  id,
  url: `https://internal.example/${id}`,
  title: "后台任务测试本",
  description: "",
  source: "upload",
  fetchedAt: "2026-10-01T00:00:00.000Z",
  parserVersion: PARSER_VERSION,
  contentHash: `${id}-hash`,
  maybeTruncated: false,
  roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: 20 }],
  paragraphs: Array.from({ length: 20 }, (_, index) => ({
    id: `line-${index}`,
    index,
    type: "dialogue" as const,
    role: "甲",
    text: `第 ${index} 句`,
  })),
});

const item = (index: number) => ({ index, performance: `演${index}`, scene: `景${index}`, subtext: `心${index}` });
const delta = (content: string) =>
  new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);
const finish = () => new TextEncoder().encode([
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}`,
  "data: [DONE]",
  "",
].join("\n\n"));

/** 上游模型流由测试手动推进;记录调用次数,确认旁观者不会再发起一次生成 */
function mockUpstream(t: TestContext) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const calls = { count: 0 };
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    calls.count += 1;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        started();
      },
    });
    init?.signal?.addEventListener("abort", () => {
      try {
        controller.error(init.signal?.reason ?? new Error("aborted"));
      } catch {
        // 已关闭
      }
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  return {
    calls,
    ready,
    push: (content: string) => controller.enqueue(delta(content)),
    complete: () => {
      controller.enqueue(finish());
      controller.close();
    },
  };
}

/** 读 SSE 直到出现目标文本;返回已读到的全部内容和 reader(可继续读或取消) */
async function readUntil(response: Response, needle: string, timeoutMs = 2000) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let wire = "";
  const deadline = Date.now() + timeoutMs;
  while (!wire.includes(needle)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`没等到 ${needle},已收到:${wire}`);
    const chunk = await Promise.race([
      reader.read(),
      delay(remaining).then(() => ({ done: true, value: undefined })),
    ]);
    if (chunk.done) break;
    wire += decoder.decode(chunk.value, { stream: true });
  }
  return { wire, reader, decoder };
}

async function readRest(reader: ReadableStreamDefaultReader<Uint8Array>, decoder: TextDecoder) {
  let wire = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return wire;
    wire += decoder.decode(value, { stream: true });
  }
}

async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("等待超时");
    await delay(10);
  }
}

async function annotationDocs(store: KVStore, id: string): Promise<AnnotationDoc[]> {
  const docs = await Promise.all((await store.list(`ann:${id}:`)).map((key) => getJson<AnnotationDoc>(store, key)));
  return docs.filter((doc): doc is AnnotationDoc => Boolean(doc));
}

async function seedOtherUser(store: KVStore) {
  await putJson(store, "user:other", {
    slug: "other",
    name: "旁观者",
    passwordHash: "unused",
    salt: "00",
    dailyLimit: null,
    analysisLimit: null,
    uploadLimit: null,
    enabled: true,
    isAdmin: false,
    createdAt: "2026-10-01T00:00:00.000Z",
  });
  await putJson(store, "session:pia-s-other-user", {
    slug: "other",
    createdAt: "2026-10-01T00:00:00.000Z",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
}

for (const format of ["chat", "responses"] as const) {
test(`${format}:上游流中途断开后只补缺失台词，后台任务完成且只扣一次配额`, async (t) => {
  const store = new MemoryStore();
  const doc = script("bg-upstream-recover");
  await putJson(store, `script:${doc.id}`, doc);
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    bodies.push(String(init?.body));
    const first = bodies.length === 1;
    const annotations = Array.from({ length: first ? 8 : 12 }, (_, i) => item(i + (first ? 0 : 8)));
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        if (format === "chat") {
          controller.enqueue(delta(JSON.stringify({ annotations })));
          if (!first) controller.enqueue(finish());
        } else {
          const frame = (payload: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
          controller.enqueue(frame({ type: "response.output_text.delta", delta: JSON.stringify({ annotations }) }));
          if (!first) controller.enqueue(frame({ type: "response.completed", response: { status: "completed" } }));
        }
        controller.close(); // 第一次 EOF 没有 finish_reason。
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const app = createApp({ store, config: { ...config(), openaiCompatFormat: format } });
  const response = await app.request(`/api/annotations/${doc.id}`, {
    method: "POST", headers: { ...owner, ...sse }, body: "{}",
  });
  const wire = await response.text();
  assert.match(wire, /event: done/);
  assert.doesNotMatch(wire, /event: error/);
  assert.equal((wire.match(/event: item/g) ?? []).length, 20);
  assert.equal(bodies.length, 2);
  const retryBody = JSON.parse(bodies[1]);
  const retryInstruction = (retryBody.messages ?? retryBody.input)[1].content.split("</script_text>").at(-1);
  assert.doesNotMatch(retryInstruction, /#0\b/);
  assert.match(retryInstruction, /#8\b/);
  const cached = await annotationDocs(store, doc.id);
  assert.equal(cached[0].complete, true);
  assert.equal(Object.keys(cached[0].items).length, 20);
  assert.equal(await getUsedToday(store, "__shared__", "annotate"), 1);
});
}

test("刷新/断开连接不打断标注:任务在后台跑完并存成完整缓存", async (t) => {
  const store = new MemoryStore();
  const doc = script("bg-disconnect");
  await putJson(store, `script:${doc.id}`, doc);
  const upstream = mockUpstream(t);
  const app = createApp({ store, config: config() });

  const response = await app.request(`/api/annotations/${doc.id}`, {
    method: "POST",
    headers: { ...owner, ...sse },
    body: JSON.stringify({ force: false }),
  });
  await upstream.ready;
  upstream.push(`[${JSON.stringify(item(0))},`);
  const { reader } = await readUntil(response, "event: item");
  await reader.cancel(); // 模拟刷新页面

  upstream.push(Array.from({ length: 19 }, (_, i) => JSON.stringify(item(i + 1))).join(",") + "]");
  upstream.complete();

  const finished = await waitFor(async () => (await annotationDocs(store, doc.id)).find((d) => d.complete !== false));
  assert.equal(Object.keys(finished.items).length, 20, "断开后剩余条目仍应全部生成并落盘");
  assert.equal(await getUsedToday(store, "__shared__", "annotate"), 1);
  assert.equal(upstream.calls.count, 1);
});

test("任务进行中:GET 带进度,另一个用户只旁观(收到快照、不扣配额、不能暂停)", async (t) => {
  const store = new MemoryStore();
  const doc = script("bg-attach");
  await putJson(store, `script:${doc.id}`, doc);
  await seedOtherUser(store);
  const upstream = mockUpstream(t);
  const app = createApp({ store, config: config() });

  const first = await app.request(`/api/annotations/${doc.id}`, {
    method: "POST",
    headers: { ...owner, ...sse },
    body: JSON.stringify({ force: false }),
  });
  await upstream.ready;
  upstream.push(`[${JSON.stringify(item(0))},${JSON.stringify(item(1))},`);
  const ownerStream = await readUntil(first, '"id":"line-1"');

  const status = await app.request(`/api/annotations/${doc.id}`, { headers: owner });
  assert.equal(status.status, 200);
  const statusJson = await status.json() as { complete: boolean; running?: { canCancel: boolean; progress: { done: number } } };
  assert.equal(statusJson.complete, false);
  assert.equal(statusJson.running?.canCancel, true);
  assert.equal(statusJson.running?.progress.done, 2);

  const watcher = await app.request(`/api/annotations/${doc.id}`, {
    method: "POST",
    headers: { ...other, ...sse },
    body: JSON.stringify({ force: false }),
  });
  const watched = await readUntil(watcher, "event: snapshot");
  assert.match(watched.wire, /"line-1"/, "快照应包含已生成的条目");
  assert.match(watched.wire, /"canCancel":false/);

  const denied = await app.request(`/api/annotations/${doc.id}/cancel`, { method: "POST", headers: other });
  assert.equal(denied.status, 409, "旁观者不能暂停别人发起的标注");

  upstream.push(Array.from({ length: 18 }, (_, i) => JSON.stringify(item(i + 2))).join(",") + "]");
  upstream.complete();
  const ownerRest = await readRest(ownerStream.reader, ownerStream.decoder);
  const watcherRest = await readRest(watched.reader, watched.decoder);
  assert.match(ownerRest, /event: done/);
  assert.match(watcherRest, /event: done/, "旁观者也收到完成事件");
  assert.equal(upstream.calls.count, 1, "旁观不得再发起一次生成");
  assert.equal(await getUsedToday(store, "__shared__", "annotate"), 1);
  assert.equal(await getUsedToday(store, "other", "annotate"), 0);
});

test("发起人显式暂停:保存可续标进度、不退款,之后可从断点继续", async (t) => {
  const store = new MemoryStore();
  const doc = script("bg-cancel");
  await putJson(store, `script:${doc.id}`, doc);
  const upstream = mockUpstream(t);
  const app = createApp({ store, config: config() });

  const response = await app.request(`/api/annotations/${doc.id}`, {
    method: "POST",
    headers: { ...owner, ...sse },
    body: JSON.stringify({ force: false }),
  });
  await upstream.ready;
  upstream.push(`[${[0, 1, 2].map((i) => JSON.stringify(item(i))).join(",")},`);
  const stream = await readUntil(response, '"id":"line-2"');

  const cancel = await app.request(`/api/annotations/${doc.id}/cancel`, { method: "POST", headers: owner });
  assert.equal(cancel.status, 200);
  const rest = await readRest(stream.reader, stream.decoder);
  assert.match(rest, /event: cancelled\ndata: \{"message":"已暂停,可随时继续标注","saved":true,"refunded":false\}/);

  const [partial] = await annotationDocs(store, doc.id);
  assert.equal(partial.complete, false);
  assert.equal(Object.keys(partial.items).length, 3);
  assert.equal(await getUsedToday(store, "__shared__", "annotate"), 1, "已保存进度时不退款");

  const after = await app.request(`/api/annotations/${doc.id}`, { headers: owner });
  const afterJson = await after.json() as { running?: unknown; complete: boolean };
  assert.equal(afterJson.complete, false);
  assert.equal(afterJson.running, undefined, "暂停后不再显示进行中");
});

test("还没生成任何条目就暂停:退还配额、不留进度", async (t) => {
  const store = new MemoryStore();
  const doc = script("bg-cancel-early");
  await putJson(store, `script:${doc.id}`, doc);
  const upstream = mockUpstream(t);
  const app = createApp({ store, config: config() });

  const response = await app.request(`/api/annotations/${doc.id}`, {
    method: "POST",
    headers: { ...owner, ...sse },
    body: JSON.stringify({ force: false }),
  });
  await upstream.ready;
  const cancel = await app.request(`/api/annotations/${doc.id}/cancel`, { method: "POST", headers: owner });
  assert.equal(cancel.status, 200);
  const wire = await response.text();
  assert.match(wire, /event: cancelled\ndata: \{"message":"已取消标注\(已退还配额\)","saved":false,"refunded":true\}/);
  assert.deepEqual(await annotationDocs(store, doc.id), []);
  assert.equal(await getUsedToday(store, "__shared__", "annotate"), 0);
});

test("接回接口:没有进行中的任务时返回当前缓存状态,不发起生成", async (t) => {
  const store = new MemoryStore();
  const doc = script("bg-idle");
  await putJson(store, `script:${doc.id}`, doc);
  const upstream = mockUpstream(t);
  const app = createApp({ store, config: config() });

  const response = await app.request(`/api/annotations/${doc.id}/stream`, { headers: { ...owner, accept: "text/event-stream" } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), `event: idle\ndata: {"doc":null}\n\n`);
  assert.equal(upstream.calls.count, 0);
  const cancel = await app.request(`/api/annotations/${doc.id}/cancel`, { method: "POST", headers: owner });
  assert.equal(cancel.status, 404);
});
