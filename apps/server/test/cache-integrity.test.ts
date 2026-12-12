import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { analysisCacheIdentity, persistAnalysisCache } from "../src/core/analysis-cache.ts";
import { pruneOtherEntries } from "../src/core/latest-cache.ts";
import type { ScriptDoc } from "../src/types.ts";
import { CachedStore } from "../src/storage/cached-store.ts";
import { putJson } from "../src/storage/types.ts";
import { MemoryStore } from "./memory-store.ts";

test("慢读跨越旧版本表清空阈值，不能污染新值或已删除的键", async () => {
  for (const operation of ["put", "delete"]) {
    const inner = new MemoryStore();
    const store = new CachedStore(inner, { maxEntries: 2 });
    const release = Promise.withResolvers<string>();
    vi.spyOn(inner, "get").mockReturnValueOnce(release.promise);
    const read = store.get("lib:target");
    if (operation === "put") await store.put("lib:target", "new");
    else await store.delete("lib:target");
    for (let i = 0; i < 8; i++) await store.put(`lib:fill${i}`, "fill");
    release.resolve("stale");
    assert.equal(await read, "stale");
    assert.equal(await store.get("lib:target"), operation === "put" ? "new" : null);
  }
});

test("二分前缀与逐键过滤一致，已有键更新复用目录，新增和删除各触发刷新", async () => {
  const inner = new MemoryStore();
  const keys = ["lib:a", "lib:a:", "lib:a:1", "lib:ab", "lib:a\uffff:2", "lib:中:3", "lib:😀", "lib:\uffff"];
  for (const key of keys) await inner.put(key, "v1");
  const list = vi.spyOn(inner, "list");
  const store = new CachedStore(inner);
  for (const prefix of ["lib:", "lib:a", "lib:a:", "lib:a\uffff", "lib:中", "lib:😀", "lib:0", "lib:\uffff", "lib:no-match"]) {
    assert.deepEqual(await store.list(prefix), keys.filter((key) => key.startsWith(prefix)).sort());
  }
  await store.put("lib:a:1", "v2");
  assert.deepEqual(await store.list("lib:a:"), ["lib:a:", "lib:a:1"]);
  assert.equal(list.mock.calls.length, 1);
  await store.put("lib:a:2", "v3");
  assert.ok((await store.list("lib:a:")).includes("lib:a:2"));
  await store.delete("lib:a:1");
  assert.deepEqual(await store.list("lib:a:"), ["lib:a:", "lib:a:2"]);
  assert.equal(list.mock.calls.length, 3);
});

test("目录更新期间启动的旧扫描不能覆盖最新目录", async () => {
  const inner = new MemoryStore();
  const store = new CachedStore(inner);
  const release = Promise.withResolvers<string[]>();
  vi.spyOn(inner, "list").mockReturnValueOnce(release.promise);
  const old = store.list("lib:");
  await store.put("lib:x", "v");
  assert.deepEqual(await store.list("lib:"), ["lib:x"]);
  release.resolve([]);
  await old;
  assert.deepEqual(await store.list("lib:"), ["lib:x"]);
});

test("正式分析提交后，旧键删除或列举失败不抛错，继续清理其他旧键", async (t) => {
  const store = new MemoryStore();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  t.onTestFinished(() => { warn.mockRestore(); });
  const script: ScriptDoc = {
    id: "1", contentHash: "hash", title: "清理测试", description: "", url: "", source: "upload",
    parserVersion: 13, fetchedAt: "", maybeTruncated: false, roles: [], paragraphs: [],
  };
  await putJson(store, "script:1", script);
  await store.put("an:1:old-a", "a");
  await store.put("an:1:old-b", "b");
  vi.spyOn(store, "delete").mockRejectedValueOnce(new Error("模拟删除失败"));
  const identity = await analysisCacheIdentity(script);
  const saved = await persistAnalysisCache(store, identity, {
    scriptId: "1", contentHash: "hash", promptVersion: identity.promptVersion, model: "fixture",
    configFingerprint: "fixture|pipeline:" + identity.pipelineVersion,
    generatedAt: new Date().toISOString(), overview: "新分析", characters: [], performanceTips: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  assert.equal(await store.get(identity.key), JSON.stringify(saved));
  assert.deepEqual(await store.list("an:1:"), ["an:1:old-a", identity.key].sort());
  vi.spyOn(store, "list").mockRejectedValueOnce(new Error("模拟目录读取失败"));
  assert.equal(await pruneOtherEntries(store, "an", "1", identity.key), 0);
  assert.equal(warn.mock.calls.length, 2);
});
