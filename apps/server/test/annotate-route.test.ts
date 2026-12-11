import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "vite-plus/test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import {
  annotationCacheIdentity,
  annotationCacheKey,
  persistAnnotationCache,
} from "../src/core/annotation-cache.ts";
import { ANNOTATION_PIPELINE_VERSION } from "../src/core/annotator.ts";
import { PROMPT_VERSION } from "../src/core/prompt.ts";
import { ingestPage } from "../src/core/script-service.ts";
import { createSession, createUser } from "../src/core/users.ts";
import { FsStore } from "../src/storage/fs-store.ts";

interface ControlledLlmServer {
  baseUrl: string;
  waitStarted: () => Promise<void>;
  sendItem: (index: number, performance: string) => void;
  finish: () => void;
  close: () => Promise<void>;
}

async function startControlledAnnotateLlm(): Promise<ControlledLlmServer> {
  let started = Promise.withResolvers<void>();
  let activeRes: import("node:http").ServerResponse | null = null;
  let itemCount = 0;

  const writeDelta = (content: string) => {
    activeRes?.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  };

  const server = createServer((req, res) => {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    activeRes = res;
    itemCount = 0;
    writeDelta('{"annotations":[');
    started.resolve();
    res.on("close", () => {
      if (activeRes === res) activeRes = null;
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    waitStarted: () => started.promise,
    sendItem(index: number, performance: string) {
      const prefix = itemCount > 0 ? "," : "";
      itemCount += 1;
      writeDelta(
        `${prefix}${JSON.stringify({
          index,
          performance,
          scene: "",
          subtext: "",
          voice: "平稳开口。",
          phrasing: `第${index + 1}句。`,
          entry: "follow",
          intensity: 2,
          distance: "normal",
        })}`,
      );
    },
    finish() {
      if (!activeRes) return;
      writeDelta("]}");
      activeRes.end(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
      activeRes = null;
      started = Promise.withResolvers<void>();
    },
    async close() {
      activeRes?.end();
      activeRes = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function parseSseFrames(raw: string): Array<{ event: string; data: string }> {
  return raw
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      let event = "message";
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) {
          const v = line.slice(5);
          dataLines.push(v.startsWith(" ") ? v.slice(1) : v);
        }
      }
      return { event, data: dataLines.join("\n") };
    });
}

async function readNextSseFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: { buf: string; decoder: TextDecoder },
): Promise<{ event: string; data: string } | null> {
  for (;;) {
    const match = /\r?\n\r?\n/.exec(state.buf);
    if (match) {
      const frame = state.buf.slice(0, match.index);
      state.buf = state.buf.slice(match.index + match[0].length);
      const parsed = parseSseFrames(frame)[0];
      if (parsed) return parsed;
      continue;
    }
    const { done, value } = await reader.read();
    if (done) {
      state.buf += state.decoder.decode();
      const tail = state.buf.trim();
      state.buf = "";
      return tail ? (parseSseFrames(tail)[0] ?? null) : null;
    }
    state.buf += state.decoder.decode(value, { stream: true });
  }
}

async function setupFixture(t: TestContext) {
  const llm = await startControlledAnnotateLlm();
  const dir = await mkdtemp(join(tmpdir(), "pia-ann-route-"));
  t.onTestFinished(async () => {
    await llm.close();
    await rm(dir, { recursive: true, force: true });
  });
  const store = new FsStore(dir);
  const user = await createUser(store, {
    name: "测试员",
    password: "test-password",
    dailyLimit: null,
    isAdmin: true,
  });
  assert.ok(!("error" in user));
  const token = await createSession(store, user.slug);
  const script = await ingestPage(store, {
    id: "ann-rt-1",
    source: "upload",
    fullHtml:
      `<title>重标测试本</title><div class="xj-article">` +
      `<p class="xj-paragraph" type="conversation" label="甲">甲：第一句。</p>` +
      `<p class="xj-paragraph" type="conversation" label="乙">乙：第二句。</p>` +
      `</div>`,
  });
  const [p0, p1] = script.paragraphs.filter((p) => p.type === "dialogue");
  assert.ok(p0 && p1);

  const identity = await annotationCacheIdentity(script);
  const key = await annotationCacheKey(script.id, identity);
  await persistAnnotationCache(
    store,
    key,
    {
      scriptId: script.id,
      contentHash: script.contentHash,
      promptVersion: PROMPT_VERSION,
      model: "old-model",
      configFingerprint: `openai|chat|${llm.baseUrl}|old-model|reasoning:high|pipeline:${ANNOTATION_PIPELINE_VERSION}`,
      generatedAt: "2026-12-10T00:00:00.000Z",
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      items: {
        [p0.id]: { performance: "旧演0", scene: "", subtext: "" },
        [p1.id]: { performance: "旧演1", scene: "", subtext: "" },
      },
      skipped: [],
      complete: true,
    },
    { force: false, aborted: false, outcome: "completed" },
  );

  const config = loadConfig({
    DATA_DIR: dir,
    ANNOTATE_PROVIDER: "openai",
    OPENAI_COMPAT_BASE_URL: llm.baseUrl,
    OPENAI_COMPAT_API_KEY: "test-key",
    OPENAI_COMPAT_FORMAT: "chat",
    ANNOTATE_MODEL: "test-model",
  });
  const app = createApp({ store, config });
  const headers = { authorization: `Bearer ${token}` };
  return { app, headers, llm, script, p0, p1 };
}

interface AnnotationStatusPayload {
  items: Record<string, { performance: string }>;
  complete: boolean;
  running?: {
    force: boolean;
    progress: { done: number; total: number } | null;
    items: Record<string, { performance: string }>;
    canCancel: boolean;
  };
}

test("重新标注 SSE 带防缓冲头与首帧 ping，且 GET 状态接口实时返回已生成新条目", async (t) => {
  const { app, headers, llm, script, p0, p1 } = await setupFixture(t);

  const postRes = await app.request(`/api/annotations/${script.id}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ force: true }),
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.headers.get("x-accel-buffering"), "no");
  assert.equal(postRes.headers.get("cache-control"), "no-cache, no-transform");

  const postReader = postRes.body!.getReader();
  const postState = { buf: "", decoder: new TextDecoder() };
  const firstFrame = await readNextSseFrame(postReader, postState);
  assert.equal(firstFrame?.event, "ping");

  await llm.waitStarted();

  // done === 0：磁盘保留旧标注，running.items 为空对象，且不缓存响应
  const getZero = await app.request(`/api/annotations/${script.id}`, { headers });
  assert.equal(getZero.status, 200);
  assert.equal(getZero.headers.get("cache-control"), "no-store");
  const zeroBody = (await getZero.json()) as AnnotationStatusPayload;
  assert.equal(zeroBody.items[p0.id].performance, "旧演0");
  assert.equal(zeroBody.running?.force, true);
  assert.deepEqual(zeroBody.running?.items, {});

  // 产出第一条新标注后，断开原 POST 连接，验证 GET 状态与 /stream 都能立刻看到新条目
  llm.sendItem(p0.index, "新演0");
  let sawItem0 = false;
  while (!sawItem0) {
    const frame = await readNextSseFrame(postReader, postState);
    assert.ok(frame);
    if (frame.event === "item") {
      const payload = JSON.parse(frame.data);
      if (payload.id === p0.id) {
        assert.equal(payload.item.performance, "新演0");
        sawItem0 = true;
      }
    }
  }
  await postReader.cancel();

  const getMid = await app.request(`/api/annotations/${script.id}`, { headers });
  assert.equal(getMid.status, 200);
  const midBody = (await getMid.json()) as AnnotationStatusPayload;
  assert.equal(midBody.items[p0.id].performance, "旧演0", "磁盘旧标注在未完成前仍保持原样");
  assert.equal(midBody.running?.force, true);
  assert.equal(midBody.running?.progress?.done, 1);
  assert.equal(midBody.running?.items[p0.id].performance, "新演0", "running.items 应带出内存中已生成的新条目");
  assert.equal(midBody.running?.items[p1.id], undefined);

  const watchRes = await app.request(`/api/annotations/${script.id}/stream`, { headers });
  assert.equal(watchRes.status, 200);
  assert.equal(watchRes.headers.get("x-accel-buffering"), "no");
  assert.equal(watchRes.headers.get("cache-control"), "no-cache, no-transform");
  const watchReader = watchRes.body!.getReader();
  const watchState = { buf: "", decoder: new TextDecoder() };
  const snapshotFrame = await readNextSseFrame(watchReader, watchState);
  assert.equal(snapshotFrame?.event, "snapshot");
  const snapshot = JSON.parse(snapshotFrame!.data);
  assert.equal(snapshot.force, true);
  assert.equal(snapshot.items[p0.id].performance, "新演0");

  llm.sendItem(p1.index, "新演1");
  llm.finish();

  let donePayload: { doc: { items: Record<string, { performance: string }> } } | null = null;
  for (;;) {
    const frame = await readNextSseFrame(watchReader, watchState);
    if (!frame) break;
    if (frame.event === "done") donePayload = JSON.parse(frame.data);
  }
  assert.ok(donePayload);
  assert.equal(donePayload.doc.items[p0.id].performance, "新演0");
  assert.equal(donePayload.doc.items[p1.id].performance, "新演1");

  const getAfter = await app.request(`/api/annotations/${script.id}`, { headers });
  const afterBody = (await getAfter.json()) as AnnotationStatusPayload;
  assert.equal(afterBody.running, undefined);
  assert.equal(afterBody.items[p0.id].performance, "新演0");
  assert.equal(afterBody.items[p1.id].performance, "新演1");
});

test("重新标注中途暂停后保留磁盘旧标注", async (t) => {
  const { app, headers, llm, script, p0, p1 } = await setupFixture(t);

  const postRes = await app.request(`/api/annotations/${script.id}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ force: true }),
  });
  const reader = postRes.body!.getReader();
  const state = { buf: "", decoder: new TextDecoder() };

  await llm.waitStarted();
  llm.sendItem(p0.index, "中途新演0");

  const cancelRes = await app.request(`/api/annotations/${script.id}/cancel`, {
    method: "POST",
    headers,
  });
  assert.equal(cancelRes.status, 200);

  let sawCancelled = false;
  for (;;) {
    const frame = await readNextSseFrame(reader, state);
    if (!frame) break;
    if (frame.event === "cancelled") sawCancelled = true;
  }
  assert.equal(sawCancelled, true);

  const getAfter = await app.request(`/api/annotations/${script.id}`, { headers });
  const afterBody = (await getAfter.json()) as AnnotationStatusPayload;
  assert.equal(afterBody.running, undefined);
  assert.equal(afterBody.items[p0.id].performance, "旧演0");
  assert.equal(afterBody.items[p1.id].performance, "旧演1");
});
