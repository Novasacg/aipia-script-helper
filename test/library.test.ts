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
import { PARSER_VERSION } from "../src/core/parser.ts";
import { deleteScript, listLibraryScripts, loadScript } from "../src/core/script-service.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import type { ScriptDoc } from "../src/types.ts";

const ids = (xs: { id: string }[]) => xs.map((x) => x.id).sort();
const seedUsers = async (store: FsStore, ...slugs: string[]) => {
  for (const slug of slugs) {
    await store.put(`user:${slug}`, JSON.stringify({ slug, enabled: true }));
  }
};

test("书架:加入/移出/列举,且用户之间相互独立", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  await seedUsers(store, "alice", "bob");

  for (const id of ["226466", "511967", "up-abc123"]) {
    await store.put(`script:${id}`, JSON.stringify({ id, contentHash: `hash-${id}` }));
  }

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
  await seedUsers(store, "alice", "bob");

  for (const id of ["911", "1911"]) {
    await store.put(`script:${id}`, JSON.stringify({ id, contentHash: `hash-${id}` }));
  }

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
  await store.put("user:charlie", JSON.stringify({ slug: "charlie", enabled: false }));
  await store.put(
    "script:226466",
    JSON.stringify({ id: "226466", parserVersion: PARSER_VERSION, contentHash: "hash-226466" }),
  );
  await store.put(
    "script:511967",
    JSON.stringify({ id: "511967", parserVersion: PARSER_VERSION, contentHash: "hash-511967" }),
  );
  await addToLibrary(store, "bob", "226466"); // bob 已有,迁移应跳过

  const r = await copyAllScriptsToAllUsers(store);
  assert.deepEqual(r, { users: 3, scripts: 2, added: 5 });
  assert.deepEqual(ids(await listLibrary(store, "alice")), ["226466", "511967"]);
  assert.deepEqual(ids(await listLibrary(store, "bob")), ["226466", "511967"]);
  assert.deepEqual(ids(await listLibrary(store, "charlie")), ["226466", "511967"]);

  // 再跑一次不应新增
  assert.equal((await copyAllScriptsToAllUsers(store)).added, 0);
});

test("书架迁移不得吞掉 KV 写入故障", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-fail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  class FailingLibraryStore extends FsStore {
    override async put(key: string, value: string): Promise<void> {
      if (key.startsWith("lib:")) throw new Error("injected library write failure");
      await super.put(key, value);
    }
  }
  const store = new FailingLibraryStore(dir);
  await seedUsers(store, "alice");
  await store.put(
    "script:1",
    JSON.stringify({ id: "1", parserVersion: PARSER_VERSION, contentHash: "hash-1" }),
  );

  await assert.rejects(copyAllScriptsToAllUsers(store), /injected library write failure/);
});

test("书架迁移跳过无原始层且解析版本过期的剧本", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-stale-migration-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  await seedUsers(store, "alice");
  await store.put(
    "script:current",
    JSON.stringify({ id: "current", parserVersion: PARSER_VERSION, contentHash: "current-hash" }),
  );
  await store.put(
    "script:stale",
    JSON.stringify({ id: "stale", parserVersion: PARSER_VERSION - 1, contentHash: "stale-hash" }),
  );

  const result = await copyAllScriptsToAllUsers(store);

  assert.deepEqual(result, { users: 1, scripts: 1, added: 1 });
  assert.deepEqual(ids(await listLibrary(store, "alice")), ["current"]);
  assert.equal(await store.get("lib:alice:stale"), null);
});

test("listLibraryScripts 只返回书架内剧本;deleteScript 级联清书架", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  await seedUsers(store, "alice", "bob");

  const mkDoc = (id: string, title: string): ScriptDoc => ({
    id,
    url: "",
    title,
    description: "",
    source: "upload",
    fetchedAt: "2026-06-13T00:00:00.000Z",
    parserVersion: PARSER_VERSION,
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

test("管理员硬删覆盖正式、历史与评测缓存，不误删相近 id", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-delete-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  await seedUsers(store, "alice");
  const target = "911";
  const neighbor = "1911";
  const namespaces = [
    "ann",
    "an",
    "analysis",
    "an-score",
    "an-aiprob",
    "an-ovw",
    "ann-guide",
    "ann-rag",
    "eval-an",
    "eval-an-aiprob",
  ];
  await store.put(`script:${target}`, JSON.stringify({ id: target, contentHash: "target" }));
  await store.put(`article:${target}`, JSON.stringify({ id: target }));
  await store.put(`script:${neighbor}`, JSON.stringify({ id: neighbor, contentHash: "neighbor" }));
  for (const ns of namespaces) {
    await store.put(`${ns}:${target}:artifact`, JSON.stringify({ scriptId: target }));
    await store.put(`${ns}:${neighbor}:artifact`, JSON.stringify({ scriptId: neighbor }));
  }
  await addToLibrary(store, "alice", target);
  await addToLibrary(store, "alice", neighbor);

  await deleteScript(store, target);
  await deleteScript(store, target);

  assert.equal(await store.get(`script:${target}`), null);
  assert.equal(await store.get(`article:${target}`), null);
  for (const ns of namespaces) {
    assert.deepEqual(await store.list(`${ns}:${target}:`), [], ns);
    assert.equal((await store.list(`${ns}:${neighbor}:`)).length, 1, ns);
  }
  assert.deepEqual(ids(await listLibrary(store, "alice")), [neighbor]);
});

test("管理员硬删先断开 article，单步失败不会导致 script 复活", async (t) => {
  const dirs: string[] = [];
  t.after(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  class OneShotDeleteFailureStore extends FsStore {
    private failed = false;
    private readonly failKey: string;

    constructor(root: string, failKey: string) {
      super(root);
      this.failKey = failKey;
    }

    override async delete(key: string): Promise<void> {
      if (key === this.failKey && !this.failed) {
        this.failed = true;
        throw new Error(`injected delete failure: ${key}`);
      }
      await super.delete(key);
    }
  }

  const doc: ScriptDoc = {
    id: "failure-order",
    url: "",
    title: "删除顺序",
    description: "",
    source: "upload",
    fetchedAt: "2026-06-13T00:00:00.000Z",
    parserVersion: PARSER_VERSION,
    contentHash: "failure-order-hash",
    maybeTruncated: false,
    roles: [],
    paragraphs: [],
  };
  const article = {
    id: doc.id,
    url: doc.url,
    title: doc.title,
    description: doc.description,
    articleHtml: "<p>原始正文</p>",
    source: doc.source,
    fetchedAt: doc.fetchedAt,
  };
  const seed = async (store: FsStore) => {
    await store.put(`article:${doc.id}`, JSON.stringify(article));
    await store.put(`script:${doc.id}`, JSON.stringify(doc));
  };

  const articleFailDir = await mkdtemp(join(tmpdir(), "pia-delete-article-fail-"));
  dirs.push(articleFailDir);
  const articleFailStore = new OneShotDeleteFailureStore(articleFailDir, `article:${doc.id}`);
  await seed(articleFailStore);
  await assert.rejects(deleteScript(articleFailStore, doc.id), /injected delete failure/);
  assert.notEqual(await articleFailStore.get(`article:${doc.id}`), null);
  assert.deepEqual(await loadScript(articleFailStore, doc.id), doc);

  const scriptFailDir = await mkdtemp(join(tmpdir(), "pia-delete-script-fail-"));
  dirs.push(scriptFailDir);
  const scriptFailStore = new OneShotDeleteFailureStore(scriptFailDir, `script:${doc.id}`);
  await seed(scriptFailStore);
  await assert.rejects(deleteScript(scriptFailStore, doc.id), /injected delete failure/);
  assert.equal(await scriptFailStore.get(`article:${doc.id}`), null);
  assert.deepEqual(await loadScript(scriptFailStore, doc.id), doc);

  // 第二次重试完成硬删后,article 已不在,后续读取也无法重建。
  await deleteScript(scriptFailStore, doc.id);
  assert.equal(await loadScript(scriptFailStore, doc.id), null);
  assert.equal(await scriptFailStore.get(`script:${doc.id}`), null);
});

test("loadScript:parserVersion 落后且无原始层时不返回过期 doc", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-lib-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);

  await store.put(
    "script:stale",
    JSON.stringify({
      id: "stale",
      url: "",
      title: "旧解析",
      description: "",
      source: "upload",
      fetchedAt: "2026-06-13T00:00:00.000Z",
      parserVersion: PARSER_VERSION - 1,
      contentHash: "old",
      maybeTruncated: false,
      roles: [],
      paragraphs: [],
    }),
  );

  assert.equal(await loadScript(store, "stale"), null);
});
