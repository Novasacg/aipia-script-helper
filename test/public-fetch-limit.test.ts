import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import {
  fetchArticlePage,
  MAX_PUBLIC_FETCH_BYTES,
  PublicFetchError,
  PublicFetchResponseTooLargeError,
} from "../src/core/fetcher.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { fetchAndIngest } from "../src/core/script-service.ts";
import { putJson, type KVStore } from "../src/storage/types.ts";
import type { ScriptDoc } from "../src/types.ts";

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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function withTimeout<T>(promise: Promise<T>, message: string, milliseconds = 250): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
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

type Outcome<T> =
  | { kind: "fulfilled"; value: T }
  | { kind: "rejected"; error: unknown };

function reflect<T>(operation: Promise<T>): Promise<Outcome<T>> {
  return operation.then(
    (value) => ({ kind: "fulfilled", value }),
    (error: unknown) => ({ kind: "rejected", error }),
  );
}

async function observeWithin<T>(
  settled: Promise<Outcome<T>>,
  milliseconds = 90,
): Promise<Outcome<T> | { kind: "pending" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const observed = await Promise.race([
    settled,
    new Promise<{ kind: "pending" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "pending" }), milliseconds);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return observed;
}

async function assertNoCanonical(store: MemoryStore, id: string): Promise<void> {
  assert.equal(await store.get(`article:${id}`), null);
  assert.equal(await store.get(`script:${id}`), null);
}

function mockFetch(t: TestContext, response: (init?: RequestInit) => Promise<Response> | Response): void {
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: string | URL | Request, init?: RequestInit) => response(init),
  );
}

function articleResponse(id: string, marker: string): Response {
  return Response.json({
    r: 0,
    data: {
      id: Number(id),
      name: `剧本 ${marker}`,
      desc: `版本 ${marker}`,
      content:
        `<p class="xj-paragraph" data-id="${marker}-1" type="conversation" label="甲">` +
        `甲：${marker} 版本台词。</p>`,
    },
  });
}

function appFor(store: KVStore) {
  return createApp({
    store,
    config: loadConfig({ ACCESS_TOKEN: "reader-token" }),
  });
}

function requestRefresh(store: KVStore, id: string): Promise<Response> {
  return Promise.resolve(appFor(store).request("/api/scripts", {
    method: "POST",
    headers: {
      authorization: "Bearer reader-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({ url: id, refresh: true }),
  }));
}

async function assertSafeFetchFailure(response: Response, sentinel?: string): Promise<string> {
  assert.equal(response.status, 502);
  const body = await response.text();
  if (sentinel) assert.equal(body.includes(sentinel), false, "upstream detail leaked to the client");
  return body;
}

test("public fetch limit: oversized Content-Length is rejected before the response body is consumed", async (t) => {
  const store = new MemoryStore();
  const id = "42001";
  let pulls = 0;
  let cancels = 0;
  const body = new ReadableStream({
    type: "bytes",
    pull() {
      pulls += 1;
    },
    cancel() {
      cancels += 1;
    },
  });
  mockFetch(t, () => new Response(body, {
    headers: { "content-length": String(MAX_PUBLIC_FETCH_BYTES + 1) },
  }));

  await assert.rejects(fetchAndIngest(store, id), PublicFetchResponseTooLargeError);

  assert.equal(pulls, 0, "declared oversize response body was read");
  assert.equal(cancels, 1, "declared oversize response body was not cancelled");
  await assertNoCanonical(store, id);
});

test("public fetch limit: chunked response crossing the actual byte cap is cancelled and not persisted", async (t) => {
  const store = new MemoryStore();
  const id = "42002";
  const chunkSizes = [4 * 1024 * 1024, 4 * 1024 * 1024, 1];
  let nextChunk = 0;
  let cancels = 0;
  const body = new ReadableStream({
    type: "bytes",
    pull(controller) {
      const size = chunkSizes[nextChunk++];
      if (size === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(size));
    },
    cancel() {
      cancels += 1;
    },
  });
  mockFetch(t, () => new Response(body));

  await assert.rejects(fetchAndIngest(store, id), PublicFetchResponseTooLargeError);

  assert.equal(nextChunk, 3, "stream was not measured through the first over-limit byte");
  assert.equal(cancels, 1, "over-limit stream reader was not cancelled");
  await assertNoCanonical(store, id);
});

test("public fetch cancellation: client abort reaches the active upstream fetch and leaves no canonical data", async (t) => {
  const store = new MemoryStore();
  const id = "42003";
  const controller = new AbortController();
  const upstreamStarted = deferred<void>();
  let upstreamSignal: AbortSignal | undefined;
  mockFetch(t, async (init) => {
    upstreamSignal = init?.signal ?? undefined;
    assert.ok(upstreamSignal, "upstream fetch did not receive a signal");
    upstreamStarted.resolve();
    return new Promise<Response>((_resolve, reject) => {
      if (upstreamSignal!.aborted) {
        reject(upstreamSignal!.reason);
        return;
      }
      upstreamSignal!.addEventListener("abort", () => reject(upstreamSignal!.reason), { once: true });
    });
  });

  const operation = fetchAndIngest(store, id, controller.signal);
  await withTimeout(upstreamStarted.promise, "upstream fetch did not start");
  const abortReason = new DOMException("客户端已中止", "AbortError");
  controller.abort(abortReason);

  const outcome = await withTimeout(
    reflect(operation),
    "active upstream fetch did not reject promptly after client abort",
  );
  assert.equal(outcome.kind, "rejected");
  if (outcome.kind === "rejected") {
    assert.equal(outcome.error, abortReason, "client AbortError identity was replaced");
    assert.equal(
      outcome.error instanceof PublicFetchError,
      false,
      "client AbortError was wrapped as an upstream fetch failure",
    );
  }
  assert.equal(upstreamSignal?.aborted, true);
  await assertNoCanonical(store, id);
});

test("scripts route: cache hits skip fetch while refresh forces one and omits fromCache", async (t) => {
  const store = new MemoryStore();
  const id = "42004";
  const cached: ScriptDoc = {
    id,
    url: `https://m.aipiaxi.com/article/${id}/detail`,
    title: "剧本 cached",
    description: "缓存版本",
    source: "public-fetch",
    fetchedAt: "2026-08-16T00:00:00.000Z",
    parserVersion: PARSER_VERSION,
    contentHash: "cached-content-hash",
    maybeTruncated: false,
    roles: [{ name: "甲", roleId: "role-a", colorIndex: 0, lineCount: 1 }],
    paragraphs: [{ id: "p1", index: 0, type: "dialogue", role: "甲", text: "缓存台词" }],
  };
  await putJson(store, `script:${id}`, cached);
  let fetchCalls = 0;
  mockFetch(t, () => {
    fetchCalls += 1;
    return articleResponse(id, "fresh");
  });
  const app = createApp({
    store,
    config: loadConfig({ ACCESS_TOKEN: "reader-token" }),
  });
  const headers = {
    authorization: "Bearer reader-token",
    "content-type": "application/json",
  };

  const cachedResponse = await app.request("/api/scripts", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: id, refresh: false }),
  });
  assert.equal(cachedResponse.status, 200);
  const cachedJson = await cachedResponse.json() as Record<string, unknown>;
  assert.equal(cachedJson.title, "剧本 cached");
  assert.equal(cachedJson.fromCache, true);
  assert.equal(fetchCalls, 0);

  const refreshedResponse = await app.request("/api/scripts", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: id, refresh: true }),
  });
  assert.equal(refreshedResponse.status, 200);
  const refreshedJson = await refreshedResponse.json() as Record<string, unknown>;
  assert.equal(refreshedJson.title, "剧本 fresh");
  assert.equal("fromCache" in refreshedJson, false);
  assert.equal(fetchCalls, 1);
});

test("public fetch security: upstream redirects are rejected instead of forwarding the request", async (t) => {
  const store = new MemoryStore();
  const id = "42005";
  mockFetch(t, (init) => {
    assert.equal(init?.redirect, "error");
    return articleResponse(id, "no-redirect");
  });

  const doc = await fetchAndIngest(store, id);
  assert.equal(doc.title, "剧本 no-redirect");
});

test("public fetch compatibility: null optional metadata falls back while valid content is parsed and persisted", async (t) => {
  const store = new MemoryStore();
  const id = "42016";
  const sentinel = "SECRET_NULL_METADATA_SENTINEL";
  mockFetch(t, () => Response.json({
    r: 0,
    msg: sentinel,
    data: {
      id: Number(id),
      name: null,
      desc: null,
      internal: sentinel,
      content:
        '<p class="xj-paragraph" data-id="null-meta-1" type="conversation" label="甲">' +
        "甲：可选元数据为空仍应入库。</p>",
    },
  }));

  const doc = await fetchAndIngest(store, id);
  const articleRaw = await store.get(`article:${id}`);
  const scriptRaw = await store.get(`script:${id}`);
  assert.ok(articleRaw, "valid article canonical was not persisted");
  assert.ok(scriptRaw, "valid parsed script was not persisted");
  const article = JSON.parse(articleRaw) as { title?: unknown; description?: unknown };

  assert.deepEqual(
    {
      title: doc.title,
      description: doc.description,
      articleTitle: article.title,
      articleDescription: article.description,
      dialogue: doc.paragraphs.find((paragraph) => paragraph.type === "dialogue")?.text,
    },
    {
      title: `剧本 ${id}`,
      description: "",
      articleTitle: `剧本 ${id}`,
      articleDescription: "",
      dialogue: "可选元数据为空仍应入库。",
    },
  );
  assert.equal(
    [JSON.stringify(doc), articleRaw, scriptRaw].some((value) => value.includes(sentinel)),
    false,
    "unused upstream metadata leaked into canonical storage",
  );
});

test("public fetch errors: non-2xx response bodies are cancelled without being read or persisted", async (t) => {
  const store = new MemoryStore();
  const id = "42006";
  let pulls = 0;
  let cancels = 0;
  const body = new ReadableStream({
    type: "bytes",
    pull() {
      pulls += 1;
    },
    cancel() {
      cancels += 1;
    },
  });
  mockFetch(t, () => new Response(body, { status: 503 }));

  await assert.rejects(fetchAndIngest(store, id), { message: "抓取失败:HTTP 503" });

  assert.equal(pulls, 0, "non-2xx response body was read");
  assert.equal(cancels, 1, "non-2xx response body was not cancelled");
  await assertNoCanonical(store, id);
});

test("public fetch errors: rejected fetches retain their cause while refresh returns a safe 502", async (t) => {
  const store = new MemoryStore();
  const id = "42011";
  const sentinel = "SECRET_PUBLIC_FETCH_REJECT_SENTINEL";
  const upstreamFailure = new Error(sentinel);
  mockFetch(t, () => {
    throw upstreamFailure;
  });

  const direct = await reflect(fetchArticlePage(id));
  assert.equal(direct.kind, "rejected");
  if (direct.kind === "rejected") {
    assert.ok(direct.error instanceof PublicFetchError);
    assert.equal(direct.error.cause, upstreamFailure);
    assert.equal(direct.error.message, "抓取失败:网络请求失败");
  }

  const routeBody = await assertSafeFetchFailure(await requestRefresh(store, id), sentinel);
  assert.equal(routeBody.includes("抓取失败:网络请求失败"), true);
  await assertNoCanonical(store, id);
});

test("public fetch errors: response read failures retain their cause while refresh returns a safe 502", async (t) => {
  const store = new MemoryStore();
  const id = "42012";
  const sentinel = "SECRET_PUBLIC_FETCH_READ_SENTINEL";
  const readFailure = new Error(sentinel);
  const responseWithReadFailure = () => {
    let pulls = 0;
    return new Response(new ReadableStream<Uint8Array>({
      type: "bytes",
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(new Uint8Array([123]));
          return;
        }
        throw readFailure;
      },
    }));
  };
  mockFetch(t, responseWithReadFailure);

  const direct = await reflect(fetchArticlePage(id));
  assert.equal(direct.kind, "rejected");
  if (direct.kind === "rejected") {
    assert.ok(direct.error instanceof PublicFetchError);
    assert.equal(direct.error.cause, readFailure);
    assert.equal(direct.error.message, "抓取失败:响应读取失败");
  }

  const routeBody = await assertSafeFetchFailure(await requestRefresh(store, id), sentinel);
  assert.equal(routeBody.includes("抓取失败:响应读取失败"), true);
  await assertNoCanonical(store, id);
});

test("public fetch errors: upstream JSON messages are never reflected by refresh", async (t) => {
  const store = new MemoryStore();
  const cases = [
    {
      id: "42013",
      sentinel: "SECRET_PUBLIC_FETCH_BUSINESS_SENTINEL",
      body: { r: 17, msg: "SECRET_PUBLIC_FETCH_BUSINESS_SENTINEL" },
      safeMessage: "抓取失败:上游接口返回错误",
    },
    {
      id: "42014",
      sentinel: "SECRET_PUBLIC_FETCH_EMPTY_SENTINEL",
      body: { r: 0, msg: "SECRET_PUBLIC_FETCH_EMPTY_SENTINEL", data: {} },
      safeMessage: "抓取失败:接口未返回剧本正文",
    },
  ] as const;
  let active: (typeof cases)[number] = cases[0];
  mockFetch(t, () => Response.json(active.body));

  for (const current of cases) {
    active = current;
    const body = await assertSafeFetchFailure(
      await requestRefresh(store, current.id),
      current.sentinel,
    );
    assert.equal(body.includes(current.safeMessage), true);
    await assertNoCanonical(store, current.id);
  }
});

test("public fetch errors: refresh reports a single HTTP failure layer and still cancels the body", async (t) => {
  const store = new MemoryStore();
  const id = "42015";
  let pulls = 0;
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({
    type: "bytes",
    pull() {
      pulls += 1;
    },
    cancel() {
      cancels += 1;
    },
  });
  mockFetch(t, () => new Response(body, { status: 503 }));

  const response = await requestRefresh(store, id);
  assert.equal(response.status, 502);
  const json = await response.json() as { error?: string };
  assert.equal(json.error, "抓取失败:HTTP 503");
  assert.equal(json.error?.match(/抓取失败/g)?.length, 1);
  assert.deepEqual({ pulls, cancels }, { pulls: 0, cancels: 1 });
  await assertNoCanonical(store, id);
});

test("public fetch limit: never-settling declared-oversize body cancel cannot delay TooLarge", async (t) => {
  const store = new MemoryStore();
  const id = "42007";
  const cancelGate = deferred<void>();
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({
    type: "bytes",
    cancel() {
      cancels += 1;
      return cancelGate.promise;
    },
  });
  mockFetch(t, () => new Response(body, {
    headers: { "content-length": String(MAX_PUBLIC_FETCH_BYTES + 1) },
  }));

  const settled = reflect(fetchAndIngest(store, id));
  const quick = await observeWithin(settled);
  const cancelsBeforeCleanup = cancels;
  cancelGate.resolve();
  const final = await withTimeout(settled, "oversize fetch did not settle after cancel cleanup");

  assert.equal(final.kind, "rejected");
  if (final.kind === "rejected") assert.ok(final.error instanceof PublicFetchResponseTooLargeError);
  assert.deepEqual(
    { quick: quick.kind, cancels: cancelsBeforeCleanup },
    { quick: "rejected", cancels: 1 },
    "TooLarge authority error awaited body cancel cleanup",
  );
  await assertNoCanonical(store, id);
});

test("public fetch errors: never-settling non-2xx body cancel cannot delay the HTTP error", async (t) => {
  const store = new MemoryStore();
  const id = "42008";
  const cancelGate = deferred<void>();
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({
    type: "bytes",
    cancel() {
      cancels += 1;
      return cancelGate.promise;
    },
  });
  mockFetch(t, () => new Response(body, { status: 503 }));

  const settled = reflect(fetchAndIngest(store, id));
  const quick = await observeWithin(settled);
  const cancelsBeforeCleanup = cancels;
  cancelGate.resolve();
  const final = await withTimeout(settled, "non-2xx fetch did not settle after cancel cleanup");

  assert.equal(final.kind, "rejected");
  if (final.kind === "rejected") {
    assert.ok(final.error instanceof Error);
    assert.equal(final.error.message, "抓取失败:HTTP 503");
  }
  assert.deepEqual(
    { quick: quick.kind, cancels: cancelsBeforeCleanup },
    { quick: "rejected", cancels: 1 },
    "HTTP authority error awaited body cancel cleanup",
  );
  await assertNoCanonical(store, id);
});

test("public fetch limit: never-settling chunked reader cancel cannot delay TooLarge or retain its lock", async (t) => {
  const store = new MemoryStore();
  const id = "42009";
  const cancelGate = deferred<void>();
  const chunkSizes = [4 * 1024 * 1024, 4 * 1024 * 1024, 1];
  let nextChunk = 0;
  let cancels = 0;
  const body = new ReadableStream<Uint8Array>({
    type: "bytes",
    pull(controller) {
      const size = chunkSizes[nextChunk++];
      if (size === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(size));
    },
    cancel() {
      cancels += 1;
      return cancelGate.promise;
    },
  });
  mockFetch(t, () => new Response(body));

  const settled = reflect(fetchAndIngest(store, id));
  const quick = await observeWithin(settled);
  const beforeCleanup = { cancels, locked: body.locked };
  cancelGate.resolve();
  const final = await withTimeout(settled, "chunked oversize fetch did not settle after cancel cleanup");

  assert.equal(final.kind, "rejected");
  if (final.kind === "rejected") assert.ok(final.error instanceof PublicFetchResponseTooLargeError);
  assert.deepEqual(
    { quick: quick.kind, ...beforeCleanup },
    { quick: "rejected", cancels: 1, locked: false },
    "TooLarge authority error awaited reader cancel cleanup or retained its lock",
  );
  await assertNoCanonical(store, id);
});

test("public fetch stream errors: read failure triggers reader cancel, releases the lock, and remains authoritative", async (t) => {
  const store = new MemoryStore();
  const id = "42010";
  const readFailure = new Error("PUBLIC_FETCH_READ_FAILURE");
  let pulls = 0;
  let readerCancelCalls = 0;
  const originalCancel = ReadableStreamDefaultReader.prototype.cancel;
  t.mock.method(
    ReadableStreamDefaultReader.prototype,
    "cancel",
    function (this: ReadableStreamDefaultReader<unknown>, reason?: unknown) {
      readerCancelCalls += 1;
      return originalCancel.call(this, reason);
    },
  );
  const body = new ReadableStream<Uint8Array>({
    type: "bytes",
    pull(controller) {
      pulls += 1;
      if (pulls === 1) {
        controller.enqueue(new Uint8Array([123]));
        return;
      }
      throw readFailure;
    },
  });
  mockFetch(t, () => new Response(body));

  const final = await withTimeout(
    reflect(fetchAndIngest(store, id)),
    "public response read failure did not reject promptly",
  );

  assert.equal(final.kind, "rejected");
  if (final.kind === "rejected") {
    assert.ok(final.error instanceof PublicFetchError);
    assert.equal(final.error.cause, readFailure);
  }
  assert.deepEqual(
    { readerCancelCalls, locked: body.locked },
    { readerCancelCalls: 1, locked: false },
  );
  await assertNoCanonical(store, id);
});
