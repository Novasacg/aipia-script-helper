import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FsStore } from "../src/storage/fs-store.ts";

test("FsStore:读写删与前缀列举", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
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

  // 原子写:覆盖后可读,临时文件不应残留
  await store.put("article:atom", '{"v":1}');
  await store.put("article:atom", '{"v":2}');
  assert.equal(await store.get("article:atom"), '{"v":2}');
  const { readdir } = await import("node:fs/promises");
  const files = await readdir(join(dir, "article"));
  assert.equal(files.some((f) => f.endsWith(".tmp")), false);
});
