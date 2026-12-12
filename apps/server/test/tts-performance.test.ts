import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { buildTtsRequest, pauseLimit } from "../src/core/tts.ts";
import { SilenceTrimmer, LEVEL_SAMPLE_RATE } from "../src/core/tts-level.ts";
import { exchangeAt, openingEntry, performanceText } from "../src/core/tts-performance.ts";
import { dialogue } from "./voice-fixture.ts";

test("样式标记中混合动作与音效不进入台词，保留括号内的发声动作和强调文字", () => {
  const text = "转身（叹气）雷声（渐远）我回来了。";
  const spoken = performanceText({ text, inlineCues: [
    { start: 0, end: 6, kind: "direction" },
    { start: 6, end: 12, kind: "sound" },
    { start: 12, end: 13, kind: "emphasis" },
  ] });
  assert.equal(buildTtsRequest(spoken)?.text.replaceAll(" ", ""), "[叹气]我回来了。");
  const aside = performanceText({ text: "（耳语）他说什么？", inlineCues: [{ start: 1, end: 3, kind: "direction" }] });
  assert.equal(aside, "（耳语）他说什么？");
  assert.equal(buildTtsRequest(aside)?.levelDb, -5);
  assert.equal(buildTtsRequest("（叹气）[雷声]……"), null);
  assert.equal(buildTtsRequest("[清嗓子]（咳嗽）你[关门声]说。")?.text, "[清嗓子][咳嗽]你说。");
});

test("停连不增删台词或调换动作，不拆英文、时间及数字", () => {
  const marked = (phrasing: string) => buildTtsRequest("（轻笑）GPT 在 12:30 到（叹气）站。", { performance: "", phrasing })?.text;
  assert.equal(marked("G/P/T 在 1230 到/站。"), "[笑]GPT 在 12:30 到[叹气]站。");
  assert.equal(marked("改口说，车已经开了。"), "[笑]GPT 在 12:30 到[叹气]站。");
  assert.equal(buildTtsRequest("（含笑）我（停一下）知道。")?.text, "我，知道。");
  assert.equal(buildTtsRequest("我（沉默片刻）知道。")?.text, "我……知道。");
  assert.equal(buildTtsRequest("（停顿）钟繇(yáo)来了。")?.text, "钟繇来了。");
});

test("轻声称呼和后半句连贯，明确留白、指定指导和其他句号不动", () => {
  assert.equal(buildTtsRequest("（轻声）哥。我明天要走了。")?.text, "哥，我明天要走了。");
  assert.equal(buildTtsRequest("（轻声）哥。（停一下）我明天要走了。")?.text, "哥。 我明天要走了。");
  assert.equal(buildTtsRequest("（轻声）哥。我明天要走了。", { performance: "叫住他后再想一想" })?.text, "哥。我明天要走了。");
  assert.equal(buildTtsRequest("（轻声）等等。你听见了没？")?.text, "等等。你听见了没？");
  assert.equal(buildTtsRequest("（哽咽，轻声）爸。我回来了。")?.text, "爸。我回来了。");
});

test("没有标注时区分自语、抢话与回应，上一句原文不传给合成器", () => {
  const [p, q] = dialogue(2).paragraphs;
  p.text = "你还记得那年冬天吗？";
  q.role = "乙";
  const request = buildTtsRequest("记得。", null, exchangeAt(q, p))!;
  assert.equal(request.text, "记得。");
  assert.match(request.instructions, /作答/u);
  assert.doesNotMatch(request.instructions, /冬天/u);
  assert.equal(buildTtsRequest("（OS）不对！")?.levelDb, -3);
  assert.match(buildTtsRequest("（怒）你说呢？")!.instructions, /火气/u);
  assert.equal(openingEntry("（打断）你看（停一拍）是谁？"), "cut");
  assert.equal(openingEntry("你看（沉默片刻）是谁？"), undefined);
  assert.equal(exchangeAt(q, { ...p, type: "bgm" }), undefined);
});

test("环境哭声、忍住眼泪和别人的哭不会触发哭腔，复合提示仍能表达自己的哽咽", () => {
  for (const text of ["听见哭声", "听到小孩哭声", "远处传来哭声", "哄着哭泣的孩子", "忍着不让自己哭出来", "哭笑不得", "强忍眼泪"]) {
    assert.ok(!buildTtsRequest("（" + text + "）等等。")?.crying, text);
  }
  assert.ok(buildTtsRequest("（听见哭声，自己也哽咽了）等等。")?.crying);
  assert.ok(buildTtsRequest("（哭喊）等等！")?.crying);
});

test("只缩短过长的纯静音，保留两侧的字和原文要求的留白", () => {
  const ms = LEVEL_SAMPLE_RATE / 1000;
  const word = Int16Array.from({ length: ms * 160 }, (_, i) => Math.round(4500 * Math.sin(2 * Math.PI * i / 120)));
  for (const [text, pause] of [["好，你说。", 460], ["好。你说。", 650], ["好……你说。", 950], ["（哽咽）好，你说。", 1200]] as const) {
    const req = buildTtsRequest(text)!;
    const trimmer = new SilenceTrimmer(undefined, { pauseMaxSec: pauseLimit(req), keepTailBreath: req.keepBreath });
    const output = Int16Array.from([word, new Int16Array(1600 * ms), word].flatMap(block => [...trimmer.push(block)]).concat([...trimmer.flush()]));
    assert.equal(output.length, 2 * word.length + ms * pause, text);
    assert.deepEqual(output.slice(0, word.length), word);
    assert.deepEqual(output.slice(-word.length), word);
  }
});
