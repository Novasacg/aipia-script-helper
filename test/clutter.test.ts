import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import {
  buildClutterInput, clutterInputFingerprint, clutterIsCurrent, clutterView, generateClutter,
  parseClutterOutput, ruleFlags, saveClutter, validateClutter, CLUTTER_PROMPT_VERSION,
} from "../src/core/clutter.ts";
import { parseClutterArgs, runClutterBackfill } from "../src/cli/backfill-clutter.ts";
import type { LlmClient } from "../src/core/llm-types.ts";
import { putJson, type KVStore } from "../src/storage/types.ts";
import type { Paragraph, ScriptDoc } from "../src/types.ts";

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();
  async get(key: string) { return this.data.get(key) ?? null; }
  async put(key: string, value: string) { this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
  async list(prefix: string) { return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort(); }
}
const config = loadConfig({ ANTHROPIC_API_KEY: "k", OPENAI_COMPAT_API_KEY: "k" });

type P = [Paragraph["type"], string, string?];
function doc(id: string, rows: P[]): ScriptDoc {
  const paragraphs = rows.map(([type, text, role], index) => ({ id: `p${index}`, index, type, text, ...(role ? { role } : {}) }));
  return { id, title: `剧本${id}`, paragraphs } as unknown as ScriptDoc;
}

/** 仿 6757:标题、制作名单、分隔线、B站链接、版权、纯属虚构、演绎提示、BGM、台词……结尾招募群 */
function like6757(): ScriptDoc {
  const rows: P[] = [
    ["heading", ""], ["prelude", "《长夜》"],
    ["narration", "原著：某某"], ["narration", "编剧：甲"], ["narration", "策划：乙"], ["narration", "后期：丙"],
    ["narration", "美工：丁"], ["narration", "CV：小A、小B"], ["narration", "宣传：戊"], ["narration", "校对：己"],
    ["boundary", ""], ["narration", "B站试听：BV1xY4y1a7Kp"], ["narration", ""],
    ["emphasis", "未经授权禁止转载、二改、商用"], ["narration", "本剧纯属虚构"],
    ["narration", "演绎提示：回忆部分请加混响"], ["narration", ""], ["bgm", "BGM1 起"], ["sound", "（雨声）"], ["narration", "夜。"],
  ];
  for (let i = 0; i < 60; i++) rows.push(["dialogue", `台词${i}`, i % 2 ? "林" : "沈"]);
  rows.push(["narration", "【完】"], ["boundary", ""], ["narration", "剧团招新，欢迎加入"], ["announce", "QQ群号：123456789"]);
  return doc("6757", rows);
}

test("6757 形态：开头折叠 2–14(含分隔线),演绎提示和 BGM 保留，结尾折叠招募群", () => {
  const d = like6757();
  const n = d.paragraphs.length;
  const ranges = validateClutter(d, [{ start: 2, end: 14 }, { start: n - 2, end: n - 1 }]);
  assert.deepEqual(ranges, [{ start: 2, end: 14 }, { start: n - 2, end: n - 1 }]);
});

test("模型越界/选到演绎提示后面:只保留开头连续的一段，越界区间忽略", () => {
  const d = like6757();
  // 模型把 15(演绎提示)也选上了:演绎提示是旁白，校验无法区分，但 17 BGM / 18 音效 永不折叠
  const r = validateClutter(d, [{ start: 2, end: 19 }, { start: 999, end: 1200 }]);
  assert.ok(r.every((x) => x.end < 17));
});

test("误报防护：区间里含带角色台词，整段作废", () => {
  const d = like6757();
  assert.deepEqual(validateClutter(d, [{ start: 2, end: 25 }]), []);
});

test("误报防护：人物介绍、标题、报幕台词不折叠", () => {
  const d = doc("x", [
    ["prelude", "《春》"], ["cast", "林：男，二十岁", "林"], ["narration", "编剧：甲"],
    ["dialogue", "报幕：《春》,作者甲，后期乙", "报幕"], ["dialogue", "你好", "林"],
  ]);
  assert.deepEqual(validateClutter(d, [{ start: 1, end: 1 }]), []);
  assert.deepEqual(validateClutter(d, [{ start: 3, end: 3 }]), []);
  // 人物介绍不折叠，但其后的职员行仍可折(与「鸣谢在角色卡之后」同理)
  assert.deepEqual(validateClutter(d, [{ start: 2, end: 2 }]), [{ start: 2, end: 2 }]);
});

test("误报防护：剧情旁白里出现「微信」「广告」不被规则判为制作信息", () => {
  const d = doc("y", [
    ["narration", "他打开微信，看到一条广告。"], ["narration", "编剧：甲"], ["dialogue", "嗯", "林"],
  ]);
  const rules = ruleFlags(d);
  // 剧情句不得因「微信/广告」入选；职员行仍可折
  assert.ok(!rules.some((r) => r.start <= 0 && r.end >= 0), JSON.stringify(rules));
  assert.deepEqual(validateClutter(d, rules), [{ start: 1, end: 1 }]);
});

test("规则兜底：只认整段都是明确格式的旁白", () => {
  const d = like6757();
  const r = validateClutter(d, ruleFlags(d));
  assert.equal(r[0].start, 2);
  assert.equal(r[0].end, 14); // 13 版权、14 纯属虚构 被 12 空段连起来;15 演绎提示保留
});

test("输入只含开头/结尾窗口，带段号", () => {
  const input = buildClutterInput(like6757());
  assert.match(input, /\[2\] \(旁白\/说明\) 原著：某某/);
  assert.match(input, /<tail>/);
  assert.match(input, /\(台词\) 林: 台词1/);
});

test("generateClutter:假模型、校验后存储、指纹决定是否最新", async () => {
  const store = new MemoryStore();
  const d = like6757();
  await putJson(store, "script:6757", d);
  let calls = 0;
  const client = {
    async complete() {
      calls++;
      return { text: calls === 1 ? "不是 JSON" : '{"ranges":[{"start":2,"end":14},{"start":20,"end":30}]}', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
  } as unknown as LlmClient;
  const res = await generateClutter(d, config, client);
  assert.equal(calls, 2);
  assert.deepEqual(res.ranges, [{ start: 2, end: 14 }]);
  assert.equal(res.usage?.inputTokens, 20);
  assert.equal(await clutterIsCurrent(store, d), false);
  await saveClutter(store, "6757", res);
  assert.equal(await clutterIsCurrent(store, d), true);
  assert.deepEqual(await clutterView(store, d), { source: "ai", ranges: [{ start: 2, end: 14 }] });
  // 开头内容变了:AI 结果过期，回退到规则
  d.paragraphs[3].text = "编剧：庚";
  assert.equal((await clutterView(store, d)).source, "rules");
});

test("回填 CLI:默认演练不调模型，预检全部最新时零调用;上限生效", async () => {
  const store = new MemoryStore();
  for (const id of ["1", "2", "3"]) await putJson(store, `script:${id}`, { ...like6757(), id });
  let calls = 0;
  const fake = async (d: ScriptDoc) => {
    calls++;
    return { ranges: [{ start: 2, end: 14 }], model: "fake", promptVersion: CLUTTER_PROMPT_VERSION, inputFingerprint: await clutterInputFingerprint(d), updatedAt: "t", usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } };
  };
  await runClutterBackfill(store, config, parseClutterArgs([]), fake);
  assert.equal(calls, 0);
  await runClutterBackfill(store, config, parseClutterArgs(["--generate", "--max-generate=2", "--concurrency=1"]), fake);
  assert.equal(calls, 2);
  await runClutterBackfill(store, config, parseClutterArgs(["--generate"]), fake);
  assert.equal(calls, 3);
  const again = await runClutterBackfill(store, config, parseClutterArgs(["--generate"]), fake);
  assert.equal(calls, 3);
  assert.equal(again.modelCalls, 0);
});

test("解析模型输出：接受对象、二元数组、单个段号;拒绝非数字", () => {
  assert.deepEqual(parseClutterOutput('{"ranges":[{"start":2,"end":14}]}'), [{ start: 2, end: 14 }]);
  assert.deepEqual(parseClutterOutput("[[2,14],[321,330]]"), [{ start: 2, end: 14 }, { start: 321, end: 330 }]);
  assert.deepEqual(parseClutterOutput("```json\n[[5]]\n```"), [{ start: 5, end: 5 }]);
  assert.deepEqual(parseClutterOutput('{"ranges":[]}'), []);
  assert.equal(parseClutterOutput('[["a","b"]]'), null);
  assert.equal(parseClutterOutput("没有"), null);
});


test("感谢名单:小标题与名单一并折叠，不被 heading 拆碎", () => {
  const d = doc("yunhu", [
    ["heading", ""], ["heading", "感谢干音提供老师:"],
    ["narration", "侍卫:CV荒芜"], ["narration", "报幕:CV漓琛"],
    ["heading", "感谢试本老师:"], ["narration", "大脑，北秋，皮蛋"],
    ["heading", "感谢友情赞助:大不点"], ["heading", "角色介绍"],
    ["narration", "推荐男女，可男男"], ["cast", "元昭: 旧朝公主", "元昭"],
    ["dialogue", "你好", "元昭"],
  ]);
  const ranges = validateClutter(d, [{ start: 1, end: 6 }]);
  assert.deepEqual(ranges, [{ start: 1, end: 6 }]);
  // 角色介绍与演绎提示不折
  assert.deepEqual(validateClutter(d, [{ start: 1, end: 8 }]), [{ start: 1, end: 6 }]);
});

test("鸣谢在人物介绍之后:dialogue/cast 不阻断后续名单", () => {
  const d = doc("tiancheng", [
    ["heading", "「理想的天秤」"],
    ["dialogue", "29岁，曾是美院天才", "陆沉"],
    ["dialogue", "27岁，陆沉的妻子", "林梦"],
    ["heading", "鸣谢"],
    ["narration", "星眠嘉宝、林梓糖、男龙套、赵轻鸿"],
    ["narration", "小耳朵er 灵均"],
    ["prelude", "序幕"],
    ["narration", "清晨六点半，家里卧室/厨房"],
    ["dialogue", "陆沉！帽子呢", "林梦"],
  ]);
  const ranges = validateClutter(d, [{ start: 3, end: 5 }]);
  assert.deepEqual(ranges, [{ start: 3, end: 5 }]);
  const rules = validateClutter(d, ruleFlags(d));
  assert.ok(rules.some((r) => r.start <= 3 && r.end >= 4), JSON.stringify(rules));
});

test("开篇赞助冠名与制作组:heading 制作信息可折，剧本标题与报幕保留", () => {
  const d = doc("chuantang", [
    ["image", ""], ["heading", "穿堂惊掠琵琶声"],
    ["heading", "同人剧情歌"], ["heading", "改编自高台树色原著同名小说"],
    ["heading", "伊顿小姐 赞助冠名"], ["heading", ""],
    ["narration", "制作组："], ["narration", "编剧：鹿无敌"],
    ["narration", "配音组："], ["narration", "孟新堂：戈弈"],
    ["heading", "欢迎收听"],
    ["dialogue", "如果在以前…", "孟新堂"],
    ["announce", "欢迎收听伊顿小姐独家冠名…"],
  ]);
  const ranges = validateClutter(d, [{ start: 2, end: 9 }]);
  assert.deepEqual(ranges, [{ start: 2, end: 9 }]);
  // 标题本身不因误选而折
  const withTitle = validateClutter(d, [{ start: 1, end: 9 }]);
  assert.equal(withTitle[0].start, 2);
});

test("奥利奥开篇职员行可折，故事背景不折", () => {
  const d = doc("oreo", [
    ["narration", "剧名：了不起的奥利奥第2集-戒网记"],
    ["narration", "编剧/后期/美工：南川娜娜"],
    ["narration", "预计时长：20分钟"],
    ["narration", "主要角色："],
    ["dialogue", "单身宅男", "梅弯"],
    ["narration", "故事背景："],
    ["narration", "假如你的猫会说话……"],
    ["narration", "一只拥有特殊能力的小猫咪和宅男主人的故事。"],
    ["narration", "正文"],
    ["narration", "（早晨，卧室）"],
    ["dialogue", "起床了", "梅弯"],
  ]);
  const ranges = validateClutter(d, [{ start: 0, end: 3 }]);
  assert.deepEqual(ranges, [{ start: 0, end: 3 }]);
  // 故事背景是未入选旁白，挡板之后不再扫(正文标签也扫不到，避免误伤简介)
  assert.deepEqual(validateClutter(d, [{ start: 0, end: 3 }, { start: 5, end: 8 }]), [{ start: 0, end: 3 }]);
  const rules = validateClutter(d, ruleFlags(d));
  assert.ok(rules.some((r) => r.start === 0 && r.end >= 2), JSON.stringify(rules));
});


test("中文感谢行:规则不受 \\b 影响；职员 heading 可折", () => {
  const d = doc("staff-head", [
    ["heading", "《冷庐》"],
    ["heading", "编辑：燃尔"],
    ["heading", "后期：燃尔"],
    ["heading", "美工：燃尔"],
    ["heading", "鸣谢"],
    ["heading", "试本：酒汐，识秋"],
    ["heading", "试本人员"],
    ["narration", "棒棒冰 三尺"],
    ["cast", "严：冷漠", "严"],
    ["dialogue", "你好", "严"],
  ]);
  const ranges = validateClutter(d, [{ start: 1, end: 7 }]);
  assert.deepEqual(ranges, [{ start: 1, end: 7 }]);
  const rules = validateClutter(d, ruleFlags(d));
  assert.ok(rules.some((r) => r.start <= 1 && r.end >= 3), JSON.stringify(rules));
  assert.ok(rules.some((r) => r.start <= 5 && r.end >= 5), JSON.stringify(rules));
});

test("人物介绍后的感谢干音老师:规则与校验都能折", () => {
  const d = doc("thanks-after-cast", [
    ["dialogue", "男/女导游", "海辰"],
    ["dialogue", "男/女程序员", "陈序"],
    ["emphasis", "友情提示：陈序提前看本"],
    ["narration", "感谢干音老师：许诺，绎声，弋笙（按出场顺序）"],
    ["boundary", ""],
    ["dialogue", "你醒啦", "陈序"],
  ]);
  assert.deepEqual(validateClutter(d, [{ start: 3, end: 3 }]), [{ start: 3, end: 3 }]);
  const rules = validateClutter(d, ruleFlags(d));
  assert.ok(rules.some((r) => r.start === 3 && r.end === 3), JSON.stringify(rules));
});

test("开篇编剧/美工/版权旁白块:规则兜底", () => {
  const d = doc("night-fall", [
    ["narration", "空空荡荡"],
    ["narration", "编剧：夜糜"],
    ["narration", "音效提供：瑚琏"],
    ["narration", "美工：泽鹿"],
    ["narration", "已申请国家著作权，谢绝任何形式的转载，禁止上传录音。"],
    ["narration", "==== 角 色 ===="],
    ["dialogue", "女主简介", "女"],
  ]);
  const rules = validateClutter(d, ruleFlags(d));
  assert.ok(rules.some((r) => r.start <= 1 && r.end >= 3), JSON.stringify(rules));
});


test("v4 冠名/感谢:冠名句、单句感谢、人物卡后感谢一律折；报幕与标题保留", () => {
  const d = doc("sponsor", [
    ["heading", "【兔砸儿冠名】《红绡》"],
    ["narration", "作者：牧山河"],
    ["dialogue", "浪官人(饰酒肆老板)", "老板"],
    ["narration", "该文本由兔砸儿永久冠名，禁止二传二改"],
    ["cast", "红绡：妩媚", "红绡"],
    ["narration", "故事简介：一段往事"],
    ["narration", "感谢“小肋骨”的冠名！！老板大气！！"],
    ["announce", "欢迎收听伊顿小姐独家冠名的《红绡》"],
    ["bgm", "BGM1"],
    ["dialogue", "谢谢你", "红绡"],
    ["narration", "夜。"],
  ]);
  const r = validateClutter(d, []);
  const folded = new Set(r.flatMap((x) => Array.from({ length: x.end - x.start + 1 }, (_, i) => x.start + i)));
  assert.ok(folded.has(3) && folded.has(6), JSON.stringify(r));
  for (const i of [0, 2, 4, 5, 7, 9]) assert.ok(!folded.has(i), `不应折 ${i}: ${JSON.stringify(r)}`);
});

test("v4 结尾单句感谢在剧情旁白之后也折", () => {
  const rows: P[] = [["prelude", "《月牙疤》"]];
  for (let i = 0; i < 70; i++) rows.push(["dialogue", `台词${i}`, "甲"]);
  rows.push(["narration", "——完——"], ["image", "感谢各位的精彩演绎，写本后期不易，喜欢请三连支持！"], ["narration", "他转身离开。"]);
  const d = doc("tail-thanks", rows);
  const n = d.paragraphs.length;
  const r = validateClutter(d, []);
  assert.ok(r.some((x) => x.start <= n - 2 && x.end >= n - 2), JSON.stringify(r));
  assert.ok(!r.some((x) => x.end >= n - 1), JSON.stringify(r));
});


test("v4 装饰/后置感谢标题、作者感谢段、角色名误判的感谢试本都折；剧情感谢旁白不折", () => {
  const d = doc("deco", [
    ["heading", "- 感谢干音 -"], ["narration", "甲、乙、丙"],
    ["heading", "干音鸣谢"], ["narration", "丁、戊"],
    ["dialogue", "不顾、风散。感谢宝贵意见", "感谢试本"],
    ["narration", "因为每一天都不是自己能想象的，所以每一天都活在感谢里。所以从来就没有抱怨过。"],
    ["heading", "感谢北北定制赐名《妄春山》"],
    ["dialogue", "感谢你这么多年的照顾", "石头"],
    ["narration", "作者有话说：写本不是专业的，后期也是一个人完成，感谢为此本录干音的cv们，因为你们让此本完整。"],
  ]);
  const r = validateClutter(d, [{ start: 0, end: 3 }]);
  const f = new Set(r.flatMap((x) => Array.from({ length: x.end - x.start + 1 }, (_, i) => x.start + i)));
  for (const i of [0, 1, 2, 3, 4, 6, 8]) assert.ok(f.has(i), `应折 ${i}: ${JSON.stringify(r)}`);
  for (const i of [5, 7]) assert.ok(!f.has(i), `不应折 ${i}: ${JSON.stringify(r)}`);
});
