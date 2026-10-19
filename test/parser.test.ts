import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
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

async function parse226466(): Promise<ScriptDoc> {
  return parseArticle(
    { ...META, id: "226466", title: "【YM永冠】《宴行止》" },
    await fixture("226466.html"),
  );
}

async function parse911(): Promise<ScriptDoc> {
  return parseArticle({ ...META, id: "911", title: "爱pia戏新人手册" }, await fixture("911.html"));
}

test("226466:label 台词、voice-effect、音效与 BGM", async () => {
  const doc = await parse226466();

  const roleNames = doc.roles.map((r) => r.name);
  assert.ok(roleNames.includes("栖鸾"), "应识别 label 角色 栖鸾");
  assert.ok(roleNames.includes("郑麟勋"), "应识别 label 角色 郑麟勋");
  assert.ok(roleNames.includes("昭珩太子"), "应从 voice-effect 文本解析出 昭珩太子");

  const dialogues = doc.paragraphs.filter((p) => p.type === "dialogue");
  assert.ok(dialogues.length >= 22, `台词行应 ≥22,实际 ${dialogues.length}`);

  // 台词文本应已剥离 `角色名：` 前缀
  for (const d of dialogues) {
    assert.ok(d.role, "台词必须有角色名");
    assert.ok(!d.text.startsWith(`${d.role}：`), `前缀未剥离: ${d.text.slice(0, 20)}`);
  }

  const voiced = dialogues.filter((d) => d.voiceEffect);
  assert.ok(voiced.length > 0, "应有 voice-effect 台词");
  assert.equal(voiced[0].role, "昭珩太子");

  assert.ok(doc.paragraphs.some((p) => p.type === "sound" && p.text.includes("落棋声")), "应有音效段");
  assert.ok(doc.paragraphs.some((p) => p.type === "bgm"), "应有 BGM 段");
  assert.ok(doc.paragraphs.some((p) => p.type === "boundary"), "应有 boundary 段");

  // 公开抓取的截断预览应被标记
  assert.equal(doc.maybeTruncated, true);
});

test("911:prelude/lyrics/heading/hr/图片/音效", async () => {
  const doc = await parse911();

  const roleNames = doc.roles.map((r) => r.name);
  assert.ok(roleNames.includes("五毒") && roleNames.includes("天策"), `角色表: ${roleNames}`);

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
  const doc = await parse226466();
  const ids = doc.paragraphs.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "段落 id 必须唯一");
  assert.match(doc.contentHash, /^[0-9a-f]{64}$/);

  const again = await parse226466();
  assert.equal(again.contentHash, doc.contentHash, "同一内容 hash 必须稳定");
});

test("extractPageParts:标题清洗与正文提取", async () => {
  const articleHtml = await fixture("226466.html");
  // 标题带换行缩进,模拟线上真实 <title> 格式
  const page = `<!doctype html><html><head><title>
        【YM永冠】《宴行止》 - 爱Pia戏网,戏鲸App,Pia戏剧本
      </title>
<meta name="description" content="剧情:虽不能至,心向往之。"></head><body><div id="app">${articleHtml}</div></body></html>`;
  const parts = extractPageParts(page);
  assert.ok(parts, "应找到 .xj-article");
  assert.equal(parts.title, "【YM永冠】《宴行止》");
  assert.ok(parts.description.startsWith("剧情"));
  assert.ok(parts.articleHtml.includes("xj-article"));

  assert.equal(extractPageParts("<html><body>登录后查看</body></html>"), null);
});

test("extractArticleId:ID/链接/旧版路径", () => {
  assert.equal(extractArticleId("226466"), "226466");
  assert.equal(extractArticleId("https://www.aipiaxi.com/article-detail/226466"), "226466");
  assert.equal(extractArticleId("https://aipiaxi.com/article-detail/911?foo=1"), "911");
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
  assert.ok(roleNames.includes("元冽") && roleNames.includes("王鹤儒"), `角色: ${roleNames}`);
  const dialogues = doc.paragraphs.filter((p) => p.type === "dialogue");
  assert.equal(dialogues.length, 2, "应识别 2 句台词");
  assert.ok(doc.paragraphs.some((p) => p.type === "narration" && p.text.includes("荒山野岭")), "旁白应保留");
  // 台词前缀已剥离
  assert.equal(dialogues[0].role, "元冽");
  assert.ok(!dialogues[0].text.startsWith("元冽"), "应剥离角色名前缀");
});

const conv = (role: string, text: string) =>
  `<p class="xj-paragraph" type="conversation" label="${role}">${role}：${text}</p>`;
const voice = (text: string) => `<p data-type="voice-effect">${text}</p>`;
const parseHtml = (body: string, title = "测试本") =>
  parseArticle({ ...META, id: "t", title }, `<div class="xj-article">${body}</div>`);

test("干音行首时间点剥离成 cue,不再被当成角色名", async () => {
  const doc = await parseHtml(
    conv("虞笙", "嗯，缓过来了。") +
      voice("00:34小禾：你之前请了那么久的病假。") +
      voice("（1:40）警察：别跟我在这儿打太极了！") +
      voice("[音效-八戒：小僧我本是~]") +
      conv("虞笙", "没事了。"),
  );
  const names = doc.roles.map((r) => r.name);
  assert.deepEqual(names.sort(), ["小禾", "虞笙", "警察"].sort());
  const xiaohe = doc.paragraphs.find((p) => p.role === "小禾");
  assert.equal(xiaohe?.cue, "00:34");
  assert.equal(xiaohe?.text, "你之前请了那么久的病假。");
  assert.equal(doc.paragraphs.find((p) => p.role === "警察")?.cue, "01:40");
  assert.ok(doc.paragraphs.some((p) => p.type === "narration" && p.text.includes("音效-八戒")), "方括号音效行应保留为旁白");
});

test("作者附注标签退回旁白;括号读法并回本名,身份区分保持独立", async () => {
  const doc = await parseHtml(
    conv("林川", "你说没事。") +
      conv("林川（声音塌下去）", "我怎么就真信了。") +
      conv("林川（少年）", "我会回来的。") +
      conv("旁白（女）", "那年冬天。") +
      conv("关于背景", "这个故事假定了一个世界。"),
  );
  const names = doc.roles.map((r) => r.name);
  assert.ok(!names.includes("林川（声音塌下去）"), `读法提示不应单独成角色: ${names}`);
  assert.ok(names.includes("林川（少年）") && names.includes("旁白（女）"), `身份区分应保留: ${names}`);
  assert.ok(!names.includes("关于背景"));
  assert.equal(doc.roles.find((r) => r.name === "林川")?.lineCount, 2);
  assert.ok(doc.paragraphs.some((p) => p.role === "林川" && p.text === "（声音塌下去）我怎么就真信了。"));
  assert.ok(doc.paragraphs.some((p) => p.type === "narration" && p.text === "关于背景：这个故事假定了一个世界。"));
});

test("人物介绍段识别为 cast:不计台词、不吞正文", async () => {
  const doc = await parseHtml(
    "<h3>人物角色</h3>" +
      conv("虞笙", "妻子，29岁，会计") +
      conv("江海", "丈夫，30岁，工程监理") +
      '<div data-type="boundary"></div>' +
      conv("江海", "没睡一会儿吗？") +
      conv("虞笙", "睡不着。"),
  );
  const cast = doc.paragraphs.filter((p) => p.type === "cast");
  assert.deepEqual(cast.map((p) => p.role), ["虞笙", "江海"]);
  assert.equal(doc.roles.find((r) => r.name === "虞笙")?.lineCount, 1);
  // 配色按人物表顺序
  assert.equal(doc.roles.find((r) => r.name === "虞笙")?.colorIndex, 0);

  // 没有分隔线时,同一角色再次出现即结束人物段
  const tight = await parseHtml(
    "<p>人物介绍：</p>" + conv("甲", "男，30岁") + conv("乙", "女，28岁") + conv("甲", "你来了？") + conv("乙", "嗯。"),
  );
  assert.deepEqual(tight.paragraphs.map((p) => p.type), ["narration", "cast", "cast", "dialogue", "dialogue"]);
});

test("干音/台词行:剥掉整句外括号与名字前的方位提示,句子和场景说明不当角色", async () => {
  const doc = await parseHtml(
    conv("虞笙", "你好。") +
      voice("「言母：你就是那个……陈栀夏？」 ————CV浅思_") +
      voice("【陈立国：（混响）你们来干什么？】") +
      voice("（门外）谷语母亲：走了小语。") +
      voice("？？：你终于来了。") +
      voice("准备好了吗？321~开始喽！（CV：圜雨）") +
      "<p>01：49（闪回）地点：咖啡厅</p>" +
      "<p>【医生：请进】</p>",
  );
  const names = doc.roles.map((r) => r.name).sort();
  assert.deepEqual(names, ["？？", "虞笙", "言母", "谷语母亲", "陈立国"].sort());
  assert.equal(doc.paragraphs.find((p) => p.role === "言母")?.text.startsWith("你就是那个……陈栀夏？"), true);
  assert.equal(doc.paragraphs.find((p) => p.role === "陈立国")?.text, "（混响）你们来干什么？");
  assert.equal(doc.paragraphs.find((p) => p.role === "谷语母亲")?.text, "（门外）走了小语。");
  // 普通段落不拆括号:作者用【】写的说明保持旁白
  assert.ok(doc.paragraphs.some((p) => p.type === "narration" && p.text === "【医生：请进】"));
  assert.ok(!names.includes("地点"));
});

test("没有 <p> 的纯文本正文按 <br> 拆段,不再整本空白", async () => {
  const doc = await parseHtml(
    "唉哟，老板娘！<br><br>编剧：悟空<br><br>鱼汤（兴冲冲跑进去）：老板娘，我是来应聘的！<br>三千：干啥呢！你小子咋咋呼呼啥呢！<br>鱼汤：嘿嘿，不好意思。",
  );
  assert.ok(doc.paragraphs.length >= 4, `段落数 ${doc.paragraphs.length}`);
  assert.deepEqual(doc.roles.map((r) => r.name).sort(), ["三千", "鱼汤"].sort());
  assert.equal(doc.roles.find((r) => r.name === "鱼汤")?.lineCount, 2);
});
