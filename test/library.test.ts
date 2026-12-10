import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  addToLibrary,
  copyAllScriptsToAllUsers,
  listLibrary,
  removeFromLibrary,
  removeIdFromAllLibraries,
} from "../src/core/library.ts";
import { deleteScript, listLibraryScripts } from "../src/core/script-service.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import type { ScriptDoc } from "../src/types.ts";

const ids = (xs: { id: string }[]) => xs.map((x) => x.id).sort();

test("书架:加入/移出/列举,且用户之间相互独立", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);

  await addToLibrary(store, "alice", "226466");
  await addToLibrary(store, "alice", "511967");
  await addToLibrary(store, "bob", "226466");

  assert.deepEqual(ids(await listLibrary(store, "alice")), ["226466", "511967"]);
  assert.deepEqual(ids(await listLibrary(store, "bob")), ["226466"]);

  // 幂等:重复加入不报错也不重复
  await addToLibrary(store, "alice", "226466");
  assert.equal((await listLibrary(store, "alice")).length, 2);

  // 移出只影响自己的书架
  await removeFromLibrary(store, "alice", "226466");
  assert.deepEqual(ids(await listLibrary(store, "alice")), ["511967"]);
  assert.deepEqual(ids(await listLibrary(store, "bob")), ["226466"]);

  // 特殊身份 slug(含双下划线)与 up- 前缀 id 的 key 也安全
  await addToLibrary(store, "__shared__", "up-abc123");
  assert.deepEqual(ids(await listLibrary(store, "__shared__")), ["up-abc123"]);
});

test("书架:删本体时清掉所有人的悬挂索引,相近 id 不被误删", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);

  await addToLibrary(store, "alice", "911");
  await addToLibrary(store, "bob", "911");
  await addToLibrary(store, "alice", "1911"); // 后缀相近,不应被 911 的清理误删

  await removeIdFromAllLibraries(store, "911");
  assert.deepEqual(ids(await listLibrary(store, "alice")), ["1911"]);
  assert.deepEqual(ids(await listLibrary(store, "bob")), []);
});

test("书架:迁移把现有剧本复制给所有用户(幂等)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);

  await store.put("user:alice", JSON.stringify({ slug: "alice" }));
  await store.put("user:bob", JSON.stringify({ slug: "bob" }));
  await store.put("script:226466", JSON.stringify({ id: "226466" }));
  await store.put("script:511967", JSON.stringify({ id: "511967" }));
  await addToLibrary(store, "bob", "226466"); // bob 已有,迁移应跳过

  const r = await copyAllScriptsToAllUsers(store);
  assert.deepEqual(r, { users: 2, scripts: 2, added: 3 });
  assert.deepEqual(ids(await listLibrary(store, "alice")), ["226466", "511967"]);
  assert.deepEqual(ids(await listLibrary(store, "bob")), ["226466", "511967"]);

  // 再跑一次不应新增
  assert.equal((await copyAllScriptsToAllUsers(store)).added, 0);
});

test("listLibraryScripts 只返回书架内剧本;deleteScript 级联清书架", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);

  const mkDoc = (id: string, title: string): ScriptDoc => ({
    id,
    url: "",
    title,
    description: "",
    source: "upload",
    fetchedAt: "2026-06-13T00:00:00.000Z",
    parserVersion: 1,
    contentHash: `hash${id}`,
    maybeTruncated: false,
    roles: [],
    paragraphs: [],
  });
  await store.put("script:111", JSON.stringify(mkDoc("111", "甲")));
  await store.put("script:222", JSON.stringify(mkDoc("222", "乙")));
  await addToLibrary(store, "alice", "111"); // 222 不在 alice 书架

  const list = await listLibraryScripts(store, "alice");
  assert.deepEqual(list.map((s) => s.id), ["111"]);
  assert.equal(list[0].title, "甲");

  // 彻底删除本体 → 所有人书架里的该索引一并清除
  await addToLibrary(store, "bob", "111");
  await deleteScript(store, "111");
  assert.equal(await store.get("script:111"), null);
  assert.deepEqual(ids(await listLibrary(store, "alice")), []);
  assert.deepEqual(ids(await listLibrary(store, "bob")), []);
});
