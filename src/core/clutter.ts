import type { AppConfig } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { Paragraph, ScriptDoc } from "../types.ts";
import { sha256Hex } from "./hash.ts";
import { createLlmClient } from "./llm.ts";
import { withLightReasoning } from "./llm-compat.ts";
import type { LlmClient, LlmUsage } from "./llm-types.ts";

/**
 * 「制作信息」识别:剧本开头/结尾的编剧、后期、CV 名单、版权/授权声明、群号联系方式、广告、分隔线等非剧情内容。
 * 只影响阅读器显示(折叠成一行「制作信息」)和导出(默认不导出)。
 * 结果存在 `clutter:{id}`,独立于 contentHash;不改剧本正文、不改段落编号，也不进入标注/分析/打标签的输入，
 * 所以不会让任何既有缓存失效。
 */
export const CLUTTER_PROMPT_VERSION = 1;
export const HEAD_LINES = 50;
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
export const saveClutter = (store: KVStore, id: string, doc: ClutterDoc) => putJson(store, clutterKey(id), doc);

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
- 制作名单:编剧/作者/策划/导演/后期/美工/宣传/校对/监制/出品方/剧团、CV/配音/人声音效名单、特别鸣谢;
- 版权/授权声明:禁止转载/商用/二改、仅供学习交流、版权归属、纯属虚构声明;
- 联系方式与广告:QQ群/群号/微信/微博/B站视频号、招募 CV/后期、求点赞关注、工作室承接业务;
- 剧本外的说明标签:如「一男一女古风普本」「类型:现代都市」这类分类说明，以及只起分隔作用的符号行;
一定不要选:
- 任何角色台词、人物介绍、剧情旁白、场景/动作/音效提示、BGM 提示;
- 报幕/开场白(演员要念出来的,如「欢迎收听由某某出品的…」)、剧本标题、故事简介、演绎提示(如「有混响提示的地方再开混响」);
- 拿不准的段落。宁可漏选，也不要错选。
只在开头连续的一段和结尾连续的一段里选;区间两端都包含。没有就输出空数组。只输出 JSON。`;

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

export async function clutterInputFingerprint(doc: ScriptDoc): Promise<string> {
  return sha256Hex(JSON.stringify([CLUTTER_PROMPT_VERSION, CLUTTER_SYSTEM_PROMPT, buildClutterInput(doc)]));
}

/* ── 校验:把模型(或规则)给出的段号收拢成开头/结尾连续块，任何台词/人物介绍都不折叠 ── */

/** 夹在制作信息之间不打断连续性、本身也可以一起折叠的段落 */
const isGap = (p: Paragraph) => p.type === "boundary" || !String(p.text ?? "").trim();
/** 不打断连续性、但永远不折叠(标题、插图) */
const isKeptFiller = (p: Paragraph) => p.type === "prelude" || p.type === "heading" || p.type === "image";
/** 永远不折叠的类型 */
const NEVER: ReadonlySet<Paragraph["type"]> = new Set(["dialogue", "cast", "sound", "bgm", "lyrics", "image", "prelude", "heading"]);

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
    for (const p of inside) if (!NEVER.has(p.type) && !isGap(p)) flagged.add(p.index);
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
      } else if (isKeptFiller(p)) {
        cur = null; // 标题不折叠:前后分成两块
      } else break; // 碰到正文就停:只折开头/结尾连续的一段
    }
    return out;
  };
  const headRuns = runs(head);
  const tailRuns = runs([...tail].reverse()).map((r) => ({ start: Math.min(r.start, r.end), end: Math.max(r.start, r.end) }));
  // 结尾块按正序;开头和结尾窗口不重叠，区间也不会重叠
  const all = [...headRuns, ...tailRuns.reverse()];
  // 至少要有一段真正的文字(纯分隔线不算)
  return all.filter((r) => [...byIndex.values()].some((p) => p.index >= r.start && p.index <= r.end && !isGap(p)));
}

/* ── 规则兜底(AI 结果还没有时用):只认非常明确的格式 ── */

const STAFF = /^(原著|原作|作者|编剧|文案|策划|导演|后期|美工|美术|海报|宣传|宣发|校对|监制|出品|统筹|剪辑|混音|字幕|作曲|作词|编曲|cv|CV|配音)\s*[:：]/;
const COPYRIGHT = /((禁止|严禁|未经).{0,16}(转载|商用|二改|改编|公演|授权|搬运))|版权(声明|归)|仅供.{0,8}(学习|交流)|纯属虚构/;
const CONTACT = /((QQ|qq|扣扣)?群号?\s*[:：]?\s*\d{6,})|BV[0-9A-Za-z]{8,}/;
const SEPARATOR = /^[\s\-—=*~·•❉★☆_.。]{3,}$/;

export function ruleFlags(doc: ScriptDoc): ClutterRange[] {
  const { head, tail } = windows(doc);
  const out: ClutterRange[] = [];
  for (const p of [...head, ...tail]) {
    if (!["narration", "emphasis", "announce"].includes(p.type)) continue;
    const lines = String(p.text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length && lines.every((l) => STAFF.test(l) || COPYRIGHT.test(l) || CONTACT.test(l) || SEPARATOR.test(l))) {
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
