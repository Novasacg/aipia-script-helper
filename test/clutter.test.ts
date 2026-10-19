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
  // 2 在人物介绍之后——人物介绍是正文，开头连续块到此为止
  assert.deepEqual(validateClutter(d, [{ start: 2, end: 2 }]), []);
});

test("误报防护：剧情旁白里出现「微信」「广告」不被规则判为制作信息", () => {
  const d = doc("y", [
    ["narration", "他打开微信，看到一条广告。"], ["narration", "编剧：甲"], ["dialogue", "嗯", "林"],
  ]);
  assert.deepEqual(validateClutter(d, ruleFlags(d)), []);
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
