import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { listLibrary } from "../src/core/library.ts";
import { ingestPage, loadScript } from "../src/core/script-service.ts";
import { createSession, createUser, getOrCreateBookmarkletSession } from "../src/core/users.ts";
import { FsStore } from "../src/storage/fs-store.ts";

const ID = "778899";
const URL_ = `https://www.aipiaxi.com/article-detail/${ID}`;

function page(title: string, lines: string[]): string {
  const paras = lines
    .map((line, i) => `<p class="xj-paragraph" data-id="p${i}" type="conversation" label="甲">甲：${line}</p>`)
    .join("");
  return `<!doctype html><html><head><title>${title} - 爱Pia戏网</title>` +
    `<meta name="description" content="d"></head><body><div class="xj-article">${paras}</div></body></html>`;
}

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pia-import-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const app = createApp({ store, config });
  const tokenFor = async (name: string, isAdmin = false) => {
    const user = await createUser(store, { name, password: "secure-password", dailyLimit: null, isAdmin });
    assert.ok(!("error" in user));
    const session = await createSession(store, user.slug);
    return { slug: user.slug, token: await getOrCreateBookmarkletSession(store, session) };
  };
  const post = (token: string, html: string) => app.request("/api/import", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://www.aipiaxi.com" },
    body: JSON.stringify({ url: URL_, html, token }),
  });
  return { store, tokenFor, post };
}

test("书签导入不能覆盖其他用户已共享的剧本正文", async (t) => {
  const { store, tokenFor, post } = await setup(t);
  const owner = await tokenFor("owner");
  const attacker = await tokenFor("attacker");
  const original = Array.from({ length: 30 }, (_, i) => `原文第${i}句台词。`);

  const first = await post(owner.token, page("原本", original));
  assert.equal(first.status, 200);
  const before = await loadScript(store, ID);
  assert.equal(before?.title, "原本");

  const forged = await post(attacker.token, page("篡改", ["被替换的台词。"]));
  assert.equal(forged.status, 200);
  const body = await forged.json() as Record<string, unknown>;
  assert.equal(body.kept, true);
  assert.equal(body.title, "原本", "返回的是保留下来的共享版本");

  const after = await loadScript(store, ID);
  assert.equal(after?.title, "原本");
  assert.equal(after?.contentHash, before?.contentHash);
  assert.match(after?.paragraphs[0]?.text ?? "", /原文第0句/);
  // 导入者仍能把该剧本加入自己的书架
  assert.ok((await listLibrary(store, attacker.slug)).some((entry) => entry.id === ID));
});

test("书签导入可以补全公开抓取的截断版本，但不能借机改写已有内容", async (t) => {
  const { store, tokenFor, post } = await setup(t);
  const user = await tokenFor("reader");
  const preview = ["第一句。", "第二句。", "第三句半"];
  await ingestPage(store, { id: ID, url: URL_, fullHtml: page("预览", preview), source: "public-fetch" });
  const truncated = await loadScript(store, ID);
  assert.equal(truncated?.maybeTruncated, true);

  const rewritten = await post(user.token, page("改写", ["完全不同的开头。", ...Array(30).fill("填充。")]));
  assert.equal((await rewritten.json() as Record<string, unknown>).kept, true);
  assert.equal((await loadScript(store, ID))?.title, "预览");

  const full = ["第一句。", "第二句。", "第三句半句完整了。", ...Array.from({ length: 30 }, (_, i) => `后续${i}。`)];
  const completed = await post(user.token, page("全文", full));
  const body = await completed.json() as Record<string, unknown>;
  assert.equal(body.kept, undefined);
  const doc = await loadScript(store, ID);
  assert.equal(doc?.title, "全文");
  assert.equal(doc?.source, "bookmarklet");
  assert.equal(doc?.maybeTruncated, false);
});

test("没有共享版本时书签导入照常入库；管理员可以覆盖", async (t) => {
  const { store, tokenFor, post } = await setup(t);
  const user = await tokenFor("first");
  const admin = await tokenFor("admin", true);
  const created = await post(user.token, page("首次", ["一句。"]));
  assert.equal(created.status, 200);
  assert.equal((await created.json() as Record<string, unknown>).kept, undefined);
  assert.equal((await loadScript(store, ID))?.title, "首次");

  const replaced = await post(admin.token, page("管理员修订", ["修订后的一句。"]));
  assert.equal((await replaced.json() as Record<string, unknown>).kept, undefined);
  assert.equal((await loadScript(store, ID))?.title, "管理员修订");
});
