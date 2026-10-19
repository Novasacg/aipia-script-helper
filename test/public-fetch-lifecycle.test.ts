import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ScriptUnavailableError } from "../src/core/script-lifecycle.ts";
import {
  deleteScript,
  fetchAndIngest,
  ingestPage,
  loadScript,
} from "../src/core/script-service.ts";
import type { KVStore } from "../src/storage/types.ts";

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
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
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

async function startsWithin(promise: Promise<unknown>, milliseconds = 40): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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

function requestedId(input: string | URL | Request): string {
  const url = input instanceof Request ? input.url : String(input);
  const match = new URL(url).pathname.match(/\/article\/v2\/([^/]+)\/detail$/);
  assert.ok(match, `未知抓取 URL: ${url}`);
  return decodeURIComponent(match[1]);
}

function mockPublicFetch(
  t: TestContext,
  handler: (id: string, call: number) => Promise<Response>,
): { calls: () => number } {
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    fetchCalls += 1;
    return handler(requestedId(input), fetchCalls);
  });
  return { calls: () => fetchCalls };
}

test("public fetch: delete does not wait for a gated request and the old generation cannot revive storage", async (t) => {
  const store = new MemoryStore();
  const id = "41001";
  const fetchStarted = deferred<void>();
  const releaseFetch = deferred<void>();
  mockPublicFetch(t, async (requested) => {
    assert.equal(requested, id);
    fetchStarted.resolve();
    await releaseFetch.promise;
    return articleResponse(id, "old");
  });

  const oldFetch = fetchAndIngest(store, id);
  await withTimeout(fetchStarted.promise, "public fetch did not start");
  const deletion = deleteScript(store, id);
  let released = false;

  try {
    await withTimeout(deletion, "deleteScript waited for the gated public fetch");
    releaseFetch.resolve();
    released = true;

    await assert.rejects(oldFetch, ScriptUnavailableError);
    assert.equal(await store.get(`article:${id}`), null);
    assert.equal(await store.get(`script:${id}`), null);
    assert.equal(await loadScript(store, id), null);
  } finally {
    if (!released) releaseFetch.resolve();
    await Promise.allSettled([oldFetch, deletion]);
  }
});

test("public fetch: a new generation commits before an older gated request and cannot be overwritten by it", async (t) => {
  const store = new MemoryStore();
  const id = "41002";
  const oldStarted = deferred<void>();
  const releaseOld = deferred<void>();
  const newStarted = deferred<void>();
  const fetchMock = mockPublicFetch(t, async (requested, call) => {
    assert.equal(requested, id);
    if (call === 1) {
      oldStarted.resolve();
      await releaseOld.promise;
      return articleResponse(id, "old");
    }
    assert.equal(call, 2);
    newStarted.resolve();
    return articleResponse(id, "new");
  });

  const oldFetch = fetchAndIngest(store, id);
  await withTimeout(oldStarted.promise, "old public fetch did not start");
  const deletion = deleteScript(store, id);
  let released = false;

  try {
    await withTimeout(deletion, "deleteScript waited for the old public fetch");

    const newFetch = fetchAndIngest(store, id);
    await withTimeout(newStarted.promise, "new generation was blocked by the old request");
    const fresh = await withTimeout(newFetch, "new generation did not commit while the old request was gated");
    assert.equal(fresh.title, "剧本 new");
    assert.equal((await loadScript(store, id))?.title, "剧本 new");

    releaseOld.resolve();
    released = true;
    await assert.rejects(oldFetch, ScriptUnavailableError);

    assert.equal(fetchMock.calls(), 2);
    assert.equal((await loadScript(store, id))?.title, "剧本 new");
    const article = JSON.parse((await store.get(`article:${id}`)) ?? "null") as { title?: string } | null;
    assert.equal(article?.title, "剧本 new");
  } finally {
    if (!released) releaseOld.resolve();
    await Promise.allSettled([oldFetch, deletion]);
  }
});

test("public fetch: refreshes for the same id fetch serially and the later refresh replaces the first", async (t) => {
  const store = new MemoryStore();
  const id = "41003";
  const firstStarted = deferred<void>();
  const releaseFirst = deferred<void>();
  const secondStarted = deferred<void>();
  const fetchMock = mockPublicFetch(t, async (requested, call) => {
    assert.equal(requested, id);
    if (call === 1) {
      firstStarted.resolve();
      await releaseFirst.promise;
      return articleResponse(id, "first");
    }
    assert.equal(call, 2);
    secondStarted.resolve();
    return articleResponse(id, "second");
  });

  const first = fetchAndIngest(store, id);
  await withTimeout(firstStarted.promise, "first refresh did not start");
  const second = fetchAndIngest(store, id);
  let released = false;

  try {
    assert.equal(await startsWithin(secondStarted.promise), false, "same-id refresh fetched concurrently");
    assert.equal(fetchMock.calls(), 1);

    releaseFirst.resolve();
    released = true;
    assert.equal((await first).title, "剧本 first");
    await withTimeout(secondStarted.promise, "second refresh did not start after the first committed");
    assert.equal((await second).title, "剧本 second");

    assert.equal(fetchMock.calls(), 2);
    assert.equal((await loadScript(store, id))?.title, "剧本 second");
  } finally {
    if (!released) releaseFirst.resolve();
    await Promise.allSettled([first, second]);
  }
});

test("public fetch: different ids fetch in parallel", async (t) => {
  const store = new MemoryStore();
  const ids = ["41004", "41005"] as const;
  const started = new Map<string, Deferred<void>>(ids.map((id) => [id, deferred<void>()]));
  const gates = new Map<string, Deferred<void>>(ids.map((id) => [id, deferred<void>()]));
  const fetchMock = mockPublicFetch(t, async (id) => {
    const start = started.get(id);
    const gate = gates.get(id);
    assert.ok(start && gate, `unexpected id ${id}`);
    start.resolve();
    await gate.promise;
    return articleResponse(id, id);
  });

  const fetches = ids.map((id) => fetchAndIngest(store, id));
  let released = false;
  try {
    await withTimeout(
      Promise.all(ids.map((id) => started.get(id)!.promise)),
      "different-id public fetches did not start in parallel",
    );
    assert.equal(fetchMock.calls(), 2);

    for (const id of ids) gates.get(id)!.resolve();
    released = true;
    const docs = await Promise.all(fetches);
    assert.deepEqual(docs.map((doc) => doc.title), ids.map((id) => `剧本 ${id}`));
    assert.ok(await store.get(`script:${ids[0]}`));
    assert.ok(await store.get(`script:${ids[1]}`));
  } finally {
    if (!released) for (const id of ids) gates.get(id)!.resolve();
    await Promise.allSettled(fetches);
  }
});

test("public fetch: a later bookmarklet ingest waits for the earlier fetch and remains canonical", async (t) => {
  const store = new MemoryStore();
  const id = "41006";
  const fetchStarted = deferred<void>();
  const releaseFetch = deferred<void>();
  mockPublicFetch(t, async (requested) => {
    assert.equal(requested, id);
    fetchStarted.resolve();
    await releaseFetch.promise;
    return articleResponse(id, "public");
  });

  const completionOrder: string[] = [];
  const publicFetch = fetchAndIngest(store, id).then((doc) => {
    completionOrder.push("public");
    return doc;
  });
  await withTimeout(fetchStarted.promise, "public fetch did not start");

  const bookmarklet = ingestPage(store, {
    id,
    source: "bookmarklet",
    fullHtml:
      `<!doctype html><html><head><title>剧本 bookmarklet - 爱Pia戏网</title>` +
      `<meta name="description" content="书签导入版本"></head><body><div class="xj-article">` +
      `<p class="xj-paragraph" data-id="bookmarklet-1" type="conversation" label="乙">` +
      `乙：bookmarklet 版本台词。</p></div></body></html>`,
  }).then((doc) => {
    completionOrder.push("bookmarklet");
    return doc;
  });
  let released = false;

  try {
    assert.equal(
      await startsWithin(bookmarklet),
      false,
      "later bookmarklet ingest completed while the earlier public fetch was still pending",
    );

    releaseFetch.resolve();
    released = true;
    const publicDoc = await withTimeout(publicFetch, "public fetch did not finish after release");
    const bookmarkletDoc = await withTimeout(bookmarklet, "bookmarklet ingest did not resume after public fetch");

    assert.equal(publicDoc.source, "public-fetch");
    assert.equal(publicDoc.title, "剧本 public");
    assert.equal(bookmarkletDoc.source, "bookmarklet");
    assert.equal(bookmarkletDoc.title, "剧本 bookmarklet");
    assert.deepEqual(completionOrder, ["public", "bookmarklet"]);

    const canonical = await loadScript(store, id);
    assert.equal(canonical?.source, "bookmarklet");
    assert.equal(canonical?.title, "剧本 bookmarklet");
    const article = JSON.parse((await store.get(`article:${id}`)) ?? "null") as {
      source?: string;
      title?: string;
    } | null;
    assert.equal(article?.source, "bookmarklet");
    assert.equal(article?.title, "剧本 bookmarklet");
  } finally {
    if (!released) releaseFetch.resolve();
    await Promise.allSettled([publicFetch, bookmarklet]);
  }
});
