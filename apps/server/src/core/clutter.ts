import type { AppConfig } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { Paragraph, ScriptDoc } from "../types.ts";
import { sha256Hex } from "./hash.ts";
import { createLlmClient } from "./llm.ts";
import { promptCacheKey, withLightReasoning } from "./llm-compat.ts";
import type { LlmClient, LlmUsage } from "./llm-types.ts";
import { withScriptLifecycle } from "./script-lifecycle.ts";

/**
 * 「制作信息」识别:剧本开头/结尾的编剧、后期、CV 名单、版权/授权声明、群号联系方式、广告、分隔线等非剧情内容。
 * 只影响阅读器显示(折叠成一行「制作信息」)和导出(默认不导出)。
 * 结果存在 `clutter:{id}`,独立于 contentHash;不改剧本正文、不改段落编号，也不进入标注/分析/打标签的输入，
 * 所以不会让任何既有缓存失效。
 */
export const CLUTTER_PROMPT_VERSION = 4;
export const HEAD_LINES = 60;
export const TAIL_LINES = 30;
const LINE_CHARS = 60;

export interface ClutterRange { start: number; end: number }
export interface ClutterDoc {
  ranges: ClutterRange[];
  model: string | null;
  promptVersion: number;
  inputFingerprint: string;
  updatedAt: string;
  usage?: LlmUsage;
}
export interface ClutterView { source: "ai" | "rules"; ranges: ClutterRange[] }

export const clutterKey = (id: string) => `clutter:${id}`;
export const loadClutter = (store: KVStore, id: string) => getJson<ClutterDoc>(store, clutterKey(id));
/** 返回是否写入;剧本已被彻底删除时不写,理由同 saveAiTags。 */
export const saveClutter = (store: KVStore, id: string, doc: ClutterDoc): Promise<boolean> =>
  withScriptLifecycle(store, id, async () => {
    if ((await store.get(`script:${id}`)) === null) return false;
    await putJson(store, clutterKey(id), doc);
    return true;
  });

/* ── 输入窗口:开头 HEAD_LINES 段 + 结尾 TAIL_LINES 段(不重叠) ── */

function windows(doc: ScriptDoc): { head: Paragraph[]; tail: Paragraph[] } {
  const ps = doc.paragraphs;
  const head = ps.slice(0, HEAD_LINES);
  const tail = ps.slice(Math.max(HEAD_LINES, ps.length - TAIL_LINES));
  return { head, tail };
}

const TYPE_LABEL: Partial<Record<Paragraph["type"], string>> = {
  dialogue: "台词", narration: "旁白/说明", sound: "音效/动作", bgm: "BGM", announce: "公告", emphasis: "强调",
  prelude: "标题", lyrics: "歌词", heading: "小标题", image: "图片", boundary: "分隔线", cast: "人物介绍",
};

function lineFor(p: Paragraph): string {
  const text = String(p.text ?? "").replace(/\s*\n\s*/g, " ⏎ ").trim();
  const short = text.length > LINE_CHARS ? `${text.slice(0, LINE_CHARS)}…` : text;
  const who = (p.type === "dialogue" || p.type === "cast") && p.role ? ` ${p.role}:` : "";
  return `[${p.index}] (${TYPE_LABEL[p.type] ?? p.type})${who} ${p.type === "boundary" ? "———" : short}`;
}

export function buildClutterInput(doc: ScriptDoc): string {
  const { head, tail } = windows(doc);
  return [
    `<title>${doc.title}</title>`,
    `<head>\n${head.map(lineFor).join("\n")}\n</head>`,
    tail.length ? `<tail>\n${tail.map(lineFor).join("\n")}\n</tail>` : "",
  ].filter(Boolean).join("\n");
}

export const CLUTTER_SYSTEM_PROMPT = `你在整理中文 pia 戏(配音剧本)的排版。给你剧本开头和结尾的若干段(每段前面是 [段号] 和段落类型)。
找出其中「不属于剧本内容、演绎时不需要看」的制作信息段，输出它们的段号区间:
- 制作名单:编剧/作者/策划/导演/后期/美工/宣传/校对/监制/出品方/剧团、CV/配音/人声音效名单;小标题「制作组」「配音组」「参演CV」「试本CV」及其下面的名单行;
- 感谢/鸣谢:「感谢…老师」「感谢试本」「感谢友情赞助」「鸣谢」「特别鸣谢」「致谢」等小标题,以及标题下的纯名单(可只有人名、顿号分隔);
- 开篇制作/宣传信息:赞助冠名、同人剧情歌/改编说明、剧名/预计时长/主要角色等非剧情标签、选用歌曲列表;
- 版权/授权声明:禁止转载/商用/二改、仅供学习交流、版权归属、纯属虚构、免责声明、温馨提示;
- 联系方式与广告:QQ群/群号/微信/微博/B站视频号、招募 CV/后期、求点赞关注、工作室承接业务;
- 剧本外的说明标签:如「一男一女古风普本」「类型:现代都市」这类分类说明，以及只起分隔作用的符号行;
一定要收:任何冠名/赞助内容(「某某冠名」「本剧由…独家赞助」「感谢某某的冠名」)、任何感谢/鸣谢/致谢内容(包括单独一句「感谢各位的精彩演绎」「感谢试本」,不论在小标题、人物介绍之前还是之后),感谢/鸣谢类小标题与名单、开篇制作组/配音组/赞助冠名行、以及「编剧：」「后期：」「美工：」「试本：」等职员行(哪怕夹在人物介绍/推荐语之后)。举例:「感谢干音提供老师:」+ 下面 CV 行;「鸣谢」+ 人名列表;「伊顿小姐 赞助冠名」「制作组：」「编剧：…」「后期：燃尔」「感谢干音老师：…」。
一定不要选:
- 任何角色台词、人物介绍(角色小传)、剧情旁白、场景/动作/音效提示、BGM 提示;
- 报幕/开场白(演员要念出来的,如「欢迎收听由某某出品的…」)、剧本标题、故事简介/故事背景、演绎提示(如「有混响提示的地方再开混响」「推荐男女」「注意拉b」);
- 拿不准且像剧情/简介的段落。制作/鸣谢/感谢/版权/群号广告宁可不漏;故事简介与演绎提示宁可不动。
开头和结尾都可以有多段制作信息(中间隔着标题/人物介绍/报幕也不要把制作信息漏掉);区间两端都包含。没有就输出空数组。只输出 JSON。`;

const CLUTTER_JSON_SCHEMA = {
  type: "object", additionalProperties: false, required: ["ranges"],
  properties: {
    ranges: {
      type: "array", maxItems: 12,
      items: { type: "object", additionalProperties: false, required: ["start", "end"], properties: { start: { type: "integer" }, end: { type: "integer" } } },
    },
  },
};
const CLUTTER_JSON_NOTE = '只输出 JSON:{"ranges":[{"start":段号,"end":段号}]},没有就 {"ranges":[]}';

const CLUTTER_FP_MEMO_MAX = 1_000;
const clutterFpMemo = new Map<string, string>();

export async function clutterInputFingerprint(doc: ScriptDoc): Promise<string> {
  const key = `${doc.id}\0${doc.contentHash}\0${doc.title}`;
  const hit = clutterFpMemo.get(key);
  if (hit) return hit;
  const fp = await sha256Hex(JSON.stringify([CLUTTER_PROMPT_VERSION, CLUTTER_SYSTEM_PROMPT, buildClutterInput(doc)]));
  if (clutterFpMemo.size >= CLUTTER_FP_MEMO_MAX) {
    const oldest = clutterFpMemo.keys().next().value;
    if (oldest !== undefined) clutterFpMemo.delete(oldest);
  }
  clutterFpMemo.set(key, fp);
  return fp;
}

/* ── 校验:把模型(或规则)给出的段号收拢成开头/结尾块，任何台词/人物介绍都不折叠 ── */

/** 夹在制作信息之间不打断连续性、本身也可以一起折叠的段落 */
const isGap = (p: Paragraph) => p.type === "boundary" || !String(p.text ?? "").trim();
/** 制作/鸣谢类小标题:可以折叠，也不打断两侧名单 */
const STAFF_META_HEADING = /^(感谢|鸣谢|特别鸣谢|致谢|友情赞助|制作组|配音组|参演\s*CV|试本(\s*CV|\s*人员)?|选用歌曲|免责声明|温馨提示|剧名\s*[:：]|预计时长|主要角色)|^(正文)\s*$|(赞助|冠名)|改编自|同人(剧情歌|曲|歌)|制作[组人员表]|职员表|^(编辑|编剧|后期|美工|宣传|校对|监制|导演|策划|作者|原著|原作|CV|配音|试本|音效|报幕)\s*[:：／/]/
export function isStaffMetaHeading(text: string): boolean {
  const t = String(text ?? "").trim();
  return Boolean(t) && STAFF_META_HEADING.test(t);
}
/** 冠名/赞助/感谢/鸣谢:开头/结尾窗口内一律折叠(报幕、剧本标题、台词除外) */
const THANKS_WORD = /感谢|鸣谢|致谢/;
const THANKS_LEAD = /^(特别|超级|也特别|也|另外)?(感谢|鸣谢|致谢)|^谢谢(各位|大家|老板|.{0,8}(冠名|赞助|试本|干音|支持))/;
const SPONSOR_WORD = /冠名|赞助|永冠/;
/** 作者口吻/制作语境:旁白里的感谢只有带这些词才算制作信息(避免剧情旁白「活在感谢里」) */
const AUTHOR_CONTEXT = /作者|初稿|帮我|写本|做本|发本|后期|干音|试本|测本|cv|CV|@|支持|此本|此篇|本子|鸣谢|冠名|一键三连/;
const DECOR = /^[\s\-—–=*~·•_🌸✿❀★☆【\[（(「『|｜]+/;
const SPOKEN_ANNOUNCE = /^(【?报幕】?\s*[:：]?|欢迎收听|欢迎来到)/;
/** 冠名/赞助/感谢/鸣谢:开头/结尾窗口内一律折叠(报幕、剧本标题、剧情台词除外) */
export function isSponsorThanks(p: Paragraph): boolean {
  if (p.type === "dialogue") return Boolean(p.role && THANKS_WORD.test(p.role)); // 解析把「感谢试本:名单」当成了台词
  if (p.type === "cast" || p.type === "lyrics" || p.type === "sound" || p.type === "bgm") return false;
  const t = String(p.text ?? "").trim();
  if (!t || SPOKEN_ANNOUNCE.test(t) || isProtectedClutterText(t)) return false;
  const core = t.replace(DECOR, "");
  if (THANKS_LEAD.test(core)) return true;
  if (THANKS_WORD.test(t)) return p.type !== "narration" || t.length <= 30 || AUTHOR_CONTEXT.test(t);
  if (SPONSOR_WORD.test(t)) return !((p.type === "heading" || p.type === "prelude") && /《[^》]+》/.test(t)); // 带书名号的是剧本标题
  return false;
}
/** 故事简介/演绎提示等:即使模型误选也不折叠 */
const PROTECTED_TEXT = /^(故事(简介|背景)|简介|演绎提示|推荐[男女])|演绎提示/;
export function isProtectedClutterText(text: string): boolean {
  return PROTECTED_TEXT.test(String(text ?? "").trim());
}
/** 开篇进入正文的小标题:碰到就停止本侧扫描 */
const STORY_SECTION_HEADING = /^(角色介绍|人物介绍|序幕?|第[一二三四五六七八九十百零0-9]+幕)/;
/** 不打断扫描、但默认不折叠(剧本标题、幕名、插图);制作类小标题除外 */
const isKeptFiller = (p: Paragraph) => {
  if (p.type === "image") return true;
  if (p.type === "prelude" || p.type === "heading") return !isStaffMetaHeading(String(p.text ?? ""));
  return false;
};
/** 永远不折叠的类型(制作类小标题除外,见 isStaffMetaHeading) */
const NEVER: ReadonlySet<Paragraph["type"]> = new Set(["dialogue", "cast", "sound", "bgm", "lyrics", "image", "prelude", "heading"]);
/** 正文挡板:未入选的旁白/强调/公告碰到就停;台词/人物介绍/音效等只隔开，后面若还有鸣谢名单仍可折 */
const isStoryStop = (p: Paragraph) => ["narration", "emphasis", "announce"].includes(p.type);

export function validateClutter(doc: ScriptDoc, ranges: ClutterRange[]): ClutterRange[] {
  const { head, tail } = windows(doc);
  const byIndex = new Map(doc.paragraphs.map((p) => [p.index, p]));
  const flagged = new Set<number>();
  for (const r of ranges) {
    const start = Math.min(r.start, r.end);
    const end = Math.max(r.start, r.end);
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
    const inside = doc.paragraphs.filter((p) => p.index >= start && p.index <= end);
    // 区间里有任何台词(带角色)或人物介绍:整段作废，宁可不折
    if (inside.some((p) => (p.type === "dialogue" && p.role) || p.type === "cast")) continue;
    for (const p of inside) {
      if (isGap(p)) continue;
      const raw = String(p.text ?? "");
      if (isProtectedClutterText(raw)) continue;
      const staffHeading = ((p.type === "heading" || p.type === "prelude") && isStaffMetaHeading(raw)) || ((p.type === "heading" || p.type === "prelude" || p.type === "image") && isSponsorThanks(p));
      if (staffHeading || !NEVER.has(p.type)) flagged.add(p.index);
    }
  }
  const runs = (seq: Paragraph[]): ClutterRange[] => {
    const out: ClutterRange[] = [];
    let cur: ClutterRange | null = null;
    for (const p of seq) {
      if (flagged.has(p.index)) {
        if (cur) cur.end = p.index;
        else { cur = { start: p.index, end: p.index }; out.push(cur); }
      } else if (isGap(p)) {
        // 分隔线/空段:不打断，夹在两段制作信息之间时一起折叠
      } else if ((p.type === "heading" || p.type === "prelude") && STORY_SECTION_HEADING.test(String(p.text ?? "").trim())) {
        break; // 角色介绍/第N幕等:正文开始
      } else if (p.type === "dialogue" || p.type === "cast" || isKeptFiller(p)) {
        // 人物介绍/台词/普通标题不折叠，但后面若还有鸣谢名单仍可再开一块
        cur = null;
      } else if (p.type === "sound" || p.type === "bgm" || p.type === "lyrics" || isStoryStop(p)) {
        // 音效/BGM/歌词或未入选旁白:若本侧已折过制作信息，视为正文开始并停止;
        // 若还没折过(前面只是标题/题记/友情提示)，跳过继续找后面的职员/鸣谢
        if (out.length > 0 || cur) break;
        cur = null;
      } else {
        cur = null;
      }
    }
    return out;
  };
  const headRuns = runs(head);
  const tailRuns = runs([...tail].reverse()).map((r) => ({ start: Math.min(r.start, r.end), end: Math.max(r.start, r.end) }));
  // 冠名/感谢:不论位置一律并入(扫描挡板之后的也要)
  const keep = new Set<number>();
  for (const r of [...headRuns, ...tailRuns]) for (let i = r.start; i <= r.end; i++) keep.add(i);
  for (const p of [...head, ...tail]) if (isSponsorThanks(p)) keep.add(p.index);
  const merge = (seq: Paragraph[]): ClutterRange[] => {
    const out: ClutterRange[] = [];
    let cur: ClutterRange | null = null;
    for (const p of seq) {
      if (keep.has(p.index)) {
        if (cur) cur.end = p.index; else { cur = { start: p.index, end: p.index }; out.push(cur); }
      } else if (!isGap(p)) cur = null;
    }
    return out;
  };
  // 结尾块按正序;开头和结尾窗口不重叠，区间也不会重叠
  const all = [...merge(head), ...merge(tail)];
  // 至少要有一段真正的文字(纯分隔线不算)
  return all.filter((r) => [...byIndex.values()].some((p) => p.index >= r.start && p.index <= r.end && !isGap(p)));
}

/* ── 规则兜底(AI 结果还没有时用):只认非常明确的格式 ── */

const STAFF = /^(原著|原作|作者|编剧|文案|策划|导演|后期|美工|美术|海报|宣传|宣发|校对|监制|出品|统筹|剪辑|混音|字幕|作曲|作词|编曲|音效|cv|CV|配音|编辑|试本|报幕|剧名|预计时长|制作组|配音组|参演\s*CV|试本\s*CV|选用歌曲)\s*[:：／/]?/;
const THANKS = /^(感谢|鸣谢|特别鸣谢|致谢|友情赞助)/;
const COPYRIGHT = /((禁止|严禁|未经|谢绝).{0,16}(转载|商用|二改|改编|公演|授权|搬运|上传))|版权(声明|归)|国家著作权|仅供.{0,8}(学习|交流|pia|PIA|娱乐)|纯属虚构|免责声明|温馨提示/;
const CONTACT = /((QQ|qq|扣扣)?群号?\s*[:：]?\s*\d{6,})|BV[0-9A-Za-z]{8,}|承接.{0,12}(业务|制作|pia)/i;
const SEPARATOR = /^[\s\-—=*~·•❉★☆_.。]{3,}$/;
/** 纯名单行:顿号/逗号分隔的短人名,无句号 */
const NAME_LIST = /^[\u4e00-\u9fffA-Za-z0-9·.•\s]{1,16}([、|｜][\u4e00-\u9fffA-Za-z0-9·.•\s]{1,16})+$/;
const ROLE_CV = /^.{1,20}[:：].{0,6}CV/;

function lineIsStaff(l: string): boolean {
  return STAFF.test(l) || THANKS.test(l) || COPYRIGHT.test(l) || CONTACT.test(l) || SEPARATOR.test(l) || NAME_LIST.test(l) || ROLE_CV.test(l) || isStaffMetaHeading(l);
}

export function ruleFlags(doc: ScriptDoc): ClutterRange[] {
  const { head, tail } = windows(doc);
  const out: ClutterRange[] = [];
  for (const p of [...head, ...tail]) {
    const text = String(p.text ?? "").trim();
    if ((p.type === "heading" || p.type === "prelude") && isStaffMetaHeading(text)) {
      out.push({ start: p.index, end: p.index });
      continue;
    }
    if (!["narration", "emphasis", "announce"].includes(p.type)) continue;
    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length && lines.every(lineIsStaff)) {
      out.push({ start: p.index, end: p.index });
    }
  }
  return out;
}

/** 阅读器用:AI 结果(输入指纹一致)优先，否则用规则兜底 */
export async function clutterView(store: KVStore, doc: ScriptDoc): Promise<ClutterView> {
  const saved = await loadClutter(store, doc.id);
  if (saved && saved.promptVersion === CLUTTER_PROMPT_VERSION && saved.inputFingerprint === (await clutterInputFingerprint(doc))) {
    return { source: "ai", ranges: validateClutter(doc, saved.ranges) };
  }
  return { source: "rules", ranges: validateClutter(doc, ruleFlags(doc)) };
}

/**
 * 解析模型输出。要求的是 {"ranges":[{start,end}]},但轻量模型常省略外层，
 * 直接给 [[2,14],[321,330]] 或 [{start,end}];这几种都接受，其它一律视为不合规。
 */
export function parseClutterOutput(text: string): ClutterRange[] | null {
  const raw = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const from = raw.search(/[[{]/);
  if (from < 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw.slice(from, Math.max(raw.lastIndexOf("]"), raw.lastIndexOf("}")) + 1));
  } catch {
    return null;
  }
  const list = Array.isArray(value) ? value : (value as { ranges?: unknown })?.ranges;
  if (!Array.isArray(list) || list.length > 40) return null;
  const out: ClutterRange[] = [];
  for (const item of list) {
    const pair = Array.isArray(item) ? item : [(item as ClutterRange)?.start, (item as ClutterRange)?.end];
    const [start, end = start] = pair as unknown[];
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(start) || !Number.isFinite(end)) return null;
    out.push({ start: Math.trunc(start), end: Math.trunc(end) });
  }
  return out;
}

export async function generateClutter(doc: ScriptDoc, config: AppConfig, clientOverride?: LlmClient, signal?: AbortSignal): Promise<ClutterDoc> {
  const client = clientOverride ?? createLlmClient(withLightReasoning(config));
  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const context = buildClutterInput(doc);
  let ranges: ClutterRange[] | null = null;
  for (let attempt = 0; attempt < 2 && !ranges; attempt++) {
    const result = await client.complete({
      system: CLUTTER_SYSTEM_PROMPT,
      jsonNote: CLUTTER_JSON_NOTE,
      schema: CLUTTER_JSON_SCHEMA,
      context,
      cacheKey: promptCacheKey("clt", `v${CLUTTER_PROMPT_VERSION}`),
      instruction: "找出开头和结尾的制作信息段号区间。",
      maxOutputTokens: 4_000, // 思考型模型的 reasoning 也计入上限，2000 时约两成被截断
      signal,
    });
    usage.inputTokens += result.usage.inputTokens;
    usage.outputTokens += result.usage.outputTokens;
    usage.cacheReadTokens += result.usage.cacheReadTokens;
    usage.cacheWriteTokens += result.usage.cacheWriteTokens;
    if (result.text === null) continue;
    ranges = parseClutterOutput(result.text);
  }
  if (!ranges) throw new Error("制作信息识别输出不合规");
  return {
    // 存校验后的结果:读取时再校验一次(规则若收紧，旧结果也跟着收紧)
    ranges: validateClutter(doc, ranges),
    model: config.model,
    promptVersion: CLUTTER_PROMPT_VERSION,
    inputFingerprint: await clutterInputFingerprint(doc),
    updatedAt: new Date().toISOString(),
    usage,
  };
}

/** 是否需要(重新)识别:没有结果、提示词版本变了、或开头/结尾内容变了 */
export async function clutterIsCurrent(store: KVStore, doc: ScriptDoc): Promise<boolean> {
  const saved = await loadClutter(store, doc.id);
  return Boolean(saved && saved.promptVersion === CLUTTER_PROMPT_VERSION && saved.inputFingerprint === (await clutterInputFingerprint(doc)));
}
