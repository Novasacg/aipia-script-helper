import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vite-plus/test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { AutoTagger } from "../src/core/auto-tag.ts";
import { rotateBookmarkletToken } from "../src/core/bookmarklet-token.ts";
import { generateClutter, saveClutter } from "../src/core/clutter.ts";
import { loadCover } from "../src/core/covers.ts";
import { notifyScriptSaved } from "../src/core/script-events.ts";
import { ScriptUnavailableError } from "../src/core/script-lifecycle.ts";
import { deleteScript, ingestPage } from "../src/core/script-service.ts";
import {
  getSuggestion, reviewSuggestion, submitSuggestion, SuggestionChangedError, TagsChangedError,
} from "../src/core/tag-suggestions.ts";
import { generateTags, loadTags, saveAiTags, saveManualTags, type TagValue } from "../src/core/tags.ts";
import { createSession, createUser } from "../src/core/users.ts";
import { CachedStore } from "../src/storage/cached-store.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import { putJson, type KVStore } from "../src/storage/types.ts";
import { MemoryStore } from "./memory-store.ts";

const config = loadConfig({});
const manual: TagValue = { era: "modern", subEra: null, genres: ["daily"] };
const empty = { era: null, subEra: null, genres: [] };
const fake = (value: unknown) => ({
  complete: async () => ({
    text: JSON.stringify(value), truncated: false,
    usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }),
});
const seed = (store: KVStore, title = "原版") => ingestPage(store, {
  id: "1", source: "bookmarklet", fullHtml: "<title>" + title + '</title><div class="xj-article"><p>第一句。</p></div>',
});

async function fixture() {
  const store = new MemoryStore();
  const user = await createUser(store, { name: "admin", password: "only-test", dailyLimit: 0, isAdmin: true });
  assert.ok(!("error" in user));
  const token = await createSession(store, user.slug, user);
  const app = createApp({ store, config });
  await seed(store);
  const request = (path: string, method = "GET", body?: unknown) => app.request("/api/" + path, {
    method, headers: { authorization: "Bearer " + token },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { store, app, request, user };
}

test("损坏 JSON、非对象和缺字段不能清空人工标签，显式空值可以清空", async () => {
  const { store, request } = await fixture();
  const original = await saveManualTags(store, "1", manual, "编辑");
  for (const bad of ["{", "null", "[]", 0, {}, { era: null, genres: [] }, { ...empty, genres: [[]] }]) {
    assert.equal((await request("admin/scripts/1/tags", "PUT", bad)).status, 400);
    assert.equal((await request("scripts/1/tag-suggestions", "POST", bad)).status, 400);
    assert.deepEqual(await loadTags(store, "1"), original);
  }
  assert.deepEqual(await store.list("tagsug:"), []);
  assert.equal((await request("admin/scripts/1/tags", "PUT", empty)).status, 200);
  assert.deepEqual((await loadTags(store, "1"))?.genres, []);
  assert.equal((await loadTags(store, "1"))?.era, null);
});

test("书签请求空正文返回 422，长编号返回 400，管理员允许更新封面", async () => {
  const { store, request, app, user } = await fixture();
  const { token } = await rotateBookmarkletToken(store, user.slug);
  const send = (id: string) => app.request("/api/import", {
    method: "POST", headers: { origin: "https://www.aipiaxi.com", "x-pia-bookmarklet-token": token },
    body: JSON.stringify({ url: "https://www.aipiaxi.com/article-detail/" + id, html: '<div class="xj-article"><p></p></div>' }),
  });
  assert.equal((await send("2")).status, 422);
  assert.equal((await send("3".repeat(65))).status, 400);
  assert.equal(await store.get("article:2"), null);
  for (const name of ["a", "b"]) {
    const url = "https://static.aipiaxi.com/" + name + ".jpg";
    assert.equal((await request("scripts/1/cover", "PUT", { url })).status, 200);
    assert.equal((await loadCover(store, "1"))?.url, url);
  }
});

test("模型缺任一字段都不算已分类，显式未知值可保存", async () => {
  const store = new MemoryStore();
  const doc = await seed(store);
  for (const value of [{}, { era: null, genres: [] }, { subEra: null, genres: [] }, { era: null, subEra: null }]) {
    await assert.rejects(generateTags(doc, config, [], fake(value)), /不合规/);
  }
  const tags = await generateTags(doc, config, [], fake(empty));
  assert.equal(await saveAiTags(store, "1", tags), "saved");
});

test("审核版本过期、相反决策返回 409，同决策幂等且不改新人工标签", async () => {
  const { store, request, user } = await fixture();
  const path = "admin/tag-suggestions/1/" + user.slug + "/";
  const first = await submitSuggestion(store, "1", user, empty, "第一版");
  const latest = await submitSuggestion(store, "1", user, manual, "第二版");
  assert.notEqual(first.suggestion.updatedAt, latest.suggestion.updatedAt);
  const stale = await request(path + "accept?force=1", "POST", { expectedUpdatedAt: first.suggestion.updatedAt });
  assert.equal(stale.status, 409);
  assert.equal(await loadTags(store, "1"), null);
  assert.equal((await request(path + "accept", "POST", { expectedUpdatedAt: latest.suggestion.updatedAt })).status, 200);
  const saved = await saveManualTags(store, "1", empty, "编辑");
  assert.equal((await request(path + "accept", "POST")).status, 200);
  assert.equal((await request(path + "reject?force=1", "POST")).status, 409);
  assert.deepEqual(await loadTags(store, "1"), saved);
  assert.equal((await getSuggestion(store, "1", user.slug))?.status, "accepted");
});

test("并行审核只能完成一个决策，同毫秒人工修改也触发冲突", async t => {
  const { store, user } = await fixture();
  const time = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  t.onTestFinished(() => { time.mockRestore(); });
  await submitSuggestion(store, "1", user, empty, "");
  await saveManualTags(store, "1", manual, "编辑");
  const review = (decision: "accept" | "reject", force = false) =>
    reviewSuggestion(store, "1", user.slug, decision, "审核员", force);
  await assert.rejects(review("accept"), TagsChangedError);
  const [reject, accept] = await Promise.allSettled([review("reject"), review("accept", true)]);
  assert.equal(reject.status, "fulfilled");
  assert.ok(accept.status === "rejected" && accept.reason instanceof SuggestionChangedError);
  assert.equal((await loadTags(store, "1"))?.era, "modern");
});

test("写审核状态失败时恢复人工标签，建议保持待审", async () => {
  const { store, user } = await fixture();
  const before = await saveManualTags(store, "1", manual, "编辑");
  await submitSuggestion(store, "1", user, empty, "");
  const put = store.put.bind(store);
  vi.spyOn(store, "put").mockImplementation(async (key, value) => {
    if (key.startsWith("tagsug:")) throw Error("写盘失败");
    await put(key, value);
  });
  await assert.rejects(reviewSuggestion(store, "1", user.slug, "accept", "管理员"), /写盘失败/);
  assert.deepEqual(await loadTags(store, "1"), before);
  assert.equal((await getSuggestion(store, "1", user.slug))?.status, "pending");
});

test("删除后禁止孤儿标签、建议和折叠结果，标题变化拒绝旧指纹", async () => {
  const { store, user } = await fixture();
  const doc = await seed(store);
  const tags = await generateTags(doc, config, [], fake(empty));
  const clutter = await generateClutter(doc, config, fake({ ranges: [] }));
  await seed(store, "新版");
  assert.equal(await saveAiTags(store, "1", tags), "missing");
  assert.equal(await saveClutter(store, "1", clutter), false);
  await deleteScript(store, "1");
  await assert.rejects(saveManualTags(store, "1", manual, "编辑"), ScriptUnavailableError);
  await assert.rejects(submitSuggestion(store, "1", user, empty, ""), ScriptUnavailableError);
  assert.equal(await saveAiTags(store, "1", tags), "missing");
  assert.equal(await saveClutter(store, "1", clutter), false);
  for (const ns of ["tags:", "tagsug:", "clutter:"]) assert.deepEqual(await store.list(ns), []);
});

test("独立 FsStore 与带缓存服务共用文件锁，回填必须重读人工标签和剧本指纹", async t => {
  const root = await mkdtemp(join(tmpdir(), "pia-backfill-"));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const service = new CachedStore(new FsStore(root));
  const cli = new FsStore(root);
  const doc = await seed(service);
  const tags = await generateTags(doc, config, [], fake(empty));
  const clutter = await generateClutter(doc, config, fake({ ranges: [] }));
  assert.equal(await loadTags(service, "1"), null);
  const hold = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const put = service.put.bind(service);
  vi.spyOn(service, "put").mockImplementation(async (key, value) => {
    if (key === "tags:1") { writing.resolve(); await hold.promise; }
    return put(key, value);
  });
  const manualSave = saveManualTags(service, "1", manual, "管理员");
  await writing.promise;
  const backfill = saveAiTags(cli, "1", tags);
  hold.resolve();
  await manualSave;
  assert.equal(await backfill, "manual");
  assert.equal((await loadTags(cli, "1"))?.source, "manual");
  const cachedCli = new CachedStore(new FsStore(root));
  await cachedCli.get("script:1");
  await seed(service, "换标题");
  assert.equal(await saveClutter(cachedCli, "1", clutter), false);
  assert.deepEqual(await readdir(join(root, ".script-locks")), []);
});

test("后台同本建议仅取一次摘要和标签，并发有界且不读正文", async () => {
  const { store, user, request } = await fixture();
  const { suggestion } = await submitSuggestion(store, "1", user, empty, "备注");
  for (let i = 0; i < 30; i++) await putJson(store, "tagsug:1:" + i, { ...suggestion, sugId: String(i) });
  let active = 0, peak = 0;
  const get = store.get.bind(store);
  const read = vi.spyOn(store, "get").mockImplementation(async key => {
    if (key.startsWith("tagsug:")) {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
    }
    return get(key);
  });
  const res = await request("admin/tag-suggestions");
  assert.equal(res.status, 200);
  assert.equal((await res.json() as { items: unknown[] }).items.length, 31);
  assert.ok(peak > 1 && peak <= 12);
  const count = (key: string) => read.mock.calls.filter(([k]) => k === key).length;
  assert.deepEqual([count("script:1"), count("script-meta:1"), count("tags:1")], [0, 1, 1]);
});

test("同一存储重新挂载自动任务只保留一个监听，销毁旧实例不影响新实例", async () => {
  const store = new MemoryStore();
  const tagger = new AutoTagger({ store, config });
  const schedule = vi.spyOn(tagger, "schedule").mockReturnValue(true);
  const first = createApp({ store, config, autoTagger: tagger });
  const second = createApp({ store, config, autoTagger: tagger });
  first.dispose();
  notifyScriptSaved(store, "1");
  await Promise.resolve();
  second.dispose();
  notifyScriptSaved(store, "2");
  await Promise.resolve();
  assert.deepEqual(schedule.mock.calls, [["1"]]);
});
