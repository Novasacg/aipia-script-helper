import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { consolidateGeneratedCaches } from "../src/core/cache-cleanup.ts";
import { ruleFlags, validateClutter } from "../src/core/clutter.ts";
import { addToLibrary, readLibraryEntry, removeFromLibrary, touchLibraryRead, updateLibraryProgress } from "../src/core/library.ts";
import { captureScriptGeneration, readCachedScriptDoc, ScriptUnavailableError } from "../src/core/script-lifecycle.ts";
import { loadScriptMeta } from "../src/core/script-meta.ts";
import { groundReviewCues, persistReviewCache, reviewCacheIdentity, reviewScript } from "../src/core/script-review.ts";
import { deleteScript, ingestPage, listAllScripts, listLibraryScripts } from "../src/core/script-service.ts";
import { putJson } from "../src/storage/types.ts";
import type { Paragraph, ScriptDoc } from "../src/types.ts";
import { MemoryStore } from "./memory-store.ts";

const config = loadConfig({ ACCESS_TOKEN: "local" });
const slug = "__shared__";
const seed = (store: MemoryStore, id = "1", title = "春天", description = "简介") => ingestPage(store, {
  id, source: "bookmarklet",
  fullHtml: "<title>" + title + '</title><meta name="description" content="' + description +
    '"><div class="xj-article"><p>春天再见</p><p>然后夜幕降临</p></div>',
});

function review(doc: ScriptDoc) {
  return reviewScript(doc, config, {
    async complete() {
      return {
        text: JSON.stringify({
          aiRate: 10, aiSummary: "说明", score: {
            overall: 80, dimensions: { plot: 8, characters: 8, playability: 8, writing: 8 }, comment: "评语",
          },
        }),
        truncated: false, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
  });
}

test("空图片和其他受保护段不能充当制作信息间隙，分隔线仍可合并", async () => {
  const doc = await seed(new MemoryStore());
  for (const type of ["image", "cast", "dialogue", "sound", "bgm", "lyrics", "heading", "prelude", "boundary"] as const) {
    const paragraphs: Paragraph[] = [
      { id: "a", index: 0, type: "narration", text: "编剧：小雨" },
      { id: "b", index: 1, type, role: "感谢试本", text: "" },
      { id: "c", index: 2, type: "narration", text: "鸣谢：小林" },
    ];
    const script = { ...doc, paragraphs };
    const ranges = validateClutter(script, ruleFlags(script));
    if (type === "boundary") assert.deepEqual(ranges, [{ start: 0, end: 2 }]);
    else {
      assert.deepEqual(ranges, [{ start: 0, end: 0 }, { start: 2, end: 2 }], type);
      assert.ok(validateClutter(script, [{ start: 0, end: 2 }]).every(r => r.end < 1 || r.start > 1));
    }
  }
});

test("跨窗口候选遇到中间台词整体作废，跳号不误判", async () => {
  const doc = await seed(new MemoryStore());
  const paragraphs: Paragraph[] = Array.from({ length: 200 }, (_, i) => ({
    id: String(i), index: 2 * i, type: "narration", text: "编剧：小雨",
  }));
  paragraphs[100] = { ...paragraphs[100], type: "dialogue", role: "林", text: "春天再见" };
  const script = { ...doc, paragraphs };
  assert.deepEqual(validateClutter(script, [{ start: 0, end: 398 }]), []);
  assert.deepEqual(validateClutter(script, [{ start: 0, end: 198 }, { start: 398, end: 202 }]),
    [{ start: 0, end: 118 }, { start: 340, end: 398 }]);
});

test("逐段按原文顺序验证引文，包括短片段，拒绝时仍保留说明", async () => {
  const doc = await seed(new MemoryStore());
  const quotes = ["春天再见…夜幕降临", "夜幕降临…春天再见", "春天再见…错了", "春天再见…然后"];
  const cues = quotes.map(quote => ({ cue: "原分析", quote }));
  const grounded = groundReviewCues(doc, cues);
  assert.deepEqual(grounded.map(c => c.quote), [quotes[0], "", "", quotes[3]]);
  assert.ok(grounded.every(c => c.cue === "原分析"));
});

for (const [field, title, description] of [["标题", "夏日", "简介"], ["简介", "春天", "新版简介"]]) {
  test("仅更新" + field + " 时迟到评审不能写入或删除新缓存", async () => {
    const store = new MemoryStore();
    const old = await seed(store);
    const expected = await reviewCacheIdentity(old);
    const oldReview = await review(old);
    const next = await seed(store, "1", title, description);
    const key = await reviewCacheIdentity(next);
    assert.equal(old.contentHash, next.contentHash);
    assert.notEqual(expected.key, key.key);
    await persistReviewCache(store, key, await review(next));
    const raw = await store.get(key.key);
    await assert.rejects(persistReviewCache(store, expected, oldReview), ScriptUnavailableError);
    await assert.rejects(persistReviewCache(store, { ...key, key: expected.key }, oldReview), ScriptUnavailableError);
    assert.equal(await store.get(key.key), raw);
    assert.deepEqual(await store.list("an-review:"), [key.key]);
  });
}

test("硬删除清除正式及校准评审，原文相同的重建也拒绝旧代际", async () => {
  const store = new MemoryStore();
  const doc = await seed(store);
  const token = await captureScriptGeneration(store, "1");
  const expected = await reviewCacheIdentity(doc);
  const result = await review(doc);
  await persistReviewCache(store, expected, result, token);
  await putJson(store, "eval-" + expected.key + ":model", result);
  await putJson(store, "eval-an-review:11:v1:other", result);
  await deleteScript(store, "1");
  assert.deepEqual(await store.list("eval-an-review:"), ["eval-an-review:11:v1:other"]);
  await seed(store);
  await assert.rejects(persistReviewCache(store, expected, result, token), ScriptUnavailableError);
  assert.deepEqual(await store.list("an-review:"), []);
});

test("批量移出单本失败不中断，其余可按成功列表撤销", async () => {
  const store = new MemoryStore();
  const app = createApp({ store, config });
  const ids = ["1", "2", "3"];
  for (const id of ids) { await seed(store, id); await addToLibrary(store, slug, id); }
  const del = store.delete.bind(store);
  vi.spyOn(store, "delete").mockImplementation(async key => {
    if (key === "lib:__shared__:2") throw Error("磁盘错误");
    return del(key);
  });
  const send = (route: string, ids: string[]) => app.request("/api/scripts/" + route, {
    method: "POST", headers: { authorization: "Bearer local" }, body: JSON.stringify({ ids }),
  });
  const res = await send("remove", ids);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: false, removed: ["1", "3"], failed: ["2"] });
  assert.deepEqual((await listLibraryScripts(store, slug)).map(s => s.id), ["2"]);
  assert.deepEqual(await (await send("restore", ["1", "3"])).json(), { ok: true, restored: ["1", "3"] });
  assert.deepEqual(await (await send("remove", ["1"])).json(), { ok: true, removed: ["1"], failed: [] });
});

test("书架枚举后条目消失则跳过，全库列表只列一次 script 键", async () => {
  const store = new MemoryStore();
  await seed(store);
  await addToLibrary(store, slug, "1");
  const read = store.get.bind(store);
  vi.spyOn(store, "get").mockImplementation(async key => key.startsWith("lib:") ? null : read(key));
  assert.deepEqual(await listLibraryScripts(store, slug), []);
  const list = vi.spyOn(store, "list");
  assert.equal((await listAllScripts(store)).length, 1);
  assert.equal(list.mock.calls.filter(([ns]) => ns === "script:").length, 1);
});

test("书架按精确本号查找共享索引，跳过相近本号，封面变更后立即刷新 ETag", async () => {
  const store = new MemoryStore();
  for (const id of ["1", "11", "110"]) {
    await seed(store, id);
    if (id !== "110") await addToLibrary(store, slug, id);
  }
  await putJson(store, "ann:110:v4:other", {});
  await putJson(store, "tags:110", { era: "modern", genres: ["drama"] });
  await putJson(store, "cover:110", { url: "other" });
  await putJson(store, "tags:11", { era: "ancient", genres: ["sad"] });
  await putJson(store, "cover:1", { url: "first" });
  const app = createApp({ store, config });
  const headers = { authorization: "Bearer local" };
  const reads = vi.spyOn(store, "get");
  const first = await app.request("/api/scripts", { headers });
  const etag = first.headers.get("etag");
  assert.ok(etag);
  const shelf = await first.json() as Array<{ id: string; cover?: string; tags: { era: string } | null }>;
  const byId = new Map(shelf.map(item => [item.id, item]));
  assert.equal(byId.size, 2);
  assert.equal(byId.get("1")?.cover, "first");
  assert.equal(byId.get("1")?.tags, null);
  assert.equal(byId.get("11")?.cover, undefined);
  assert.equal(byId.get("11")?.tags?.era, "ancient");
  assert.deepEqual(reads.mock.calls.map(([key]) => key).filter(key => /^(?:ann(?:-meta)?|tags|cover):/.test(key)).sort(),
    ["cover:1", "tags:11"]);
  await putJson(store, "cover:1", { url: "second" });
  const changed = await app.request("/api/scripts", { headers: { ...headers, "if-none-match": etag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), etag);
});

test("同用户并发列表共享读取，写入后不复用旧请求，结果互不污染", async () => {
  const store = new MemoryStore();
  await seed(store);
  await addToLibrary(store, slug, "1");
  const hold = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const read = store.get.bind(store);
  vi.spyOn(store, "get").mockImplementation(async key => {
    if (key === "script-meta:1") { entered.resolve(); await hold.promise; }
    return read(key);
  });
  const list = vi.spyOn(store, "list");
  const first = listLibraryScripts(store, slug);
  const second = listLibraryScripts(store, slug);
  await entered.promise;
  assert.equal(list.mock.calls.filter(([prefix]) => prefix.startsWith("lib:")).length, 1);
  await removeFromLibrary(store, slug, "1");
  assert.deepEqual(await listLibraryScripts(store, slug), []);
  hold.resolve();
  const [a, b] = await Promise.all([first, second]);
  a[0].roleNames.push("不能共享");
  assert.deepEqual(b[0].roleNames, []);
});

test("启动清理按命名空间各扫描一次，保留每本最新缓存和枚举后新写入的正式键", async () => {
  const store = new MemoryStore();
  const first = await seed(store);
  await seed(store, "2");
  const identity = await reviewCacheIdentity(first);
  for (const id of ["1", "2"]) {
    for (const ns of ["ann", "an", "an-review"]) {
      for (const date of ["2020", "2021"]) await putJson(store, ns + ":" + id + ":" + date, { generatedAt: date });
    }
  }
  const list = store.list.bind(store);
  const calls = vi.spyOn(store, "list").mockImplementation(async prefix => {
    const keys = await list(prefix);
    if (prefix === "an-review:") await putJson(store, identity.key, { ...await review(first), inputFingerprint: identity.inputFingerprint });
    return keys;
  });
  const stats = await consolidateGeneratedCaches(store);
  assert.deepEqual(stats, { scripts: 2, removed: 5, failed: 0 });
  assert.deepEqual(calls.mock.calls.flat(), ["ann:", "an:", "an-review:", "an-aistyle:"]);
  assert.ok(await store.get(identity.key));
  assert.deepEqual(await list("ann:2:"), ["ann:2:2021"]);
});

test("解析缓存按字节拒绝超大项，命中更新 LRU，硬删除后同值不复用", async () => {
  const store = new MemoryStore();
  const doc = await seed(store);
  const raw = await store.get("script:1");
  const meta = await loadScriptMeta(store, "1");
  const snapshot = await readCachedScriptDoc(store, "1");
  assert.equal(await readCachedScriptDoc(store, "1"), snapshot);
  const big = { ...doc, id: "huge", description: "字".repeat(1_050_000) };
  await putJson(store, "script:huge", big);
  assert.notEqual(await readCachedScriptDoc(store, "huge"), await readCachedScriptDoc(store, "huge"));
  const metaRaw = await store.get("script-meta:1");
  await deleteScript(store, "1");
  await store.put("script:1", raw!);
  await store.put("script-meta:1", metaRaw!);
  assert.notEqual(await readCachedScriptDoc(store, "1"), snapshot);
  assert.notEqual(await loadScriptMeta(store, "1"), meta);
  const load = async (id: string) => {
    await putJson(store, "script:" + id, { ...doc, id, description: "文".repeat(470_000) });
    return readCachedScriptDoc(store, id);
  };
  const a = await load("a"), b = await load("b");
  for (let i = 0; i < 15; i++) await load("entry" + i);
  assert.equal(await readCachedScriptDoc(store, "a"), a);
  await load("overflow");
  assert.equal(await readCachedScriptDoc(store, "a"), a);
  assert.notEqual(await readCachedScriptDoc(store, "b"), b);
});

test("旧三参数评审提交也区分同本同正文重建前后的快照，持久化键保持不变", async () => {
  const store = new MemoryStore();
  const old = await seed(store);
  const before = await reviewCacheIdentity(old);
  await deleteScript(store, old.id);
  const fresh = await seed(store);
  const after = await reviewCacheIdentity(fresh);
  assert.equal(after.key, before.key);
  const result = await review(fresh);
  await persistReviewCache(store, after, result);
  const raw = await store.get(after.key);
  await assert.rejects(persistReviewCache(store, before, await review(old)), ScriptUnavailableError);
  assert.equal(await store.get(after.key), raw);
  assert.equal(Object.hasOwn(JSON.parse(raw!), "epoch"), false);
  assert.equal(Object.hasOwn(JSON.parse((await store.get("script:1"))!), "epoch"), false);
});

test("多用户并发打开同一本走共享读锁，不相互串行阻塞", async () => {
  const store = new MemoryStore();
  await seed(store, "1");
  const slugs = Array.from({ length: 8 }, (_, i) => `user-${i}`);
  for (const s of slugs) await putJson(store, `user:${s}`, { enabled: true, credentialVersion: 0 });
  const origPut = store.put.bind(store);
  let active = 0;
  let peak = 0;
  vi.spyOn(store, "put").mockImplementation(async (key, value) => {
    if (key.startsWith("lib:")) {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 15));
      try {
        return await origPut(key, value);
      } finally {
        active -= 1;
      }
    }
    return origPut(key, value);
  });
  await Promise.all(slugs.map((s) => touchLibraryRead(store, s, "1")));
  assert.ok(peak > 1, `期望多用户并发打开并行落盘，但 peak=${peak}`);
});

test("同序号离线重放幂等跳过，不覆盖其他标签页较新进度也不产生磁盘写入", async () => {
  const store = new MemoryStore();
  await seed(store, "1");
  await addToLibrary(store, slug, "1");
  const first = await updateLibraryProgress(store, slug, "1", { i: 10, p: 20 }, { session: "tab-a", seq: 1 });
  assert.equal(first?.readPos?.i, 10);
  const second = await updateLibraryProgress(store, slug, "1", { i: 80, p: 65 }, { session: "tab-b", seq: 1 });
  assert.equal(second?.readPos?.i, 80);

  const puts = vi.spyOn(store, "put");
  const replay = await updateLibraryProgress(store, slug, "1", { i: 10, p: 20 }, { session: "tab-a", seq: 1 });
  assert.equal(replay?.readPos?.i, 80);
  assert.equal(replay?.readPos?.p, 65);
  assert.equal(puts.mock.calls.length, 0);
});

test("同号删后重建拒绝旧快照写回书架；HEAD /api/scripts/:id 不产生副作用", async () => {
  const store = new MemoryStore();
  const app = createApp({ store, config });
  const headers = { authorization: "Bearer local" };
  const doc1 = await seed(store, "1", "旧版");
  const gen1 = await captureScriptGeneration(store, "1");

  const head = await app.request("/api/scripts/1", { method: "HEAD", headers });
  assert.equal(head.status, 200);
  assert.equal(await readLibraryEntry(store, slug, "1"), null);

  await deleteScript(store, "1");
  await seed(store, "1", "新版");
  await assert.rejects(
    touchLibraryRead(store, slug, "1", { epoch: gen1.epoch, contentHash: doc1.contentHash }),
    ScriptUnavailableError,
  );
  assert.equal(await readLibraryEntry(store, slug, "1"), null);
});

test("书架列表响应缓存命中 304 零 store 读取，写入后立即失效", async () => {
  const store = new MemoryStore();
  const app = createApp({ store, config });
  const headers = { authorization: "Bearer local" };
  await seed(store, "1", "初始标题");
  await addToLibrary(store, slug, "1");

  const first = await app.request("/api/scripts", { headers });
  assert.equal(first.status, 200);
  const etag = first.headers.get("etag")!;
  assert.ok(etag);

  const gets = vi.spyOn(store, "get");
  const lists = vi.spyOn(store, "list");
  const hit = await app.request("/api/scripts", { headers: { ...headers, "if-none-match": etag } });
  assert.equal(hit.status, 304);
  assert.equal(gets.mock.calls.length, 0);
  assert.equal(lists.mock.calls.length, 0);

  await seed(store, "2", "新加剧本");
  await addToLibrary(store, slug, "2");
  const miss = await app.request("/api/scripts", { headers: { ...headers, "if-none-match": etag } });
  assert.equal(miss.status, 200);
  assert.equal((await miss.json()).length, 2);
});
