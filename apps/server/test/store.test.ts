import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import { CachedStore } from "../src/storage/cached-store.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import type { KVStore } from "../src/storage/types.ts";

test("FsStore:读写删与前缀列举", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-store-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);

  assert.equal(await store.get("article:1"), null);
  await store.put("article:1", "A");
  await store.put("ann:1:abcd1234", "X");
  await store.put("ann:1:ffff0000", "Y");
  await store.put("ann:2:abcd1234", "Z");
  assert.equal(await store.get("article:1"), "A");

  assert.deepEqual(await store.list("ann:1:"), ["ann:1:abcd1234", "ann:1:ffff0000"]);
  assert.deepEqual(await store.list("article:"), ["article:1"]);

  await store.delete("article:1");
  assert.equal(await store.get("article:1"), null);
  await store.delete("article:1"); // 幂等

  // 路径穿越防护:名字被编码,不会逃出目录
  await store.put("config:../../evil", "nope");
  assert.equal(await store.get("config:../../evil"), "nope");
  assert.deepEqual(await store.list("config:"), ["config:../../evil"]);

  await assert.rejects(() => store.put("no-colon", "x"));
  await assert.rejects(() => store.put("Bad:ns", "x"));
});

test("CachedStore:大对象淘汰不驱逐小热区,并发读合并且写穿立即失效", async () => {
  const backing = new Map<string, string>();
  let getCalls = 0;
  let listCalls = 0;
  let releasePendingRead: (() => void) | null = null;
  const inner: KVStore = {
    async get(key) {
      getCalls++;
      if (key === "script:slow" && releasePendingRead === null) {
        await new Promise<void>((resolve) => {
          releasePendingRead = resolve;
        });
      }
      return backing.get(key) ?? null;
    },
    async put(key, value) {
      backing.set(key, value);
    },
    async delete(key) {
      backing.delete(key);
    },
    async list(prefix) {
      listCalls++;
      return [...backing.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
  };

  // 小桶 4 KB + 大桶 12 KB,单条大对象 6 KB
  const store = new CachedStore(inner, {
    maxBytes: 16 * 1024,
    smallMaxBytes: 4 * 1024,
    smallEntryBytes: 1024,
    maxEntryBytes: 10 * 1024,
  });

  await store.put("lib:alice:1", JSON.stringify({ id: "1", addedAt: "2026-01-01T00:00:00Z" }));
  await store.put("script-meta:1", JSON.stringify({ id: "1", title: "测试" }));
  // 写入多条大对象冲刷大桶(> 12 KB),不应驱逐小桶热元数据
  for (let i = 0; i < 6; i++) {
    await store.put(`script:big-${i}`, "x".repeat(3000));
  }
  getCalls = 0;
  assert.ok(await store.get("lib:alice:1"));
  assert.ok(await store.get("script-meta:1"));
  assert.equal(getCalls, 0, "大对象冲刷不应驱逐小热区键");

  // 并发读同一冷键应合并为一次底层读取(single-flight)
  backing.set("script:slow", "v1");
  getCalls = 0;
  const p1 = store.get("script:slow");
  const p2 = store.get("script:slow");
  assert.equal(getCalls, 1);
  releasePendingRead!();
  assert.deepEqual(await Promise.all([p1, p2]), ["v1", "v1"]);

  // 并发 list 同命名空间合并为一次底层扫描
  listCalls = 0;
  const [l1, l2] = await Promise.all([store.list("script:"), store.list("script:big-")]);
  assert.equal(listCalls, 1);
  assert.ok(l1.includes("script:slow"));
  assert.equal(l2.length, 6);

  // 写穿后读到最新值且刷新 list 缓存
  await store.put("script:slow", "v2");
  assert.equal(await store.get("script:slow"), "v2");
});

test("CachedStore:写/删期间发起的慢读绝不能覆盖已提交的新值", async () => {
  let resolveRead: ((v: string | null) => void) | null = null;
  let resolveWrite: (() => void) | null = null;
  let resolveDel: (() => void) | null = null;
  const inner: KVStore = {
    get: () => new Promise((r) => { resolveRead = r; }),
    put: () => new Promise<void>((r) => { resolveWrite = r; }),
    delete: () => new Promise<void>((r) => { resolveDel = r; }),
    list: async () => [],
  };
  const store = new CachedStore(inner);

  const w = store.put("script:race", "new");
  const r = store.get("script:race");
  resolveWrite!();
  await w;
  resolveRead!("old");
  await r;
  assert.equal(await store.get("script:race"), "new");

  resolveRead = null;
  const d = store.delete("script:race");
  const r2 = store.get("script:race");
  resolveDel!();
  await d;
  resolveRead!("new");
  await r2;
  assert.equal(await store.get("script:race"), null);
});
