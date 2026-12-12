import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test, vi } from "vite-plus/test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { extractAipiaxiState } from "../src/core/aipiaxi-state.ts";
import { extractArticleId } from "../src/core/fetcher.ts";
import * as llm from "../src/core/llm.ts";
import { moderateScript } from "../src/core/moderation.ts";
import { parseArticle } from "../src/core/parser.ts";
import { getUsedToday } from "../src/core/quota.ts";
import {
  ArticleNotFoundError, ingestBookmarkletPage, ingestPage, ingestPublicArticle, loadScript,
} from "../src/core/script-service.ts";
import { structureToArticleHtml } from "../src/core/script-structure.ts";
import { saveSettings } from "../src/core/settings.ts";
import { splitChunkInHalfSafe } from "../src/core/text-chunks.ts";
import { runUpload, UploadServiceError } from "../src/core/upload-service.ts";
import { putJson } from "../src/storage/types.ts";
import { MemoryStore } from "./memory-store.ts";

const config = loadConfig({ ACCESS_TOKEN: "local", ANTHROPIC_API_KEY: "fake" });
const headers = { authorization: "Bearer local" };
const identity = { slug: "__shared__", isAdmin: false, uploadLimit: 1 };
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const meta = { id: "1", title: "test", url: "", source: "bookmarklet" as const, description: "", fetchedAt: "" };
const html = (body: string) => '<div class="xj-article">' + body + "</div>";
const para = (text: string) => ({ text, role: null });
const output = (value: unknown) => ({ text: JSON.stringify(value), truncated: false, usage });

test("Unicode 二分保持整行、代理对及完整拼接，单码点拒绝二分", () => {
  for (const input of ["甲😀乙", "甲𠀀乙", "🌲🌲🌲", "甲乙\n丙丁戊", "甲😀", "😀乙"]) {
    const parts = splitChunkInHalfSafe(input);
    assert.equal(parts.join(""), input);
    assert.ok(parts.every(p => p.length && p.isWellFormed()));
  }
  assert.deepEqual(splitChunkInHalfSafe("甲乙\n丙丁戊己"), ["甲乙\n", "丙丁戊己"]);
  assert.throws(() => splitChunkInHalfSafe("😀"));
});

for (const mode of ["审核", "结构化"]) {
  test(mode + " 遇到截断时二分不拆代理对", async t => {
    const input = "甲".repeat(1200) + "😀" + "乙".repeat(1200);
    const chunks: string[] = [];
    const spy = vi.spyOn(llm, "createLlmClient").mockReturnValue({
      async complete(req) {
        const body = req.context.slice("<script_text>\n".length, -"\n</script_text>".length);
        chunks.push(body);
        if (chunks.length === 1) return { text: null, truncated: true, usage };
        return output(mode === "审核"
          ? { verdict: "allow", category: "", reason: "" }
          : { paragraphs: [para(body)] });
      },
    });
    t.onTestFinished(() => { spy.mockRestore(); });
    if (mode === "审核") assert.equal((await moderateScript(input, config)).allowed, true);
    else await structureToArticleHtml(input, config);
    assert.deepEqual(chunks.slice(1), splitChunkInHalfSafe(input));
    assert.ok(chunks.every(c => c.isWellFormed()));
  });
}

for (const [mode, paragraphs] of [["空数组", []], ["空白", [para(" ")]], ["遗漏大段", [para("第一句")]]] as const) {
  test("多块上传拒绝" + mode + "，退款并且不写入任何剧本缓存", async t => {
    const store = new MemoryStore();
    await saveSettings(store, { moderateUploads: false });
    const text = "第一句及后续关键内容\n".repeat(99) + "最后一句";
    let attempts = 0;
    const spy = vi.spyOn(llm, "createLlmClient").mockReturnValue({
      async complete(req) {
        attempts++;
        assert.equal(await getUsedToday(store, identity.slug, "upload"), 1);
        return output({ paragraphs: req.context.includes("最后一句") ? [para("最后一句")] : paragraphs });
      },
    });
    t.onTestFinished(() => { spy.mockRestore(); });
    await assert.rejects(runUpload({ store, config, identity, filename: "上传.txt", text }),
      error => error instanceof UploadServiceError && error.code === "structure-invalid");
    assert.ok(attempts > 1 && attempts < 20);
    assert.equal(await getUsedToday(store, identity.slug, "upload"), 0);
    for (const ns of ["article:", "script:", "script-meta:", "lib:"]) assert.deepEqual(await store.list(ns), []);
  });
}

test("可恢复的遗漏重试成功，兼容说话人、动作、空格、页码及关闭审核的进度提示", async t => {
  const store = new MemoryStore();
  await saveSettings(store, { moderateUploads: false });
  const text = "第 1 页\n林川（轻声）：你 好。\n旁白：风吹过。\n——";
  let attempts = 0;
  const spy = vi.spyOn(llm, "createLlmClient").mockReturnValue({
    async complete() {
      if (++attempts === 1) return output({ paragraphs: [{ role: "漏字", text: "风" }] });
      return output({ paragraphs: [{ role: "林川", text: "(轻声)你好。" }, para("风吹过。")] });
    },
  });
  t.onTestFinished(() => { spy.mockRestore(); });
  const form = new FormData();
  form.append("file", new File([text], "戏.txt", { type: "text/plain" }));
  const res = await createApp({ store, config }).request("/api/import-file", { method: "POST", headers, body: form });
  const events = await res.text();
  assert.match(events, /开始 AI 整理…/);
  assert.doesNotMatch(events, /审核通过|漏字/);
  assert.match(events, /event: done/);
  assert.equal(attempts, 2);
  assert.equal((await store.list("script:")).length, 1);
});

test("混排收集连续裸文本、行内元素、换行和段尾，空白 ID 回退且重复 ID 唯一", async () => {
  const doc = await parseArticle(meta, html('甲：早<b>点</b>回来！<br><p data-id="">乙：行。</p>尾声<em>。</em>' +
    '<p data-id="  ">夜色</p><p data-id="a">甲</p><p data-id="a">乙</p><p data-id="a-x">丙</p><p data-id="a">丁</p>'));
  assert.deepEqual(doc.paragraphs.slice(0, 4).map(p => p.text), ["早点回来！", "行。", "尾声。", "夜色"]);
  const ids = doc.paragraphs.map(p => p.id);
  assert.equal(new Set(ids).size, 8);
  assert.ok(ids.every(id => id.trim() && !id.startsWith("-x")));
  assert.match(ids[1], /^p1-/);
  assert.match(ids[3], /^p3-/);
});

test("规范剧本与修改前的 26 段夹具哈希和 ID 一致", async () => {
  const fixture = await readFile(new URL("./fixtures/dialogue-example.html", import.meta.url), "utf8");
  const doc = await parseArticle(meta, fixture);
  assert.equal(doc.paragraphs.length, 26);
  assert.equal(doc.contentHash, "7812c48aa81481102f171fd73f346a3d755dfff165eebb57127effa0a77494af");
  const standard = await parseArticle(meta, html('<p data-id="n">春天再见</p>\n<p type="conversation" label="甲">甲：夜幕降临</p>'));
  assert.deepEqual(standard.paragraphs.map(p => p.id), ["n", "p1-9bff0f55"]);
  assert.equal(standard.contentHash, "d0aa37614fe7e435fd59965c6c7ffddff124c251e400c0f84328ff079a3dc4eb");
});

test("旧编辑器按本号和详情路径选本，歧义及超深候选拒绝，单个无本号兼容", async () => {
  const page = (data: unknown) => "<script>window.__INITIAL_PINIA_DATA__=" + JSON.stringify(data) + "</script>";
  const article = { content: "<p>原文</p>", role: [] };
  const other = { ...article, id: 11, content: "<p>很长的其他剧本</p>" };
  const fullHtml = page({ other, cached: { ...other, id: 1 }, ArticleStore: { article: { ...article, id: "1" } } });
  assert.equal(extractAipiaxiState(fullHtml, "1")?.content, article.content);
  assert.equal(extractAipiaxiState(fullHtml, "2"), null);
  assert.equal(extractAipiaxiState(page({ article }), "1")?.content, article.content);
  assert.equal(extractAipiaxiState(page({ article, other }), "1"), null);
  let deep: object = article;
  for (let i = 0; i < 60; i++) deep = { child: deep };
  assert.equal(extractAipiaxiState(page(deep), "1"), null);
  const store = new MemoryStore();
  await assert.rejects(ingestBookmarkletPage(store, { id: "2", source: "bookmarklet", fullHtml }), ArticleNotFoundError);
  const ingested = await ingestBookmarkletPage(store, { id: "1", source: "bookmarklet", fullHtml });
  assert.equal(ingested.doc.paragraphs[0].text, "原文");
});

test("空白/分隔线不能入库，历史空壳可被书签与公开详情修复", async () => {
  const store = new MemoryStore();
  const input = { id: "1", source: "bookmarklet" as const, fullHtml: html("<p> </p><hr>") };
  await assert.rejects(ingestBookmarkletPage(store, input), ArticleNotFoundError);
  assert.equal(await store.get("article:1"), null);
  const empty = await parseArticle(meta, html(""));
  await putJson(store, "script:1", empty);
  assert.equal((await ingestBookmarkletPage(store, { ...input, fullHtml: html("<p>回来了。</p>") })).written, true);
  await putJson(store, "script:1", empty);
  const app = createApp({ store, config });
  const send = (content: string) => app.request("/api/scripts/from-browser", {
    method: "POST", headers, body: JSON.stringify({ url: "1", detail: { id: 1, content } }),
  });
  assert.equal((await send("<hr>")).status, 422);
  assert.equal((await send("<p>修复。</p>")).status, 200);
  assert.equal((await loadScript(store, "1"))?.paragraphs[0].text, "修复。");
});

test("添加剧本可只取摘要，保留缓存与保护状态，默认仍回传完整正文", async () => {
  const store = new MemoryStore();
  const app = createApp({ store, config });
  const add = async (body: Record<string, unknown>) => {
    const res = await app.request(body.detail ? "/api/scripts/from-browser" : "/api/scripts", {
      method: "POST", headers, body: JSON.stringify({ url: "1", ...body }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const detail = { id: 1, name: "测试本", content: "<p>第一次见面。</p>" };
  const summary = { id: "1", title: detail.name };
  assert.deepEqual(await add({ summaryOnly: true, detail }), summary);
  assert.deepEqual(await add({ summaryOnly: true }), { ...summary, fromCache: true });
  const full = await add({}) as { paragraphs: { text: string }[] };
  assert.equal(full.paragraphs[0].text, "第一次见面。");
  await ingestPage(store, { id: "1", source: "upload", fullHtml: "<title>上传版</title>" + html("<p>全文。</p>") });
  assert.deepEqual(await add({ summaryOnly: true, detail, refresh: true }), {
    id: "1", title: "上传版", fromCache: true, kept: true,
  });
});

test("并发首次添加保留完整版，普通刷新禁止截断和明显缩水，明确覆盖可替换", async () => {
  const store = new MemoryStore();
  const article = (n: number, chars: number) => ({
    html: html(('<p type="conversation" label="甲">' + "字".repeat(chars) + "</p>").repeat(n)), upstreamTags: [],
  });
  const [first, late] = await Promise.all([
    ingestPublicArticle(store, "1", async () => article(25, 1000)),
    ingestPublicArticle(store, "1", async () => { throw Error("不应再加载"); }, { firstAdd: true }),
  ]);
  assert.equal(first.doc.maybeTruncated, false);
  assert.equal(late.written, false);
  assert.equal(late.doc.contentHash, first.doc.contentHash);
  for (const item of [article(1, 25000), article(25, 500)]) {
    const kept = await ingestPublicArticle(store, "1", async () => item);
    assert.equal(kept.written, false);
    assert.equal(kept.doc.contentHash, first.doc.contentHash);
  }
  const explicit = await ingestPublicArticle(store, "1", async () => article(1, 12), { overwrite: true });
  assert.equal(explicit.written, true);
  assert.equal(explicit.doc.paragraphs.length, 1);
});

test("刷新写解析层失败时还原原始层，并可从旧版重建", async () => {
  const store = new MemoryStore();
  const input = { id: "1", source: "bookmarklet" as const, fullHtml: html("<p>旧版</p>") };
  const old = await ingestPage(store, input);
  const article = await store.get("article:1");
  const put = store.put.bind(store);
  const spy = vi.spyOn(store, "put").mockImplementation(async (key, value) => {
    if (key === "script:1") throw Error("写盘失败");
    return put(key, value);
  });
  await assert.rejects(ingestPage(store, { ...input, fullHtml: html("<p>新版本</p>") }), /写盘失败/);
  spy.mockRestore();
  assert.equal(await store.get("article:1"), article);
  assert.equal((await loadScript(store, "1"))?.contentHash, old.contentHash);
  await store.delete("script:1");
  assert.equal((await loadScript(store, "1"))?.contentHash, old.contentHash);
});

test("64 字符本号边界和详情封面保护，独立接口与添加路径一致", async () => {
  const store = new MemoryStore();
  const app = createApp({ store, config });
  const long = "1".repeat(65);
  assert.equal(extractArticleId(long.slice(1)), long.slice(1));
  for (const s of [long, "本号：" + long, "https://www.aipiaxi.com/article-detail/" + long]) assert.equal(extractArticleId(s), null);
  assert.equal((await app.request("/api/scripts/" + long, { headers })).status, 400);
  const url = "https://static.aipiaxi.com/a.jpg";
  const add = (photo: string) => app.request("/api/scripts/from-browser", {
    method: "POST", headers, body: JSON.stringify({ url: "1", detail: { id: 1, content: "<p>正文</p>", photo } }),
  });
  assert.equal((await add(url)).status, 200);
  assert.equal((await add("https://static.aipiaxi.com/b.jpg")).status, 200);
  const res = await app.request("/api/scripts/1/cover", { method: "PUT", headers, body: JSON.stringify({ url: "" }) });
  assert.deepEqual(await res.json(), { ok: true, cover: url, kept: true });
});
