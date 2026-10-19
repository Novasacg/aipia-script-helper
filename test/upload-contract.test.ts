import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { sha256Hex } from "../src/core/hash.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { getUsedToday } from "../src/core/quota.ts";
import {
  deleteScript,
  ingestUploadAtGeneration,
  loadScript,
  UploadCanonicalPersistedError,
} from "../src/core/script-service.ts";
import {
  captureScriptGeneration,
  ScriptUnavailableError,
} from "../src/core/script-lifecycle.ts";
import {
  MAX_UPLOAD_STRUCTURE_CHUNKS,
  MAX_UPLOAD_TEXT_CHARS,
  runUpload,
  UploadServiceError,
} from "../src/core/upload-service.ts";
import { getJson, putJson, type KVStore } from "../src/storage/types.ts";
import type { ArticleRecord, ScriptDoc } from "../src/types.ts";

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

class FailingRefundStore extends MemoryStore {
  refundPutAttempts = 0;

  async put(key: string, value: string): Promise<void> {
    if (key.startsWith("quota:__shared__:upload:")) {
      const quota = JSON.parse(value) as { used?: number };
      if (quota.used === 0) {
        this.refundPutAttempts += 1;
        throw new Error("injected refund put failure");
      }
    }
    await super.put(key, value);
  }
}

class FailFirstScriptPutStore extends MemoryStore {
  private failScriptPut = true;

  async put(key: string, value: string): Promise<void> {
    if (this.failScriptPut && key.startsWith("script:")) {
      this.failScriptPut = false;
      throw new Error("injected script put failure");
    }
    await super.put(key, value);
  }
}

class GateLibraryReadAfterCanonicalStore extends MemoryStore {
  private canonicalCommitted = false;
  private gateConsumed = false;
  private markLibraryReadStarted!: () => void;
  private releaseLibraryRead!: () => void;
  readonly libraryReadStarted = new Promise<void>((resolve) => {
    this.markLibraryReadStarted = resolve;
  });
  private readonly libraryReadReleased = new Promise<void>((resolve) => {
    this.releaseLibraryRead = resolve;
  });

  release(): void {
    this.releaseLibraryRead();
  }

  async get(key: string): Promise<string | null> {
    if (this.canonicalCommitted && !this.gateConsumed && key.startsWith("script:")) {
      this.gateConsumed = true;
      this.markLibraryReadStarted();
      await this.libraryReadReleased;
    }
    return super.get(key);
  }

  async put(key: string, value: string): Promise<void> {
    await super.put(key, value);
    if (key.startsWith("script:")) this.canonicalCommitted = true;
  }
}

const ACCESS_TOKEN = "upload-contract-token";
const TEXT = "甲：你好，今天开始排练。\n旁白：灯光缓缓亮起。\n乙：我已经准备好了。";
const IDENTITY = { slug: "__shared__", isAdmin: false, uploadLimit: null };

function config(): AppConfig {
  return loadConfig({
    ACCESS_TOKEN,
    ANNOTATE_PROVIDER: "openai",
    OPENAI_COMPAT_BASE_URL: "https://upload-llm.example.test/v1",
    OPENAI_COMPAT_FORMAT: "chat",
    OPENAI_COMPAT_API_KEY: "upload-test-key",
    ANNOTATE_MODEL: "upload-test-model",
    DAILY_UPLOAD_LIMIT: "1",
  });
}

interface LlmCall {
  url: string;
  body: Record<string, unknown>;
}

function chatWire(text: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 4 },
    })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
}

function mockLlm(t: TestContext, outputs: string[]): LlmCall[] {
  const calls: LlmCall[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const output = outputs.shift();
    calls.push({
      url: input instanceof Request ? input.url : String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    // 额外请求直接用不可重试/回退的 400 失败。
    if (output === undefined) return new Response("unexpected extra request", { status: 400 });
    return new Response(chatWire(output), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  return calls;
}

interface GatedLlm {
  calls: LlmCall[];
  started: Promise<void>;
  release(): void;
}

function mockGatedLlm(t: TestContext, outputs: string[]): GatedLlm {
  const calls: LlmCall[] = [];
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const index = calls.length;
    calls.push({
      url: input instanceof Request ? input.url : String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    markStarted();
    await released;
    const output = outputs[index];
    if (output === undefined) return new Response("unexpected extra request", { status: 400 });
    return new Response(chatWire(output), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  return { calls, started, release };
}

function withTimeout<T>(promise: Promise<T>, message: string, ms = 500): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface SseFrame {
  event: string;
  data: Record<string, unknown>;
}

function parseSse(wire: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of wire.split("\n\n")) {
    if (!block.trim()) continue;
    let event = "";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice("event:".length).trim();
      if (line.startsWith("data:")) data.push(line.slice("data:".length).trimStart());
    }
    if (event && event !== "ping") {
      frames.push({ event, data: JSON.parse(data.join("\n")) as Record<string, unknown> });
    }
  }
  return frames;
}

async function upload(app: ReturnType<typeof createApp>, filename: string): Promise<SseFrame[]> {
  const form = new FormData();
  form.set("file", new File([TEXT], filename, { type: "text/plain" }));
  const response = await app.request("/api/import-file", {
    method: "POST",
    headers: {
      authorization: `Bearer ${ACCESS_TOKEN}`,
      accept: "text/event-stream",
    },
    body: form,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  return parseSse(await response.text());
}

async function assertNoUploadedArtifacts(store: KVStore): Promise<void> {
  assert.deepEqual(await store.list("article:"), []);
  assert.deepEqual(await store.list("script:"), []);
  assert.deepEqual(await store.list("lib:__shared__:"), []);
}

function structured(role: string, text: string): string {
  return JSON.stringify({ paragraphs: [{ role, text }] });
}

function uploadPage(id: string, title: string, text: string) {
  return {
    id,
    url: "",
    source: "upload" as const,
    fullHtml: `<!doctype html><html><head><title>${title}</title></head><body><div class="xj-article"><p class="xj-paragraph" type="conversation" label="甲">${text}</p></div></body></html>`,
  };
}

test("upload generation:删除使旧 token 失效，新 token 仍可 create-if-absent 入库", async () => {
  const store = new MemoryStore();
  const id = "up-generation-token-contract";
  const oldGeneration = await captureScriptGeneration(store, id);

  await deleteScript(store, id);
  await assert.rejects(
    ingestUploadAtGeneration(store, oldGeneration, uploadPage(id, "旧代", "旧代输出。")),
    ScriptUnavailableError,
  );
  await assertNoUploadedArtifacts(store);

  const newGeneration = await captureScriptGeneration(store, id);
  const ingested = await ingestUploadAtGeneration(
    store,
    newGeneration,
    uploadPage(id, "新代 canonical", "新代输出。"),
  );

  assert.equal(ingested.created, true);
  assert.equal(ingested.doc.id, id);
  assert.equal(ingested.doc.title, "新代 canonical");
  assert.equal(ingested.doc.paragraphs[0]?.text, "新代输出。");
  assert.deepEqual(await store.list("article:"), [`article:${id}`]);
  assert.deepEqual(await store.list("script:"), [`script:${id}`]);
});

const tooLargeCases = [
  {
    name: `超过 ${MAX_UPLOAD_TEXT_CHARS} 字`,
    text: "x".repeat(MAX_UPLOAD_TEXT_CHARS + 1),
  },
  {
    name: `超过 ${MAX_UPLOAD_STRUCTURE_CHUNKS} 个整理块`,
    text: Array.from({ length: MAX_UPLOAD_STRUCTURE_CHUNKS * 100 + 1 }, () => "x").join("\n"),
  },
];

for (const scenario of tooLargeCases) {
  test(`upload contract:${scenario.name}在 LLM、配额和落库前拒绝`, async (t) => {
    const store = new MemoryStore();
    const calls = mockLlm(t, []);

    await assert.rejects(
      runUpload({
        store,
        config: config(),
        filename: "too-large.txt",
        text: scenario.text,
        identity: IDENTITY,
      }),
      (error: unknown) => {
        assert.ok(error instanceof UploadServiceError);
        assert.equal(error.code, "input-too-large");
        assert.match(error.message, /文件内容过长/);
        return true;
      },
    );

    assert.equal(calls.length, 0);
    assert.deepEqual(await store.list("quota:"), []);
    await assertNoUploadedArtifacts(store);
  });
}

test("upload contract:txt 结构化成功后按序 SSE，入库、加书架并扣配额", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const structured = JSON.stringify({
    paragraphs: [
      { role: "甲", text: "你好。" },
      { role: null, text: "灯光缓缓亮起。" },
      { role: "乙", text: "我已经准备好了。" },
    ],
  });
  const calls = mockLlm(t, [structured]);
  const app = createApp({ store, config: config() });

  const frames = await upload(app, "上传契约.txt");
  const id = `up-${(await sha256Hex(TEXT)).slice(0, 12)}`;

  assert.deepEqual(frames, [
    { event: "stage", data: { message: "正在读取文件…" } },
    { event: "stage", data: { message: "审核通过,开始 AI 整理…" } },
    { event: "progress", data: { done: 0, total: 1 } },
    { event: "progress", data: { done: 1, total: 1 } },
    {
      event: "done",
      data: {
        id,
        title: "上传契约",
        paragraphCount: 3,
        dialogueCount: 2,
        roles: ["甲", "乙"],
      },
    },
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://upload-llm.example.test/v1/chat/completions");

  const article = await getJson<ArticleRecord>(store, `article:${id}`);
  const script = await getJson<ScriptDoc>(store, `script:${id}`);
  assert.equal(article?.id, id);
  assert.equal(article?.title, "上传契约");
  assert.equal(article?.source, "upload");
  assert.equal(script?.id, id);
  assert.equal(script?.source, "upload");
  assert.equal(script?.paragraphs.length, 3);
  assert.deepEqual(script?.roles.map((role) => role.name), ["甲", "乙"]);
  const libraryEntry = await getJson<{ id: string; addedAt: string }>(store, `lib:__shared__:${id}`);
  assert.equal(libraryEntry?.id, id);
  assert.match(libraryEntry?.addedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
});

test("upload contract:结构化失败退配额，且不落 script/library", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const calls = mockLlm(t, ["not-json"]);
  const app = createApp({ store, config: config() });

  const frames = await upload(app, "结构失败.txt");

  assert.deepEqual(frames.map((frame) => frame.event), ["stage", "stage", "progress", "error"]);
  assert.deepEqual(frames[2]?.data, { done: 0, total: 1 });
  assert.match(String(frames[3]?.data.message), /^AI 整理失败:AI 整理输出格式不合规/);
  assert.equal(calls.length, 1);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 0);
  await assertNoUploadedArtifacts(store);
});

test("upload contract:审核拦截退配额，且不调用结构化或落库", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: true });
  const blocked = JSON.stringify({
    verdict: "block",
    category: "测试禁止类别",
    reason: "命中测试规则",
  });
  const calls = mockLlm(t, [blocked]);
  const app = createApp({ store, config: config() });

  const frames = await upload(app, "审核拦截.txt");

  assert.deepEqual(frames.map((frame) => frame.event), ["stage", "stage", "error"]);
  assert.deepEqual(frames[0]?.data, { message: "正在读取文件…" });
  assert.match(String(frames[1]?.data.message), /^已提取 \d+ 字,正在审核内容…$/);
  assert.match(
    String(frames[2]?.data.message),
    /^内容审核未通过,已拒绝导入。类别:测试禁止类别;依据:命中测试规则。/,
  );
  assert.equal(calls.length, 1, "拦截后不得再发起结构化请求");
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 0);
  await assertNoUploadedArtifacts(store);
});

test("upload contract:审核返回无效 JSON 显示审核未完成，退配额且不结构化", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: true });
  const calls = mockLlm(t, ["not-json"]);
  const app = createApp({ store, config: config() });

  const frames = await upload(app, "审核异常.txt");

  assert.deepEqual(frames.map((frame) => frame.event), ["stage", "stage", "error"]);
  assert.equal(frames[2]?.data.message, "内容审核未完成(请重试)");
  assert.doesNotMatch(String(frames[2]?.data.message), /审核未通过|类别:|违禁/);
  assert.equal(calls.length, 1, "审核未完成后不得再发起结构化请求");
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 0);
  await assertNoUploadedArtifacts(store);
});

test("upload contract:退配额写失败不覆盖原始结构错误，且只有一个终态", async (t) => {
  const store = new FailingRefundStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  t.mock.method(console, "error", () => undefined);
  const calls = mockLlm(t, ["not-json"]);
  const app = createApp({ store, config: config() });

  const frames = await upload(app, "退款失败.txt");
  const terminalFrames = frames.filter((frame) => frame.event === "done" || frame.event === "error");

  assert.deepEqual(frames.map((frame) => frame.event), ["stage", "stage", "progress", "error"]);
  assert.deepEqual(terminalFrames.map((frame) => frame.event), ["error"]);
  assert.match(String(terminalFrames[0]?.data.message), /^AI 整理失败:AI 整理输出格式不合规/);
  assert.doesNotMatch(String(terminalFrames[0]?.data.message), /injected refund/);
  assert.equal(calls.length, 1);
  assert.equal(store.refundPutAttempts, 1);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
  await assertNoUploadedArtifacts(store);
});

test("upload contract:AbortSignal 传到上游，中断后退配额且不留产物", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const controller = new AbortController();
  let upstreamSignal: AbortSignal | undefined;
  let fetchCalls = 0;
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    fetchCalls += 1;
    upstreamSignal = init?.signal ?? undefined;
    markStarted?.();
    return await new Promise<Response>((_resolve, reject) => {
      const rejectAbort = () => {
        const error = new Error("mock upstream aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (upstreamSignal?.aborted) rejectAbort();
      else upstreamSignal?.addEventListener("abort", rejectAbort, { once: true });
    });
  });

  const pending = runUpload({
    store,
    config: config(),
    filename: "abort.txt",
    text: TEXT,
    identity: IDENTITY,
    signal: controller.signal,
  });
  await withTimeout(started, "LLM fetch did not start");
  assert.ok(upstreamSignal);
  assert.equal(upstreamSignal.aborted, false);

  controller.abort();
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(`${error.name}:${error.message}`, /abort|取消|中断/i);
    return true;
  });

  assert.equal(upstreamSignal.aborted, true);
  assert.equal(fetchCalls, 1);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 0);
  await assertNoUploadedArtifacts(store);
});

test("upload generation:删除不等待 LLM，旧路由上传释放后退款且不复活", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const gate = mockGatedLlm(t, [structured("甲", "这是应被删除代际拒绝的旧输出。")]);
  const app = createApp({ store, config: config() });
  const id = `up-${(await sha256Hex(TEXT)).slice(0, 12)}`;

  const oldUpload = upload(app, "旧上传.txt");
  await withTimeout(gate.started, "old upload did not reach LLM");
  let gateReleased = false;
  await withTimeout(deleteScript(store, id), "deleteScript waited for the gated LLM");
  assert.equal(gateReleased, false);

  gateReleased = true;
  gate.release();
  const frames = await withTimeout(oldUpload, "old upload did not settle after releasing LLM");
  const terminals = frames.filter((frame) => frame.event === "done" || frame.event === "error");

  assert.deepEqual(terminals.map((frame) => frame.event), ["error"]);
  assert.equal(terminals[0]?.data.message, "AI 整理失败,请稍后重试");
  assert.equal(gate.calls.length, 1);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 0);
  await assertNoUploadedArtifacts(store);
});

test("upload generation:同原文并发只生成一次，两请求共用首个 canonical", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const gate = mockGatedLlm(t, [
    structured("甲", "首份模型输出。"),
    structured("乙", "第二份输出不应发生。"),
  ]);
  const app = createApp({ store, config: config() });
  const id = `up-${(await sha256Hex(TEXT)).slice(0, 12)}`;

  const firstUpload = upload(app, "首份文件.txt");
  await withTimeout(gate.started, "first upload did not reach LLM");
  const secondUpload = upload(app, "第二文件.txt");
  gate.release();
  const [firstFrames, secondFrames] = await withTimeout(
    Promise.all([firstUpload, secondUpload]),
    "concurrent uploads did not settle",
  );
  const firstTerminal = firstFrames.filter((frame) => frame.event === "done" || frame.event === "error");
  const secondTerminal = secondFrames.filter((frame) => frame.event === "done" || frame.event === "error");

  assert.deepEqual(firstTerminal.map((frame) => frame.event), ["done"]);
  assert.deepEqual(secondTerminal.map((frame) => frame.event), ["done"]);
  assert.deepEqual(secondTerminal[0]?.data, firstTerminal[0]?.data);
  assert.equal(firstTerminal[0]?.data.title, "首份文件");
  assert.equal(gate.calls.length, 1);
  assert.deepEqual(await store.list("article:"), [`article:${id}`]);
  assert.deepEqual(await store.list("script:"), [`script:${id}`]);
  assert.deepEqual(await store.list("lib:__shared__:"), [`lib:__shared__:${id}`]);

  const article = await getJson<ArticleRecord>(store, `article:${id}`);
  const script = await getJson<ScriptDoc>(store, `script:${id}`);
  assert.equal(article?.title, "首份文件");
  assert.match(article?.articleHtml ?? "", /首份模型输出/);
  assert.doesNotMatch(article?.articleHtml ?? "", /第二份输出/);
  assert.equal(script?.title, "首份文件");
  assert.equal(script?.paragraphs[0]?.text, "首份模型输出。");
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
});

test("upload generation:重复上传零新 fetch，返回且保留首个 canonical", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const calls = mockLlm(t, [structured("甲", "首次 canonical 内容。")]);
  const app = createApp({ store, config: config() });
  const id = `up-${(await sha256Hex(TEXT)).slice(0, 12)}`;

  const firstFrames = await upload(app, "首次标题.txt");
  const secondFrames = await upload(app, "后来标题.txt");
  const firstDone = firstFrames.filter((frame) => frame.event === "done");
  const secondDone = secondFrames.filter((frame) => frame.event === "done");

  assert.equal(calls.length, 1);
  assert.deepEqual(firstDone.length, 1);
  assert.deepEqual(secondFrames.map((frame) => frame.event), ["stage", "done"]);
  assert.deepEqual(secondDone, firstDone);
  assert.equal(secondDone[0]?.data.title, "首次标题");
  const article = await getJson<ArticleRecord>(store, `article:${id}`);
  const script = await getJson<ScriptDoc>(store, `script:${id}`);
  assert.equal(article?.title, "首次标题");
  assert.match(article?.articleHtml ?? "", /首次 canonical 内容/);
  assert.equal(script?.title, "首次标题");
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
});

test("upload generation:无 article 的旧 parser script 不得冒充 canonical", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const id = `up-${(await sha256Hex(TEXT)).slice(0, 12)}`;
  const stale: ScriptDoc = {
    id,
    url: "",
    title: "stale title",
    description: "",
    source: "upload",
    fetchedAt: "2026-01-01T00:00:00.000Z",
    parserVersion: PARSER_VERSION - 1,
    contentHash: "stale-content-hash",
    maybeTruncated: false,
    roles: [],
    paragraphs: [],
  };
  await putJson(store, `script:${id}`, stale);
  assert.equal(await loadScript(store, id), null);
  const calls = mockLlm(t, [structured("甲", "当前 parser 重新生成。")]);
  const app = createApp({ store, config: config() });

  const frames = await upload(app, "重新生成.txt");
  const terminals = frames.filter((frame) => frame.event === "done" || frame.event === "error");
  const current = await getJson<ScriptDoc>(store, `script:${id}`);
  const visible = await loadScript(store, id);

  assert.deepEqual(terminals.map((frame) => frame.event), ["done"]);
  assert.equal(terminals[0]?.data.title, "重新生成");
  assert.equal(calls.length, 1);
  assert.equal(current?.parserVersion, PARSER_VERSION);
  assert.notEqual(current?.contentHash, stale.contentHash);
  assert.equal(current?.paragraphs[0]?.text, "当前 parser 重新生成。");
  assert.equal(visible?.title, "重新生成");
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
});

test("upload generation:首次生成失败后释放锁，重试可成功", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const calls = mockLlm(t, ["not-json", structured("甲", "重试成功。")]);
  const app = createApp({ store, config: config() });

  const failedFrames = await upload(app, "首次失败.txt");
  assert.deepEqual(
    failedFrames.filter((frame) => frame.event === "done" || frame.event === "error").map((frame) => frame.event),
    ["error"],
  );
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 0);
  await assertNoUploadedArtifacts(store);

  const retriedFrames = await withTimeout(upload(app, "重试成功.txt"), "retry remained blocked by generation lock");
  const retriedTerminal = retriedFrames.filter((frame) => frame.event === "done" || frame.event === "error");
  assert.deepEqual(retriedTerminal.map((frame) => frame.event), ["done"]);
  assert.equal(retriedTerminal[0]?.data.title, "重试成功");
  assert.equal(calls.length, 2);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
});

test("upload settlement:article 已持久化而 script 写失败时不退配额，重试从 article 重建且零新 fetch", async (t) => {
  const store = new FailFirstScriptPutStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const calls = mockLlm(t, [structured("甲", "已持久化的 canonical 内容。")]);
  const id = `up-${(await sha256Hex(TEXT)).slice(0, 12)}`;

  await assert.rejects(
    runUpload({
      store,
      config: config(),
      filename: "原始标题.txt",
      text: TEXT,
      identity: IDENTITY,
    }),
    UploadCanonicalPersistedError,
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(await store.list("article:"), [`article:${id}`]);
  assert.deepEqual(await store.list("script:"), []);
  assert.deepEqual(await store.list("lib:__shared__:"), []);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);

  const retried = await runUpload({
    store,
    config: config(),
    filename: "重试不应覆盖标题.txt",
    text: TEXT,
    identity: IDENTITY,
  });

  assert.equal(calls.length, 1, "重试必须由 article 重建，不得再请求 LLM");
  assert.equal(retried.doc.id, id);
  assert.equal(retried.doc.title, "原始标题");
  assert.equal(retried.doc.paragraphs[0]?.text, "已持久化的 canonical 内容。");
  assert.equal((await loadScript(store, id))?.title, "原始标题");
  assert.deepEqual(await store.list("script:"), [`script:${id}`]);
  assert.deepEqual(await store.list("lib:__shared__:"), [`lib:__shared__:${id}`]);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
});

test("upload settlement:同文 waiter 在 owner 锁内退配额后才消费，limit=1 仍可接力成功", async (t) => {
  const store = new MemoryStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const gate = mockGatedLlm(t, ["not-json", structured("乙", "waiter 接力生成成功。")]);
  const id = `up-${(await sha256Hex(TEXT)).slice(0, 12)}`;

  const owner = runUpload({
    store,
    config: config(),
    filename: "owner.txt",
    text: TEXT,
    identity: IDENTITY,
  });
  await withTimeout(gate.started, "owner did not reach LLM");
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);

  let waiterSettled = false;
  const waiter = runUpload({
    store,
    config: config(),
    filename: "waiter.txt",
    text: TEXT,
    identity: IDENTITY,
  }).finally(() => {
    waiterSettled = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(gate.calls.length, 1, "waiter 必须排在同一 generation lock 后");
  assert.equal(waiterSettled, false);

  gate.release();
  const [ownerResult, waiterResult] = await withTimeout(
    Promise.allSettled([owner, waiter]),
    "owner/waiter did not settle",
  );

  assert.equal(ownerResult.status, "rejected");
  if (ownerResult.status === "rejected") {
    assert.ok(ownerResult.reason instanceof UploadServiceError);
    assert.equal(ownerResult.reason.code, "structure-invalid");
  }
  assert.equal(waiterResult.status, "fulfilled");
  if (waiterResult.status === "fulfilled") {
    assert.equal(waiterResult.value.doc.id, id);
    assert.equal(waiterResult.value.doc.title, "waiter");
    assert.equal(waiterResult.value.doc.paragraphs[0]?.text, "waiter 接力生成成功。");
  }
  assert.equal(gate.calls.length, 2);
  assert.deepEqual(await store.list("article:"), [`article:${id}`]);
  assert.deepEqual(await store.list("script:"), [`script:${id}`]);
  assert.deepEqual(await store.list("lib:__shared__:"), [`lib:__shared__:${id}`]);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
});

test("upload settlement:canonical 落盘后书架写前 abort 不退配额，重试 cache hit 且书架收敛", async (t) => {
  const store = new GateLibraryReadAfterCanonicalStore();
  await putJson(store, "config:settings", { moderateUploads: false });
  const calls = mockLlm(t, [structured("甲", "落盘后不应退费。")]);
  const controller = new AbortController();
  const id = `up-${(await sha256Hex(TEXT)).slice(0, 12)}`;

  const pending = runUpload({
    store,
    config: config(),
    filename: "落盘标题.txt",
    text: TEXT,
    identity: IDENTITY,
    signal: controller.signal,
  });
  await withTimeout(store.libraryReadStarted, "upload did not reach the post-canonical library read");

  assert.deepEqual(await store.list("article:"), [`article:${id}`]);
  assert.deepEqual(await store.list("script:"), [`script:${id}`]);
  assert.deepEqual(await store.list("lib:__shared__:"), []);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
  controller.abort();
  store.release();

  const completed = await withTimeout(pending, "post-canonical abort prevented library convergence");
  assert.equal(completed.doc.title, "落盘标题");
  assert.deepEqual(await store.list("lib:__shared__:"), [`lib:__shared__:${id}`]);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);

  const retried = await runUpload({
    store,
    config: config(),
    filename: "重试标题.txt",
    text: TEXT,
    identity: IDENTITY,
  });
  assert.equal(retried.doc.title, "落盘标题");
  assert.equal(calls.length, 1, "canonical 重试必须直接命中缓存");
  assert.deepEqual(await store.list("lib:__shared__:"), [`lib:__shared__:${id}`]);
  assert.equal(await getUsedToday(store, "__shared__", "upload"), 1);
});
