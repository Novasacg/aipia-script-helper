import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "vite-plus/test";
import {
  addToLibrary,
  copyAllScriptsToAllUsers,
  listLibrary,
  removeFromLibrary,
  removeIdFromAllLibraries,
} from "../src/core/library.ts";
import { deleteScript, ingestPage, listLibraryScripts } from "../src/core/script-service.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import { createUser } from "../src/core/users.ts";

const ids = (xs: { id: string }[]) => xs.map((x) => x.id).sort();

async function libraryFixture(t: TestContext, scriptIds: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  for (const name of ["alice", "bob"]) {
    const user = await createUser(store, { name, password: "test-only", dailyLimit: null, isAdmin: false });
    assert.ok(!("error" in user));
  }
  for (const id of scriptIds) {
    await ingestPage(store, {
      id,
      source: "upload",
      fullHtml: `<title>测试本 ${id}</title><div class="xj-article"><p class="xj-paragraph" type="conversation" label="甲">甲：请进。</p></div>`,
    });
  }
  return store;
}

test("书架:加入/移出/列举,且用户之间相互独立", async (t) => {
  const store = await libraryFixture(t, ["226466", "511967", "up-abc123"]);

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
  const store = await libraryFixture(t, ["911", "1911"]);

  await addToLibrary(store, "alice", "911");
  await addToLibrary(store, "bob", "911");
  await addToLibrary(store, "alice", "1911"); // 后缀相近,不应被 911 的清理误删

  await removeIdFromAllLibraries(store, "911");
  assert.deepEqual(ids(await listLibrary(store, "alice")), ["1911"]);
  assert.deepEqual(ids(await listLibrary(store, "bob")), []);
});

test("书架:迁移把现有剧本复制给所有用户(幂等)", async (t) => {
  const store = await libraryFixture(t, ["226466", "511967"]);

  await addToLibrary(store, "bob", "226466"); // bob 已有,迁移应跳过

  const r = await copyAllScriptsToAllUsers(store);
  assert.deepEqual(r, { users: 2, scripts: 2, added: 3 });
  assert.deepEqual(ids(await listLibrary(store, "alice")), ["226466", "511967"]);
  assert.deepEqual(ids(await listLibrary(store, "bob")), ["226466", "511967"]);

  // 再跑一次不应新增
  assert.equal((await copyAllScriptsToAllUsers(store)).added, 0);
});

test("listLibraryScripts 只返回书架内剧本;deleteScript 级联清书架", async (t) => {
  const store = await libraryFixture(t, ["111", "222"]);

  await addToLibrary(store, "alice", "111"); // 222 不在 alice 书架

  const list = await listLibraryScripts(store, "alice");
  assert.deepEqual(list.map((s) => s.id), ["111"]);
  assert.equal(list[0].title, "测试本 111");

  // 彻底删除本体 → 所有人书架里的该索引一并清除
  await addToLibrary(store, "bob", "111");
  await deleteScript(store, "111");
  assert.equal(await store.get("script:111"), null);
  assert.deepEqual(ids(await listLibrary(store, "alice")), []);
  assert.deepEqual(ids(await listLibrary(store, "bob")), []);
});
