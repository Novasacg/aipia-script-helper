import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "vite-plus/test";
import { extractArticleId } from "../src/core/fetcher.ts";
import { extractPageParts, parseArticle } from "../src/core/parser.ts";
import type { ScriptDoc } from "../src/types.ts";

const fixture = (name: string) =>
  readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const META = {
  url: "https://www.aipiaxi.com/article-detail/0",
  description: "",
  source: "public-fetch" as const,
  fetchedAt: "2026-06-11T00:00:00.000Z",
};

async function parseDialogueFixture(): Promise<ScriptDoc> {
  return parseArticle(
    { ...META, id: "100001", title: "《雨亭》" },
    await fixture("dialogue-example.html"),
  );
}

async function parseLessonFixture(): Promise<ScriptDoc> {
  return parseArticle({ ...META, id: "100002", title: "排练示例" }, await fixture("lesson-example.html"));
}

test("100001:label 台词、voice-effect、音效与 BGM", async () => {
  const doc = await parseDialogueFixture();

  const roleNames = doc.roles.map((r) => r.name);
  assert.ok(roleNames.includes("阿澄"), "应识别 label 角色 阿澄");
  assert.ok(roleNames.includes("小舟"), "应识别 label 角色 小舟");
  assert.ok(roleNames.includes("报时员"), "应从 voice-effect 文本解析出 报时员");

  const dialogues = doc.paragraphs.filter((p) => p.type === "dialogue");
  assert.ok(dialogues.length >= 22, `台词行应 ≥22,实际 ${dialogues.length}`);

  // 台词文本应已剥离 `角色名：` 前缀
  for (const d of dialogues) {
    assert.ok(d.role, "台词必须有角色名");
    assert.ok(!d.text.startsWith(`${d.role}：`), `前缀未剥离: ${d.text.slice(0, 20)}`);
  }

  const voiced = dialogues.filter((d) => d.voiceEffect);
  assert.ok(voiced.length > 0, "应有 voice-effect 台词");
  assert.equal(voiced[0].role, "报时员");

  assert.ok(doc.paragraphs.some((p) => p.type === "sound" && p.text.includes("落棋声")), "应有音效段");
  assert.ok(doc.paragraphs.some((p) => p.type === "bgm"), "应有 BGM 段");
  assert.ok(doc.paragraphs.some((p) => p.type === "boundary"), "应有 boundary 段");

  // 公开抓取的截断预览应被标记
  assert.equal(doc.maybeTruncated, true);
});

test("100002:prelude/lyrics/heading/hr/图片/音效", async () => {
  const doc = await parseLessonFixture();

  const roleNames = doc.roles.map((r) => r.name);
  assert.ok(roleNames.includes("小松") && roleNames.includes("小竹"), `角色表: ${roleNames.join("、")}`);

  const prelude = doc.paragraphs.filter((p) => p.type === "prelude");
  assert.ok(prelude.length >= 2, "应有至少两幕 prelude");
  assert.equal(prelude[0].text, "第一课");

  assert.ok(doc.paragraphs.some((p) => p.type === "lyrics"), "应有歌词段");
  assert.ok(doc.paragraphs.some((p) => p.type === "heading"), "应有 h4 标题段");
  assert.ok(doc.paragraphs.some((p) => p.type === "boundary"), "hr 应归为 boundary");
  assert.ok(doc.paragraphs.some((p) => p.type === "image"), "应有图片段");
  assert.ok(doc.paragraphs.some((p) => p.type === "sound"), "应有音效段");

  // 行内 xj-tips(编剧原生提示)应保留在台词文本里
  const tipLine = doc.paragraphs.find((p) => p.type === "dialogue" && p.text.includes("（叹息）"));
  assert.ok(tipLine, "（叹息）等行内提示应保留在文本中");
});

test("段落 id 唯一且 contentHash 稳定", async () => {
  const doc = await parseDialogueFixture();
  const ids = doc.paragraphs.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "段落 id 必须唯一");
  assert.match(doc.contentHash, /^[0-9a-f]{64}$/);

  const again = await parseDialogueFixture();
  assert.equal(again.contentHash, doc.contentHash, "同一内容 hash 必须稳定");
});

test("extractPageParts:标题清洗与正文提取", async () => {
  const articleHtml = await fixture("dialogue-example.html");
  // 标题带换行缩进,模拟线上真实 <title> 格式
  const page = `<!doctype html><html><head><title>
        《雨亭》 - 爱Pia戏网,戏鲸App,Pia戏剧本
      </title>
<meta name="description" content="剧情:两人在雨亭等一盏灯。"></head><body><div id="app">${articleHtml}</div></body></html>`;
  const parts = extractPageParts(page);
  assert.ok(parts, "应找到 .xj-article");
  assert.equal(parts.title, "《雨亭》");
  assert.ok(parts.description.startsWith("剧情"));
  assert.ok(parts.articleHtml.includes("xj-article"));

  assert.equal(extractPageParts("<html><body>登录后查看</body></html>"), null);
});

test("extractArticleId:ID/链接/旧版路径", () => {
  assert.equal(extractArticleId("100001"), "100001");
  assert.equal(extractArticleId("https://www.aipiaxi.com/article-detail/100001"), "100001");
  assert.equal(extractArticleId("https://aipiaxi.com/article-detail/100002?foo=1"), "100002");
  assert.equal(extractArticleId("https://www.aipiaxi.com/Index/post/id/123"), "123");
  assert.equal(extractArticleId("https://evil.com/article-detail/1"), null);
  assert.equal(extractArticleId("abc"), null);
});

test("老编辑器:从页面 JSON 提取正文并识别台词", async () => {
  // 模拟 aipiaxi 老编辑器页面:无渲染的 .xj-article,正文在 __INITIAL_PINIA_DATA__ JSON 里
  const content =
    '<p style=\\"color: #666666;\\">荒山野岭,夜色深沉。</p>' +
    '<p style=\\"color: #0900FF;\\">元冽：王门主,别来无恙。</p>' +
    '<p style=\\"color: #008A00;\\">王鹤儒：(冷笑)你倒是有胆色。</p>';
  const pinia = JSON.stringify({
    ArticleStore: {
      article: {
        title: "测试老本",
        content: JSON.parse('"' + content + '"'),
        role: [
          { id: 1, name: "元冽", desc: "梁国大王的弟弟" },
          { id: 2, name: "王鹤儒", desc: "江湖门主" },
        ],
        is_new_editor: 0,
      },
    },
  });
  const page = `<!doctype html><html><head><title>测试老本 - 爱Pia戏网</title></head>
<body><div id="app"></div><script>window.__INITIAL_PINIA_DATA__ = ${pinia};</script></body></html>`;

  const parts = extractPageParts(page);
  assert.ok(parts, "应能从 JSON 提取正文");
  assert.deepEqual(parts.knownRoles, ["元冽", "王鹤儒"]);
  const doc = await parseArticle(
    { ...META, id: "old1", title: parts.title },
    parts.articleHtml,
    parts.knownRoles,
  );
  const roleNames = doc.roles.map((r) => r.name);
  assert.ok(roleNames.includes("元冽") && roleNames.includes("王鹤儒"), `角色: ${roleNames.join("、")}`);
  const dialogues = doc.paragraphs.filter((p) => p.type === "dialogue");
  assert.equal(dialogues.length, 2, "应识别 2 句台词");
  assert.ok(doc.paragraphs.some((p) => p.type === "narration" && p.text.includes("荒山野岭")), "旁白应保留");
  // 台词前缀已剥离
  assert.equal(dialogues[0].role, "元冽");
  assert.ok(!dialogues[0].text.startsWith("元冽"), "应剥离角色名前缀");
});
