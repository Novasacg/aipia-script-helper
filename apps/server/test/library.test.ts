import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "vite-plus/test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import {
  annotationCacheIdentity,
  annotationCacheKey,
  persistAnnotationCache,
} from "../src/core/annotation-cache.ts";
import { ANNOTATION_PIPELINE_VERSION } from "../src/core/annotator.ts";
import {
  addToLibrary,
  copyAllScriptsToAllUsers,
  listLibrary,
  removeFromLibrary,
  removeIdFromAllLibraries,
} from "../src/core/library.ts";
import { PROMPT_VERSION } from "../src/core/prompt.ts";
import { deleteScript, ingestPage, listLibraryScripts, loadScript } from "../src/core/script-service.ts";
import { createSession, createUser } from "../src/core/users.ts";
import { buildCsp } from "../src/http/csp.ts";
import { CachedStore } from "../src/storage/cached-store.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import type { KVStore } from "../src/storage/types.ts";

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
  assert.equal(await store.get("script-meta:111"), null);
  assert.equal(await store.get("ann-meta:111"), null);
  assert.deepEqual(ids(await listLibrary(store, "alice")), []);
  assert.deepEqual(ids(await listLibrary(store, "bob")), []);
});

test("listLibraryScripts 命中 script-meta/ann-meta 时零读取正文与标注大文件", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-meta-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const fsStore = new FsStore(dir);
  const reads: string[] = [];
  const spyStore: KVStore = {
    get: async (key) => {
      reads.push(key);
      return fsStore.get(key);
    },
    put: (key, value) => fsStore.put(key, value),
    delete: (key) => fsStore.delete(key),
    list: (prefix) => fsStore.list(prefix),
  };

  const user = await createUser(spyStore, { name: "alice", password: "test-only", dailyLimit: null, isAdmin: false });
  assert.ok(!("error" in user));
  await ingestPage(spyStore, {
    id: "3001",
    source: "upload",
    fullHtml: `<title>元信息本</title><div class="xj-article"><p class="xj-paragraph" type="conversation" label="林夏">林夏：今晚雨很大。</p></div>`,
  });
  await addToLibrary(spyStore, "alice", "3001");
  const doc = await loadScript(spyStore, "3001");
  assert.ok(doc);
  const identity = await annotationCacheIdentity(doc);
  const annKey = await annotationCacheKey("3001", identity);
  await persistAnnotationCache(
    spyStore,
    annKey,
    {
      scriptId: "3001",
      contentHash: doc.contentHash,
      promptVersion: PROMPT_VERSION,
      model: "test-model",
      configFingerprint: `test|pipeline:${ANNOTATION_PIPELINE_VERSION}`,
      generatedAt: new Date().toISOString(),
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      items: { [doc.paragraphs[0]!.id]: { performance: "轻声", scene: "雨夜", subtext: "担心" } },
      skipped: [],
      complete: true,
    },
    { force: false, aborted: false, outcome: "completed" },
  );

  // 新建冷缓存实例模拟服务重启后首次拉取书架:应只读 script-meta 与 ann-meta,不触碰 script:/ann: 大文件
  reads.length = 0;
  const coldStore = new CachedStore(spyStore);
  const list = await listLibraryScripts(coldStore, "alice");
  assert.equal(list.length, 1);
  assert.equal(list[0]!.title, "元信息本");
  assert.equal(list[0]!.dialogueCount, 1);
  assert.equal(list[0]!.hasAnnotations, true);
  assert.deepEqual(
    reads.filter((k) => k.startsWith("script:") || k.startsWith("ann:")),
    [],
    "冷启动查书架不应读取 script: 或 ann: 大文件",
  );

  // 兼容无元数据索引的旧数据:首次回填一次后,后续查询同样不再读大文件
  await fsStore.delete("script-meta:3001");
  await fsStore.delete("ann-meta:3001");
  const legacyColdStore = new CachedStore(spyStore);
  const backfilled = await listLibraryScripts(legacyColdStore, "alice");
  assert.equal(backfilled[0]!.hasAnnotations, true);
  reads.length = 0;
  const afterBackfill = await listLibraryScripts(new CachedStore(spyStore), "alice");
  assert.equal(afterBackfill[0]!.hasAnnotations, true);
  assert.deepEqual(reads.filter((k) => k.startsWith("script:") || k.startsWith("ann:")), []);
});

test("GET /api/scripts 与词表接口支持 ETag 304 并在变更后刷新", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-etag-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const store = new CachedStore(new FsStore(dir));
  const user = await createUser(store, { name: "reader", password: "test-only", dailyLimit: null, isAdmin: false });
  assert.ok(!("error" in user));
  const token = await createSession(store, user.slug);
  await ingestPage(store, {
    id: "4001",
    source: "upload",
    fullHtml: `<title>初版剧本</title><div class="xj-article"><p class="xj-paragraph" type="conversation" label="甲">甲：测试台词。</p></div>`,
  });
  await addToLibrary(store, user.slug, "4001");

  const app = createApp({ store, config: loadConfig({ DATA_DIR: dir }) });
  const headers = { authorization: `Bearer ${token}` };
  const first = await app.request("/api/scripts", { headers });
  assert.equal(first.status, 200);
  const etag = first.headers.get("etag");
  assert.ok(etag);
  const items = (await first.json()) as Array<Record<string, unknown>>;
  assert.equal(items.length, 1);
  assert.equal("paragraphCount" in items[0]!, false);
  assert.equal("fetchedAt" in items[0]!, false);
  assert.equal(items[0]!.dialogueCount, 1);

  const notModified = await app.request("/api/scripts", {
    headers: { ...headers, "if-none-match": etag },
  });
  assert.equal(notModified.status, 304);

  await ingestPage(store, {
    id: "4002",
    source: "upload",
    fullHtml: `<title>新增剧本</title><div class="xj-article"><p class="xj-paragraph" type="conversation" label="乙">乙：第二本。</p></div>`,
  });
  await addToLibrary(store, user.slug, "4002");
  const updated = await app.request("/api/scripts", {
    headers: { ...headers, "if-none-match": etag },
  });
  assert.equal(updated.status, 200);
  assert.notEqual(updated.headers.get("etag"), etag);
  assert.equal(((await updated.json()) as unknown[]).length, 2);

  const vocab1 = await app.request("/api/tags/vocabulary", { headers });
  assert.equal(vocab1.status, 200);
  const vocabEtag = vocab1.headers.get("etag");
  assert.ok(vocabEtag);
  const vocab304 = await app.request("/api/tags/vocabulary", {
    headers: { ...headers, "if-none-match": vocabEtag },
  });
  assert.equal(vocab304.status, 304);
});

for (const page of ["index", "login", "admin", "studio"]) {
  test(`${page}.html 内联启动脚本哈希与 CSP 一致`, async () => {
    const html = await readFile(join(process.cwd(), `public/${page}.html`), "utf8");
    const csp = buildCsp();
    const scripts = [...html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.equal(scripts.length, page === "index" ? 2 : 1);
    for (const [, script] of scripts) {
      const hash = createHash("sha256").update(script!, "utf8").digest("base64");
      assert.ok(csp.includes(`'sha256-${hash}'`), `${page}.html 的内联脚本缺少 CSP 哈希 ${hash}`);
    }
  });
}

test("前端静态资源 ?v= 版本号在 HTML 与 JS 导入之间保持一致", async () => {
  const publicDir = join(process.cwd(), "public");
  const htmlFiles = (await readdir(publicDir)).filter((f) => f.endsWith(".html"));
  const jsFiles = (await readdir(join(publicDir, "js"))).filter((f) => f.endsWith(".js"));
  const seen = new Map<string, Map<string, string[]>>();
  const record = (asset: string, version: string, source: string) => {
    let byVersion = seen.get(asset);
    if (!byVersion) {
      byVersion = new Map();
      seen.set(asset, byVersion);
    }
    const list = byVersion.get(version) ?? [];
    list.push(source);
    byVersion.set(version, list);
  };

  for (const file of htmlFiles) {
    const content = await readFile(join(publicDir, file), "utf8");
    for (const m of content.matchAll(/(?:href|src)="(\/(?:js|css)\/[A-Za-z0-9._-]+\.(?:js|css))\?v=([A-Za-z0-9._-]+)"/g)) {
      record(m[1]!, m[2]!, `public/${file}`);
    }
  }
  for (const file of jsFiles) {
    const content = await readFile(join(publicDir, "js", file), "utf8");
    for (const m of content.matchAll(/["'](\.\/[A-Za-z0-9._-]+\.js)\?v=([A-Za-z0-9._-]+)["']/g)) {
      record(`/js/${m[1]!.slice(2)}`, m[2]!, `public/js/${file}`);
    }
    for (const m of content.matchAll(/["'](\/(?:js|css)\/[A-Za-z0-9._-]+\.(?:js|css))\?v=([A-Za-z0-9._-]+)["']/g)) {
      record(m[1]!, m[2]!, `public/js/${file}`);
    }
  }

  const conflicts: string[] = [];
  for (const [asset, versions] of seen) {
    if (versions.size > 1) {
      const detail = [...versions.entries()].map(([v, srcs]) => `v=${v}(${srcs.join(",")})`).join(" vs ");
      conflicts.push(`${asset}: ${detail}`);
    }
  }
  assert.deepEqual(conflicts, [], `发现不一致的 ?v= 资源版本: ${conflicts.join("; ")}`);
});
