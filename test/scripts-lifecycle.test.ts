import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import { deleteScript } from "../src/core/script-service.ts";
import type { KVStore } from "../src/storage/types.ts";
import type { ScriptDoc } from "../src/types.ts";

const headers = {
  authorization: "Bearer reader-token",
  "content-type": "application/json",
};
const unavailable = { error: "剧本已被删除或内容已更新" };

class ControlledStore implements KVStore {
  readonly data = new Map<string, string>();
  readonly putKeys: string[] = [];
  readonly #getCounts = new Map<string, number>();
  readonly #putCounts = new Map<string, number>();
  readonly #getHooks = new Map<string, Map<number, () => void>>();
  readonly #putHooks = new Map<string, Map<number, () => void>>();
  readonly #putFailures = new Map<string, Map<number, Error>>();

  seed(key: string, value: unknown): void {
    this.data.set(key, JSON.stringify(value));
  }

  onGet(key: string, call: number, hook: () => void): void {
    const hooks = this.#getHooks.get(key) ?? new Map<number, () => void>();
    hooks.set(call, hook);
    this.#getHooks.set(key, hooks);
  }

  onPut(key: string, call: number, hook: () => void): void {
    const hooks = this.#putHooks.get(key) ?? new Map<number, () => void>();
    hooks.set(call, hook);
    this.#putHooks.set(key, hooks);
  }

  failPut(key: string, call: number, error: Error): void {
    const failures = this.#putFailures.get(key) ?? new Map<number, Error>();
    failures.set(call, error);
    this.#putFailures.set(key, failures);
  }

  async get(key: string): Promise<string | null> {
    const call = (this.#getCounts.get(key) ?? 0) + 1;
    this.#getCounts.set(key, call);
    const hooks = this.#getHooks.get(key);
    const hook = hooks?.get(call);
    if (hook) {
      hooks!.delete(call);
      hook();
    }
    return this.data.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    const call = (this.#putCounts.get(key) ?? 0) + 1;
    this.#putCounts.set(key, call);
    const failures = this.#putFailures.get(key);
    const failure = failures?.get(call);
    if (failure) {
      failures!.delete(call);
      throw failure;
    }
    this.data.set(key, value);
    this.putKeys.push(key);
    const hooks = this.#putHooks.get(key);
    const hook = hooks?.get(call);
    if (hook) {
      hooks!.delete(call);
      hook();
    }
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.data.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}

interface ScheduledDeletion {
  hook: () => void;
  started: Promise<{ operation: Promise<void> }>;
}

function scheduledDeletion(store: KVStore, id: string): ScheduledDeletion {
  let resolveStarted!: (value: { operation: Promise<void> }) => void;
  const started = new Promise<{ operation: Promise<void> }>((resolve) => {
    resolveStarted = resolve;
  });
  return {
    hook: () => {
      const operation = deleteScript(store, id);
      void operation.catch(() => {});
      resolveStarted({ operation });
    },
    started,
  };
}

function withTimeout<T>(operation: Promise<T>, message: string, milliseconds = 500): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    operation.then(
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

function appFor(store: KVStore) {
  return createApp({ store, config: loadConfig({ ACCESS_TOKEN: "reader-token" }) });
}

function script(id: string, title = `剧本 ${id}`): ScriptDoc {
  return {
    id,
    url: `https://m.aipiaxi.com/article/${id}/detail`,
    title,
    description: "lifecycle test",
    source: "public-fetch",
    fetchedAt: "2026-08-16T00:00:00.000Z",
    parserVersion: PARSER_VERSION,
    contentHash: `hash-${id}`,
    maybeTruncated: false,
    roles: [{ name: "甲", roleId: "role-a", colorIndex: 0, lineCount: 1 }],
    paragraphs: [{ id: "p1", index: 0, type: "dialogue", role: "甲", text: "测试台词" }],
  };
}

async function assertUnavailableResponse(response: Response): Promise<void> {
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), unavailable);
}

async function assertNoScriptOrLibrary(store: ControlledStore, id: string): Promise<void> {
  assert.equal(await store.get(`script:${id}`), null);
  assert.equal(await store.get(`lib:__shared__:${id}`), null);
}

async function assertSafeInternalFailure(response: Response, sentinel: string): Promise<void> {
  const body = await response.text();
  assert.deepEqual(
    {
      status: response.status,
      leakedSentinel: body.includes(sentinel),
      mislabeledAsFetchFailure: body.includes("抓取失败"),
    },
    { status: 500, leakedSentinel: false, mislabeledAsFetchFailure: false },
  );
}

function silenceExpectedUnhandledRouteError(t: TestContext): void {
  t.mock.method(console, "error", () => undefined);
}

test("scripts lifecycle: POST cache hit returns 404 when deletion wins after load and before library add", async (t) => {
  silenceExpectedUnhandledRouteError(t);
  const store = new ControlledStore();
  const id = "43001";
  store.seed(`script:${id}`, script(id, "缓存本"));
  const deletion = scheduledDeletion(store, id);
  store.onGet(`script:${id}`, 1, deletion.hook);

  const responsePromise = Promise.resolve(appFor(store).request("/api/scripts", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: id, refresh: false }),
  }));
  const { operation } = await withTimeout(deletion.started, "delete was not scheduled after cached load");
  const response = await withTimeout(responsePromise, "POST cache-hit race did not settle");
  await withTimeout(operation, "delete did not finish before cache-hit response");

  await assertUnavailableResponse(response);
  await assertNoScriptOrLibrary(store, id);
});

test("scripts lifecycle: GET detail returns 404 when deletion wins after load and before library add", async (t) => {
  silenceExpectedUnhandledRouteError(t);
  const store = new ControlledStore();
  const id = "43002";
  store.seed(`script:${id}`, script(id, "详情本"));
  const deletion = scheduledDeletion(store, id);
  store.onGet(`script:${id}`, 1, deletion.hook);

  const responsePromise = Promise.resolve(appFor(store).request(`/api/scripts/${id}`, { headers }));
  const { operation } = await withTimeout(deletion.started, "delete was not scheduled after detail load");
  const response = await withTimeout(responsePromise, "GET detail race did not settle");
  await withTimeout(operation, "delete did not finish before detail response");

  await assertUnavailableResponse(response);
  await assertNoScriptOrLibrary(store, id);
});

test("scripts lifecycle: refreshed canonical deleted before library add returns exact 404 instead of 502", async (t) => {
  silenceExpectedUnhandledRouteError(t);
  const store = new ControlledStore();
  const id = "43003";
  const deletion = scheduledDeletion(store, id);
  store.onPut(`script:${id}`, 1, deletion.hook);
  t.mock.method(globalThis, "fetch", async () => Response.json({
    r: 0,
    data: {
      id: Number(id),
      name: "刷新本",
      desc: "fresh",
      content:
        `<p class="xj-paragraph" data-id="fresh-1" type="conversation" label="甲">` +
        `甲：刷新后的台词。</p>`,
    },
  }));

  const responsePromise = Promise.resolve(appFor(store).request("/api/scripts", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: id, refresh: true }),
  }));
  const { operation } = await withTimeout(deletion.started, "delete was not scheduled after refresh commit");
  const response = await withTimeout(responsePromise, "POST refresh race did not settle");
  await withTimeout(operation, "delete did not finish before refresh response");

  await assertUnavailableResponse(response);
  await assertNoScriptOrLibrary(store, id);
});

test("scripts lifecycle: library add holding the script lock may return 200 before deletion clears both layers", async () => {
  const store = new ControlledStore();
  const id = "43004";
  store.seed(`script:${id}`, script(id, "锁内收藏本"));
  const deletion = scheduledDeletion(store, id);
  // loadScript 是第一次读；addToLibrary 的 requireScript 已持有脚本锁，是第二次读。
  store.onGet(`script:${id}`, 2, deletion.hook);

  const responsePromise = Promise.resolve(appFor(store).request("/api/scripts", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: id, refresh: false }),
  }));
  const { operation } = await withTimeout(deletion.started, "delete was not queued behind library add");
  const response = await withTimeout(responsePromise, "lock-winning library add did not return");
  const body = await response.json() as Record<string, unknown>;

  assert.equal(response.status, 200);
  assert.equal(body.title, "锁内收藏本");
  assert.equal(body.fromCache, true);
  assert.ok(
    store.putKeys.includes(`lib:__shared__:${id}`),
    "request returned before its library entry was ever written",
  );

  await withTimeout(operation, "delete queued behind library add did not finish");
  await assertNoScriptOrLibrary(store, id);
});

test("scripts lifecycle: an unexpected cache-hit storage failure stays a safe Hono 500", async (t) => {
  silenceExpectedUnhandledRouteError(t);
  const store = new ControlledStore();
  const id = "43005";
  const sentinel = "SECRET_STORE_SENTINEL";
  store.seed(`script:${id}`, script(id, "存储故障本"));
  store.onGet(`lib:__shared__:${id}`, 1, () => {
    throw new Error(`injected ${sentinel}`);
  });

  const response = await Promise.resolve(appFor(store).request("/api/scripts", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: id, refresh: false }),
  }));
  const body = await response.text();

  assert.deepEqual(
    {
      status: response.status,
      leakedSentinel: body.includes(sentinel),
      mislabeledAsFetchFailure: body.includes("抓取失败"),
    },
    { status: 500, leakedSentinel: false, mislabeledAsFetchFailure: false },
  );
  assert.ok(await store.get(`script:${id}`));
  assert.equal(await store.get(`lib:__shared__:${id}`), null);
});

test("scripts lifecycle: a refreshed canonical put failure stays a safe Hono 500", async (t) => {
  silenceExpectedUnhandledRouteError(t);
  const store = new ControlledStore();
  const id = "43006";
  const sentinel = "SECRET_CANONICAL_PUT_SENTINEL";
  store.failPut(`article:${id}`, 1, new Error(sentinel));
  t.mock.method(globalThis, "fetch", async () => Response.json({
    r: 0,
    data: {
      id: Number(id),
      name: "原始层写入故障本",
      desc: "fresh",
      content:
        '<p class="xj-paragraph" data-id="put-1" type="conversation" label="甲">' +
        "甲：原始层写入故障测试。</p>",
    },
  }));

  const response = await Promise.resolve(appFor(store).request("/api/scripts", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: id, refresh: true }),
  }));

  await assertSafeInternalFailure(response, sentinel);
  assert.equal(await store.get(`article:${id}`), null);
  await assertNoScriptOrLibrary(store, id);
});

test("scripts lifecycle: a refreshed library put failure stays a safe Hono 500", async (t) => {
  silenceExpectedUnhandledRouteError(t);
  const store = new ControlledStore();
  const id = "43007";
  const sentinel = "SECRET_LIBRARY_PUT_SENTINEL";
  store.failPut(`lib:__shared__:${id}`, 1, new Error(sentinel));
  t.mock.method(globalThis, "fetch", async () => Response.json({
    r: 0,
    data: {
      id: Number(id),
      name: "书架写入故障本",
      desc: "fresh",
      content:
        '<p class="xj-paragraph" data-id="lib-1" type="conversation" label="甲">' +
        "甲：书架写入故障测试。</p>",
    },
  }));

  const response = await Promise.resolve(appFor(store).request("/api/scripts", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: id, refresh: true }),
  }));

  await assertSafeInternalFailure(response, sentinel);
  assert.ok(await store.get(`article:${id}`));
  assert.ok(await store.get(`script:${id}`));
  assert.equal(await store.get(`lib:__shared__:${id}`), null);
});
