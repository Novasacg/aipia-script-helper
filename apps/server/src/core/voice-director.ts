import { JSONParser } from "@streamparser/json";
import type { AppConfig } from "../config.ts";
import type { ScriptDoc } from "../types.ts";
import { getJson, putJson, type KVStore } from "../storage/types.ts";
import { sha256Hex } from "./hash.ts";
import { parseJsonValue } from "./json-repair.ts";
import { addUsage } from "./llm-usage.ts";
import { createLlmClient } from "./llm.ts";
import {
  DEFAULT_FIRST_CHUNK_REPLY,
  formatCacheHitRate,
  llmReasoningFingerprint,
  promptCacheKey,
  reasoningOutputBudget,
  REPAIR_FIRST_CHUNK_REPLY,
  shouldReplayFirstChunk,
  supportsFirstChunkReplay,
  WarmAnchorCache,
} from "./llm-compat.ts";
import type { LlmClient, LlmUsage } from "./llm-types.ts";
import { buildScriptContext, INJECTION_GUARD } from "./prompt.ts";
import { isCurrentScriptGeneration, scriptSnapshotEpoch, ScriptUnavailableError, withCurrentScriptGeneration, type ScriptGenerationToken } from "./script-lifecycle.ts";
import { buildTtsRequest, lineSpeed, splitStageCues, TTS_SPEEDS, type TtsRequest } from "./tts.ts";
import { asksForCrying, cueDistance, openingEntry, isCryingCue, performanceText } from "./tts-performance.ts";

/**
 * 朗读导演(后台「示范朗读」里的开关,默认开):示范朗读不再用标注里的 voice,改由一次按场的请求专门给语音模型说戏。
 * 标注的 voice 逐组生成,各组看不到前后,同一角色相邻句情绪一平一冲;导演先通读整场,把一场分 1–4 段,
 * 每段各角色共用一档强度(low/mid/high),各给一句底色,再逐句写意图和情绪边界。
 *
 * 2026-10-28《棋握榆梅》#213–#279 三版试听定下的写法(v1 只写声音 → 情绪读错;v2 逐句推高压低 → 用力过猛、泄气句又慢又拖):
 * - 强度按段给,段里不逐句推;段落强度由代码换成语速、响度和句间停顿(ENERGY),不写进说戏;
 * - 说戏只写意图 + 情绪边界 + 至多一个处理,不写泄气状态词(懵/愣/发空/塌…,会被念得又慢又拖),加劲词只许高段用;
 * - 哭只在原文提示处,低中段只写嗓子发紧;高段的哭用 guidance 3,底色里的哭留给这一句;
 * - 说戏点名「从“某某”起」的转折处断成句号(语音模型一转情绪就冲过逗号)。
 * v2 保留已试听过的强度与停连规则。按角色区分收放，不把每场都导成冲突。
 * 按 beats、lines 顺序解析，完整的一句可先给阅读器，下游不必等整场。
 */
export const DIRECTOR_VERSION = 2;
// 说戏结构兼容 v1。沿用同一缓存分组，旧本及制作台已排的行无需重新付费。
const DIRECTOR_CACHE_FAMILY = 1;

export const DIRECTOR_SYSTEM = `你是给 pia 戏演员说戏的导演。先通读完整剧本，再排指定的台词。语音模型一次只听到「这个角色的底色 + 这一句的说戏」，看不到剧本，也听不到搭档。让人听出角色在跟谁说、想让对方有什么反应。按以下顺序输出。

一、arc 用一句话写清本场关系的变化，转折用行号定位，最多 50 字。独白可以是说服自己的过程。日常闲聊可以没有转折，不安排虚构的高潮。

二、beats 只在态度或话题真正转向时分段，1–4 段。from 用这一段第一句指定台词的行号。energy 管整段的节奏和音量。low 是家常、试探、情绪藏得住，mid 是玩笑、恳求、摊开说、冷冷回绝，high 只留给当面激烈冲突或情感顶点。相邻段通常只差一档。叹号、问号都不等于喊叫。
tones 给这段实际开口的每个角色各写一个 14 字内的底色，写情绪和分寸。即使同在 high 段，一人可以“气得发颤，逼他认账”，另一人可以“冷淡，故意不接招”。同一角色隔几句再开口，要接住他自己上次的情绪和对方刚给的反应。独白、多人戏逐人判断。角色只知道当时已经发生的事。底色里不写哭、泪、哽咽和单句动作。

三、lines 每句一项，按指定顺序逐句给出。无论返回次序如何，情绪、意图和接话始终依据剧本原顺序。
voice 是此句的意图，加至多一个听得见的处理，不复述底色。照顾括号提示在句首、句中或句尾的位置。先辨反话、掩饰、欲言又止，再找一个能传出潜台词的声音细节。原文没有的叹气、笑声、哭声不要添。明确的叹气、笑声、咳嗽会自动放回原位，voice 只写说话的口气，不要让模型再笑一声。问话分清真要答案、反问、质疑和确认，收尾各不相同。短应答只写意图，12 字以内。普通台词不超过 30 字。
同一句“行啊”，答应朋友邀约可以写“带笑应下，尾音轻扬”，识破谎言可以写“假意应下，尾音收冷”。“我没事，你先走吧。”可以是「装得轻松宽他的心，重音落在“先”上」。同一场里避免每句都重读、句句上挑。重音、转折只引用本句原词，用中文双引号。
四十字以上的长台词整段一次合成。用 150 字以内写开口意图和整段走向，至多两处转折，写成「从“可是”起冷下来」，“可是”须在本句标点后。high 段长台词如有顶点只能有一个。往外放可写“一句比一句高、一句比一句重，到‘……’最高”，往里收可写“一句比一句冷、一句比一句硬，到‘……’最重，音量压着”。low 和 mid 不写最重、砸、狠、顶回去或往外放。
语音模型容易把状态演过头。失神、泄气只写意图，如“像在问自己”，不写懵、愣、发空、塌、气接不上、没力气、发虚、发软。不写失控、歇斯底里、压不住、爆发、厉声。底色和 voice 都不写剧情、场景、表情、动作经过、台词复述、比刚才、比上一句、字段标签。快慢由 energy 管，停连另标。避免慢慢、急促、一口气、一字一顿、拖长、停顿等节奏指令。

cry 默认 none。只在作者明确提示说话人此处有哭、泣、落泪或哽咽时才标。别人的眼泪、劝人别哭、强忍没哭、哭笑不得都不算。low 和 mid 至多 tears，voice 只写“嗓子发紧”。high 的 tears 写“忍着眼泪，嗓子发紧，话里带着哭音”。sob 是已哭出声，开头就哭可写“一开口就哭着喊，话里带着哭音，说着说着抽噎起来”，句中才哭要从紧跟提示的原词标起。哭喊上扬的长句写清顶点。
distance 按原文和站位判断。inner 是心声、自语，whisper 是耳语，close 是贴近、压低，normal 是普通对话，far 是隔远呼喊。
phrasing 决定句内停连。照原标点读时直接填空字符串。需要调整才照抄整句要念的字，去掉括号提示，其余字不增删改。话赶话、短促的称呼后可删一两处逗号、顿号、分号或冒号。十几个字连着没有标点时在意群交界补 /，如“我这辈子最后悔的/就是认识了你”，每句至多两处。欲言又止或重话出口前可用 // 断开，至多一处。句号、问号、叹号、省略号、破折号都保留。
entry 管上一句到这一句。通常 follow，cut 只给抢话、打断，beat 只在动作、沉默、转场或听完重话后停一拍。全本第一句用 follow。
${INJECTION_GUARD}`;

export const DIRECTOR_JSON_NOTE =
  `只输出严格 JSON，先写 arc 和 beats，再写 lines。格式为 {"arc":"本场走向","beats":[{"from":行号,"energy":"low|mid|high","tones":[{"role":"角色名","tone":"底色"}]}],"lines":[{"index":行号数字,"voice":"...","distance":"inner|whisper|close|normal|far","cry":"none|tears|sob","phrasing":"需要调整停连的整句或空字符串","entry":"cut|follow|beat"}]}。第一段从本场第一句开始，lines 依次覆盖指定的每一句。`;

export const DIRECTOR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["arc", "beats", "lines"],
  properties: {
    arc: { type: "string" },
    beats: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["from", "energy", "tones"],
        properties: {
          from: { type: "integer" },
          energy: { type: "string", enum: ["low", "mid", "high"] },
          tones: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["role", "tone"],
              properties: { role: { type: "string" }, tone: { type: "string" } },
            },
          },
        },
      },
    },
    lines: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "voice", "distance", "cry", "phrasing", "entry"],
        properties: {
          index: { type: "integer" },
          voice: { type: "string" },
          distance: { type: "string", enum: ["inner", "whisper", "close", "normal", "far"] },
          cry: { type: "string", enum: ["none", "tears", "sob"] },
          phrasing: { type: "string" },
          entry: { type: "string", enum: ["cut", "follow", "beat"] },
        },
      },
    },
  },
} as const;

export type Energy = "low" | "mid" | "high";
export type Entry = "cut" | "follow" | "beat";

export interface Beat {
  from: number;
  energy: Energy;
  /** 角色 → 这段的底色 */
  tones: Record<string, string>;
}

export interface DirectedLine {
  voice: string;
  distance: "inner" | "whisper" | "close" | "normal" | "far";
  cry: "none" | "tears" | "sob";
  phrasing: string;
  entry: Entry;
}

/** 一次导演请求排的一块:一场,或长场里的一部分 */
export interface DirectorBlock {
  /** 段号范围(含两端,含旁白音效,供提示词指认位置) */
  from: number;
  to: number;
  /** 要说戏的台词段号 */
  lines: number[];
  /** 长场切开时:第几部分/共几部分 */
  part?: { n: number; of: number; sceneFrom: number; sceneTo: number };
}

interface StoredDirection {
  v: number;
  model: string;
  createdAt: string;
  arc: string;
  beats: Beat[];
  lines: Record<string, DirectedLine>;
}

/** 换场(换 BGM、报幕、分幕、唱段):导演按场排 */
const SCENE_BREAK = new Set(["bgm", "announce", "prelude", "heading", "lyrics"]);
/** 长场均分成几块，控制模型单次输出长度 */
export const DIRECTOR_MAX_BLOCK_LINES = 24;

function isDirected(p: ScriptDoc["paragraphs"][number]): boolean {
  return p.type === "dialogue" && !p.voiceEffect && !!splitStageCues(performanceText(p)).spoken;
}

export function directorBlocks(doc: ScriptDoc): DirectorBlock[] {
  const scenes: { from: number; to: number; lines: number[] }[] = [];
  let current: { from: number; to: number; lines: number[] } | null = null;
  for (const p of doc.paragraphs) {
    if (SCENE_BREAK.has(p.type)) {
      if (current) scenes.push(current);
      current = null;
      continue;
    }
    current ??= { from: p.index, to: p.index, lines: [] };
    current.to = p.index;
    if (isDirected(p)) current.lines.push(p.index);
  }
  if (current) scenes.push(current);
  const blocks: DirectorBlock[] = [];
  for (const scene of scenes) {
    if (!scene.lines.length) continue;
    if (scene.lines.length <= DIRECTOR_MAX_BLOCK_LINES) {
      blocks.push(scene);
      continue;
    }
    const of = Math.ceil(scene.lines.length / DIRECTOR_MAX_BLOCK_LINES);
    const size = Math.ceil(scene.lines.length / of);
    for (let n = 0; n < of; n++) {
      const lines = scene.lines.slice(n * size, (n + 1) * size);
      if (!lines.length) continue;
      blocks.push({
        from: n === 0 ? scene.from : lines[0],
        to: n === of - 1 ? scene.to : lines.at(-1)!,
        lines,
        part: { n: n + 1, of, sceneFrom: scene.from, sceneTo: scene.to },
      });
    }
  }
  return blocks;
}

const indexes = new WeakMap<ScriptDoc, ReturnType<typeof buildIndex>>();
function buildIndex(doc: ScriptDoc) {
  const blocks = directorBlocks(doc);
  const blockByIndex = new Map<number, number>();
  blocks.forEach((block, at) => block.lines.forEach(i => blockByIndex.set(i, at)));
  let promptKey: Promise<string> | undefined;
  return {
    blocks, blockByIndex, byIndex: new Map(doc.paragraphs.map(p => [p.index, p])),
    // 只读查询不生成全文。后台各场共享前缀摘要，索引随文档快照一起释放。
    cacheKey: () => promptKey ??= sha256Hex(buildScriptContext(doc)).then(digest => promptCacheKey("dir", digest)),
  };
}

export function directorIndex(doc: ScriptDoc) {
  let index = indexes.get(doc);
  if (!index) indexes.set(doc, index = buildIndex(doc));
  return index;
}

interface Carry {
  energy: Energy;
  tones: Record<string, string>;
  /** 上一块和这一块是同一场 */
  sameScene: boolean;
}

export function buildBlockInstruction(
  doc: ScriptDoc,
  block: DirectorBlock,
  carry: Carry | null,
  retry?: { missing: number[]; arc: string; beats: Beat[] },
  playFrom?: number,
): string {
  const { byIndex } = directorIndex(doc);
  const wanted = retry?.missing ?? block.lines;
  // 始终按原顺序展示正文和上下文，只调整模型返回 lines 的顺序。
  const lines = wanted.map((i) => {
    const p = byIndex.get(i);
    return `#${i} ${p?.role ?? "?"}:${p ? performanceText(p).trim() : ""}`.replace(/\s+/gu, " ");
  });
  const start = playFrom === undefined ? 0 : wanted.findIndex(i => i >= playFrom);
  const order = start > 0
    ? `播放从 #${wanted[start]} 开始。arc 和 beats 仍按正文顺序从 #${block.lines[0]} 开始。仅调整 lines 输出顺序，依次给出行号 ${[...wanted.slice(start), ...wanted.slice(0, start)].join("、")}，每句仍接原剧本的上一句。`
    : `先给 arc 和 beats，再按原编号依次给下列 ${lines.length} 句的 lines。`;
  const where = block.part
    ? `这一场是剧本 #${block.part.sceneFrom}–#${block.part.sceneTo},太长,分 ${block.part.of} 次排,这次排第 ${block.part.n} 部分 #${block.from}–#${block.to}(arc 和 beats 只写这一部分)`
    : `这一场是剧本 #${block.from}–#${block.to}`;
  const tones = carry ? Object.entries(carry.tones).map(([role, tone]) => `${role}:${carry.energy},${tone}`) : [];
  const carryText = !tones.length ? "" : carry!.sameScene
    ? `\n\n同一场上一部分结尾那段的强度和底色(紧接着往下,不要重新起):\n${tones.join("\n")}`
    : `\n\n上一场结尾那段的强度和底色(只供衔接参考;换场、隔了时间可以重新起):\n${tones.join("\n")}`;
  const retryText = retry?.beats.length
    ? `\n\n本次只补漏句，延续上一轮的 arc 和 beats。\n${retry.arc}\n${JSON.stringify(retry.beats)}`
    : "";
  // 和完整剧本一样包在素材边界内，防止台词、角色名或模型写的承接信息变成新指令。
  const material = (lines.join("\n") + carryText + retryText).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  return `${where}。联系上下场的旁白、音效和原生提示。${order}原样念时 phrasing 填空字符串，调整停连才抄到句尾。\n<script_text>\n${material}\n</script_text>`;
}

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback;

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const safeIndex = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

interface DirectionDraft {
  arc: string;
  beats: Beat[];
  lines: Map<number, DirectedLine>;
}

function plainText(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > 2 * max) return "";
  const text = value.replace(/\s+/gu, " ").trim();
  if (Array.from(text).length > max || !/[\p{L}\p{N}]/u.test(text) || /^(?:同上|无|暂无|略|null|none|n\/?a)[。.]?$/iu.test(text)) return "";
  return text;
}

function readLine(raw: Record<string, unknown>): DirectedLine | null {
  const body = plainText(raw.voice, 220).replace(/^(?:(?:voice|意图|说戏|表演指导)\s*[：:]\s*)+/iu, "");
  const voice = plainText(body, 220);
  if (!voice) return null;
  return {
    voice,
    distance: pick(raw.distance, ["inner", "whisper", "close", "normal", "far"], "normal"),
    cry: pick(raw.cry, ["none", "tears", "sob"], "none"),
    phrasing: plainText(raw.phrasing, 1500),
    entry: pick(raw.entry, ["cut", "follow", "beat"], "follow"),
  };
}

/** 首条合格结果胜出。流式可见的行不得被尾包里的同号行或补句结果改写。 */
function acceptLine(draft: DirectionDraft, entry: unknown, wanted: Set<number>): void {
  if (!record(entry) || !safeIndex(entry.index) || !wanted.has(entry.index) || draft.lines.has(entry.index)) return;
  const line = readLine(entry);
  if (line) draft.lines.set(entry.index, line);
}

function readBeats(input: unknown, wanted?: Set<number>): Beat[] {
  const beats = new Map<number, Beat>();
  for (const beat of Array.isArray(input) ? input : []) {
    if (!record(beat) || !safeIndex(beat.from) || (wanted && !wanted.has(beat.from)) || beats.has(beat.from)) continue;
    const tones: Record<string, string> = Object.create(null);
    // 上游返回数组，落盘时按角色名索引。
    const items = record(beat.tones) ? Object.entries(beat.tones).map(([role, tone]) => ({ role, tone })) : beat.tones;
    for (const item of Array.isArray(items) ? items : []) {
      if (!record(item) || typeof item.role !== "string") continue;
      const role = item.role.trim();
      const tone = plainText(item.tone, 50);
      if (tone && role && role.length <= 150 && !/[\r\n]/u.test(role)) tones[role] = tone;
    }
    beats.set(beat.from, { from: beat.from, energy: pick(beat.energy, ["low", "mid", "high"], "mid"), tones });
  }
  return [...beats.values()].sort((a, b) => a.from - b.from);
}

export function parseDirection(text: string | null, wanted: number[], blockLines = wanted): DirectionDraft {
  const draft: DirectionDraft = { arc: "", beats: [], lines: new Map() };
  if (!text) return draft;
  let value: unknown;
  try {
    value = parseJsonValue(text);
  } catch {
    return draft;
  }
  if (!record(value)) return draft;
  const want = new Set(wanted);
  for (const entry of Array.isArray(value.lines) ? value.lines : []) acceptLine(draft, entry, want);
  draft.arc = plainText(value.arc, 220);
  draft.beats = readBeats(value.beats, new Set(blockLines));
  return draft;
}

/**
 * 只接收顶层已闭合的 beats 和完整的单行对象。无流、代码围栏、非标准 JSON 和
 * 先写 lines 的模型仍走最终解析。保留已验证的前半场，截断时只补缺行。
 */
function directionStream(draft: DirectionDraft, missing: number[], block: DirectorBlock): (delta: string) => void {
  const parser = new JSONParser({ paths: ["$.arc", "$.beats", "$.lines.*"], keepStack: false });
  const wanted = new Set(missing);
  let invalid = false;
  let pending = "";
  parser.onError = () => { invalid = true; };
  parser.onValue = ({ key, value, stack }) => {
    if (stack.length === 1 && key === "arc" && !draft.arc) draft.arc = plainText(value, 220);
    if (stack.length === 1 && key === "beats" && !draft.beats.length) {
      draft.beats = readBeats(value, new Set(block.lines));
    }
    if (stack[1]?.key === "lines" && typeof key === "number" && draft.beats[0]?.from === block.lines[0]) {
      acceptLine(draft, value, wanted);
    }
  };
  return (delta) => {
    if (invalid || parser.isEnded) return;
    // 上游可能在 UTF-16 代理对中间分包，逐包编码前先接回去。
    delta = pending + delta;
    pending = /[\uD800-\uDBFF]$/.test(delta) ? delta.slice(-1) : "";
    if (pending) delta = delta.slice(0, -1);
    if (delta) parser.write(delta);
  };
}

/**
 * 段落强度 → 两人共用的语速、响度和句间停顿。v2 高段 ×1.05 被情绪拖慢抵掉(第 3 场反比第 1 场慢),所以高段给到 ×1.12;
 * 低段不放慢(v2 的 ×0.95 让短句更拖)。gap:高段句间停顿缩到七成。
 */
export const ENERGY: Record<Energy, { speed: number; db: number; gap: number }> = {
  low: { speed: 1, db: -2, gap: 1 },
  mid: { speed: 1.03, db: 0, gap: 1 },
  high: { speed: 1.12, db: 2, gap: 0.7 },
};
/** 原文带叹号的喊话在本段基础上响一点 */
export const SHOUT_DB = 2;
/** 哭着往上推的句子少提速:v2 #279 0.97 一路推到顶,v3 高段 ×1.12 → 1.01 后半段反而往回落 */
export const CRY_SPEED = 1.08;
const TONE_CRY_RE = /哭|泣|泪|哽咽|呜咽|抽噎/u;
const MAX_SPEED = Math.max(...TTS_SPEEDS);

export function beatOf(beats: Beat[], index: number): Beat {
  let hit: Beat = { from: index, energy: "mid", tones: {} };
  for (const b of beats) if (b.from <= index) hit = b;
  return hit;
}

export function joinInstructions(tone: string | undefined, voice: string): string {
  const head = (tone ?? "").trim().replace(/[，,。；;、\s]+$/u, "");
  if (!head || (voice.startsWith(head) && (voice.length === head.length || /[，,。；;、\s]/u.test(voice[head.length])))) return voice;
  return `${head}。${voice}`;
}

/** 底色管整段,写了哭会让段里每句都哭(导演仍会写「恨到底，哭喊着撂狠话」);去掉正面写哭的小句,「不哭」这类边界留着 */
export function cleanTone(tone: string | undefined): string {
  if (!tone || !TONE_CRY_RE.test(tone)) return tone ?? "";
  return tone.split(/[，,。;；]/u).filter(c => c && !isCryingCue(c) && !/(?:含|忍|带|噙)[着住]?(?:眼)?泪/u.test(c)).join("，");
}

/**
 * 说戏点名「从“某某”起」的转折处断成句号:v2 #230「你的算计，不过输了也好」逗号只停 0.09s,
 * 语音模型一转情绪就冲过了逗号。只改紧挨在路标前面的逗号顿号分号冒号,路标在句首或前面没有标点的不动(免得断在词中间)。
 */
export function breakAtTurns(text: string, voice: string): string {
  let out = text;
  let remaining = 2;
  for (const m of voice.matchAll(/从[“"‘「『]([^”"’」』]{1,12})[”"’」』]起/gu)) {
    // 同一个词可在句首、词中和转折处各出现一次，只在唯一匹配的软标点处断。
    const marks = [...out.matchAll(/[，,、；;：:]/gu)].filter(mark => out.startsWith(m[1], mark.index + 1));
    if (marks.length !== 1) continue;
    const at = marks[0].index;
    out = `${out.slice(0, at)}。${out.slice(at + 1)}`;
    if (--remaining === 0) break;
  }
  return out;
}

export interface DirectedSpeech {
  /** 合成请求(未含语速) */
  request: TtsRequest;
  /** 段落强度给的语速倍数,和角色语速、长句放慢相乘 */
  pace: number;
  /** 段落强度给的句间停顿倍数 */
  gap: number;
  entry: Entry;
}

/** 导演说戏 → 合成请求:底色 + 这句说戏拼成指导,段落强度定语速和响度,只有高段的哭用 guidance 3 */
export function directedTtsRequest(text: string, role: string | undefined, line: DirectedLine, beat: Beat): DirectedSpeech | null {
  const energy = ENERGY[beat.energy];
  const { spoken, cues } = splitStageCues(text);
  // “别哭”“哭笑不得”和在场其他人的泪不能把整场导成哭戏。作者明确的距离优先。
  const sourceCry = cues.some(isCryingCue);
  const crying = beat.energy === "high" && sourceCry;
  const distance = cueDistance(cues) ?? line.distance;
  const toneRaw = role && beat.tones && Object.hasOwn(beat.tones, role) && typeof beat.tones[role] === "string"
    ? beat.tones[role] : undefined;
  // 哭的那句自己留着底色里的哭(v3 #279 底色被删成「恨到底」,后半段越哭越轻)
  const tone = crying ? (toneRaw ?? "") : cleanTone(toneRaw);
  let voice = crying ? line.voice : cleanTone(line.voice);
  // 漏写哭声或把哽咽写成了哭喊时，按作者提示和这一段的强度兜底。
  if (crying && !asksForCrying(voice)) {
    voice = joinInstructions(voice, line.cry === "sob" ? "说着抽噎起来，咬字仍然清楚" : "嗓子发紧，话里带着哭音");
  } else if (sourceCry && !crying && !/(?:嗓子|喉头|嗓音).{0,3}紧/u.test(voice)) {
    voice = joinInstructions(voice, "嗓子发紧");
  }
  const built = buildTtsRequest(text, { performance: "", distance, voice: joinInstructions(tone, voice), phrasing: line.phrasing });
  if (!built) return null;
  // 耳语、独白里的叹号常是情绪重音。保持作者给的距离，避免高强度和叹号叠加抬响。
  const quiet = distance === "inner" || distance === "whisper" || distance === "close";
  const shout = !quiet && /[！!]/u.test(spoken) && (beat.energy === "high" || distance === "far");
  const energyDb = quiet ? Math.min(0, energy.db) : energy.db;
  // 句中的「沉默」已经在句内停过，不能再给上一句和这一句之间补一个空拍。
  const opening = openingEntry(text);
  return {
    request: {
      // 哭着往上推的长句不在转折处断句号:v3 #279「苟延残喘。可我不敢死」断开后顶点没起来
      text: crying ? built.text : breakAtTurns(built.text, voice),
      instructions: built.instructions,
      levelDb: (built.levelDb ?? 0) + energyDb + (shout ? SHOUT_DB : 0),
      // 低中段原文写了哽咽也只嗓子发紧，guidance 2(v2 #247 给 3 情绪太高)
      ...(crying ? { crying: true } : {}),
      ...(built.keepBreath || crying ? { keepBreath: true } : {}),
    },
    pace: crying ? CRY_SPEED : energy.speed,
    gap: energy.gap,
    entry: opening ?? line.entry,
  };
}

/** 角色语速 × 长句放慢 × 段落强度;不超过玩家能选的最快一档 */
export function directedSpeed(roleSpeed: number, text: string, pace: number): number {
  return Math.min(MAX_SPEED, Math.round(lineSpeed(roleSpeed, text) * pace * 100) / 100);
}

export function directorConfigFingerprint(config: AppConfig): string {
  const baseUrl = config.provider === "openai" ? config.openaiCompatBaseUrl : config.anthropicBaseUrl;
  const format = config.provider === "openai" ? config.openaiCompatFormat : "";
  return `${config.provider}|${format}|${baseUrl}|${config.model}|reasoning:${llmReasoningFingerprint(config)}`;
}

async function blockKey(doc: ScriptDoc, block: DirectorBlock, fingerprint: string): Promise<string> {
  // 正文哈希不含 HTML 的行内提示。只在说戏输入确有变动时加入，纯文本旧缓存照常命中。
  const { byIndex } = directorIndex(doc);
  const changes = block.lines.filter(i => {
    const p = byIndex.get(i);
    return p?.inlineCues?.length && performanceText(p) !== p.text;
  }).map(i => [i, byIndex.get(i)!.inlineCues]);
  const digest = await sha256Hex(JSON.stringify([DIRECTOR_CACHE_FAMILY, fingerprint, doc.contentHash, block.from, block.to, block.lines, ...changes]));
  return `vdir:${doc.id}:${digest}`;
}

async function loadDirection(store: KVStore, key: string): Promise<StoredDirection | null> {
  const doc = await getJson<StoredDirection>(store, key);
  if (!doc || (doc.v !== 1 && doc.v !== DIRECTOR_VERSION) || !record(doc.lines) || !Array.isArray(doc.beats)) return null;
  doc.arc = plainText(doc.arc, 220);
  doc.beats = readBeats(doc.beats);
  for (const [index, line] of Object.entries(doc.lines)) {
    const safe = record(line) ? readLine(line) : null;
    if (safe) doc.lines[index] = safe;
    else delete doc.lines[index];
  }
  return doc;
}

function missingLines(block: DirectorBlock, direction: StoredDirection | null): number[] {
  return block.lines.filter(index => !direction?.lines[index]);
}

export interface LineDirection {
  line: DirectedLine;
  beat: Beat;
}

/** 整本排到哪了(按块):排好几块、失败几块(还在冷却里)、是不是正在排 */
export interface DirectProgress {
  total: number;
  done: number;
  failed: number;
  running: boolean;
  missingLines?: number[];
}

/** 整本一块块排时连着失败几块就停:多半是模型配置或上游的问题,后面的也排不出来 */
const DIRECT_ALL_MAX_FAILURES = 2;

interface LineOptions {
  waitMs?: number;
  cachedOnly?: boolean;
  /** 阅读器可复用当前流里已校验的整句。制作台默认只看已落盘的结果。 */
  live?: boolean;
  generation?: ScriptGenerationToken;
  prefetch?: boolean;
}

export interface VoiceDirectorOptions {
  /** 同时跑几场导演请求 */
  concurrency?: number;
  /** 后台补录最多等导演多久。首播只读已就绪的行，不受此超时影响 */
  waitMs?: number;
  /** 导演失败后多久内这块直接按标注读,不再每句都等一遍 */
  failMs?: number;
  clientFor?: (config: AppConfig) => LlmClient;
}

/**
 * 导演任务注册表:每块一份缓存(`vdir:{id}:{sha256}`,全站共享),同一块只跑一次,后来的请求共用同一个任务和流式进度。
 * 一块排好后顺手排下一块,连读到下一场时多半已排好。注册表在进程内存,多实例部署需改共享存储。
 */
export class VoiceDirector {
  private readonly requests = new Map<string, Set<AbortController>>();

  cancelScript(id: string): void {
    for (const controller of this.requests.get(id) ?? []) controller.abort(new ScriptUnavailableError());
    this.requests.delete(id);
  }

  private snapshot(doc: ScriptDoc): ScriptGenerationToken {
    return { store: this.store, id: doc.id, epoch: scriptSnapshotEpoch(doc) };
  }

  private check(token: ScriptGenerationToken) {
    if (!isCurrentScriptGeneration(this.store, token)) throw new ScriptUnavailableError();
  }

  private readonly running = new Map<string, Promise<StoredDirection | null>>();
  private readonly live = new Map<string, DirectionDraft>();
  private readonly failedUntil = new Map<string, number>();
  /** 整本排的任务,键 = 剧本 + 内容哈希 + 配置指纹 */
  private readonly chains = new Map<string, Promise<void>>();
  /** 冷启动预热闸门与首块锚点记忆：同一本剧本同一配置的首块先写稳前缀缓存，再放行并发块并复放首块锚点。 */
  private readonly warmups = new Map<string, Promise<void>>();
  private readonly warmAnchors = new WarmAnchorCache();
  // 不支持复放的模型仍需串行预热首块，只记录过期时间，不保留场次指令。
  private readonly warmedUntil = new Map<string, number>();
  private readonly waiting: (() => void)[] = [];
  private active = 0;
  private readonly concurrency: number;
  private readonly waitMs: number;
  private readonly failMs: number;
  private readonly clientFor: (config: AppConfig) => LlmClient;
  private readonly store: KVStore;

  constructor(store: KVStore, options: VoiceDirectorOptions = {}) {
    this.store = store;
    this.concurrency = options.concurrency ?? 3;
    this.waitMs = options.waitMs ?? 150_000;
    this.failMs = options.failMs ?? 10 * 60_000;
    this.clientFor = options.clientFor ?? createLlmClient;
  }

  /**
   * 这句的说戏和所在的段;没排出来(失败、超时、这句漏了)返回 null,调用方按标注读。
   * waitMs:这次最多等多久(制作台全本合成不设超时,传 Infinity)。
   */
  async forLine(doc: ScriptDoc, index: number, config: AppConfig, options: LineOptions = {}): Promise<LineDirection | null> {
    const generation = options.generation ?? this.snapshot(doc);
    this.check(generation);
    const { blocks, blockByIndex } = directorIndex(doc);
    const at = blockByIndex.get(index);
    if (at === undefined) return null;
    const fingerprint = directorConfigFingerprint(config);
    const key = await blockKey(doc, blocks[at], fingerprint);
    const task = generation.epoch + "|" + key;
    const draft = options.live && this.live.get(task);
    const ready = draft && draft.beats[0]?.from === blocks[at].lines[0] && draft.lines.get(index);
    if (ready) {
      this.check(generation);
      return { line: ready, beat: beatOf(draft.beats, index) };
    }
    let direction = await loadDirection(this.store, key);
    if (!direction?.lines[index] && !options.cachedOnly) {
      if ((this.failedUntil.get(task) ?? 0) > Date.now()) return null;
      const waitMs = options.waitMs ?? this.waitMs;
      const job = this.ensure(doc, blocks, at, key, fingerprint, config, generation, options.live ? index : undefined);
      if (Number.isFinite(waitMs)) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
        try { direction = await Promise.race([job, timeout]); } finally { clearTimeout(timer); }
      } else {
        direction = await job;
      }
    }
    this.check(generation);
    if (direction && !options.cachedOnly && options.prefetch !== false && at + 1 < blocks.length) {
      void this.prefetch(doc, blocks, at + 1, fingerprint, config, generation);
    }
    const line = direction?.lines[String(index)];
    return line ? { line, beat: beatOf(direction!.beats, index) } : null;
  }

  /** 阅读器先确认合成额度，再决定是否允许预排下一场。 */
  prefetchNext(doc: ScriptDoc, index: number, config: AppConfig, generation: ScriptGenerationToken): void {
    const { blocks, blockByIndex } = directorIndex(doc);
    const at = blockByIndex.get(index);
    if (at !== undefined && at + 1 < blocks.length) {
      void this.prefetch(doc, blocks, at + 1, directorConfigFingerprint(config), config, generation);
    }
  }

  /** 一次遍历同时取出整本排戏进度与已排好的逐句说戏，避免制作台全量加载时对 vdir: 扫描两遍。 */
  async cachedSnapshot(doc: ScriptDoc, config: AppConfig): Promise<{ progress: DirectProgress; directions: Map<number, LineDirection> }> {
    const fingerprint = directorConfigFingerprint(config);
    const { blocks } = directorIndex(doc);
    const epoch = scriptSnapshotEpoch(doc);
    const missing: number[] = [];
    const directions = new Map<number, LineDirection>();
    let running = this.chains.has(`${epoch}|${doc.id}:${doc.contentHash}:${fingerprint}`);
    let done = 0;
    let failed = 0;
    for (const block of blocks) {
      const key = await blockKey(doc, block, fingerprint);
      const direction = await loadDirection(this.store, key);
      if (direction) {
        for (const index of block.lines) {
          const line = direction.lines[String(index)];
          if (line) directions.set(index, { line, beat: beatOf(direction.beats, index) });
        }
      }
      const gaps = missingLines(block, direction);
      missing.push(...gaps);
      const task = epoch + "|" + key;
      if (!gaps.length) done++;
      else if (this.running.has(task)) running = true;
      else if ((this.failedUntil.get(task) ?? 0) > Date.now()) failed++;
    }
    return {
      progress: { total: blocks.length, done, failed, running, missingLines: missing },
      directions,
    };
  }

  /** 已排好的各句说戏(按段号),不发导演请求:制作台一次算整本每句的状态用 */
  async cachedDirections(doc: ScriptDoc, config: AppConfig): Promise<Map<number, LineDirection>> {
    return (await this.cachedSnapshot(doc, config)).directions;
  }

  /**
   * 整本从头一块块排(上一块排好再排下一块,好带上它最后一段的强度和底色),排好的跳过;
   * 制作台「AI 说戏」用:人点的,冷却里的失败块也重试。同一本同一配置只跑一条,后来的等同一条。
   */
  directAll(doc: ScriptDoc, config: AppConfig, generation = this.snapshot(doc)): Promise<void> {
    const fingerprint = directorConfigFingerprint(config);
    const chainKey = `${generation.epoch}|${doc.id}:${doc.contentHash}:${fingerprint}`;
    const running = this.chains.get(chainKey);
    if (running) return running;
    const chain = (async () => {
      const { blocks } = directorIndex(doc);
      let failures = 0;
      for (let at = 0; at < blocks.length && failures < DIRECT_ALL_MAX_FAILURES; at++) {
        const key = await blockKey(doc, blocks[at], fingerprint);
        this.check(generation);
        if (!missingLines(blocks[at], await loadDirection(this.store, key)).length) continue;
        this.failedUntil.delete(generation.epoch + "|" + key);
        failures = (await this.ensure(doc, blocks, at, key, fingerprint, config, generation)) ? 0 : failures + 1;
      }
    })().catch(error => {
      if (!(error instanceof ScriptUnavailableError)) throw error;
    }).finally(() => this.chains.delete(chainKey));
    this.chains.set(chainKey, chain);
    return chain;
  }

  /** 整本排到哪了,不发请求 */
  async progress(doc: ScriptDoc, config: AppConfig): Promise<DirectProgress> {
    const fingerprint = directorConfigFingerprint(config);
    const { blocks } = directorIndex(doc);
    const epoch = scriptSnapshotEpoch(doc);
    const missing: number[] = [];
    let running = this.chains.has(`${epoch}|${doc.id}:${doc.contentHash}:${fingerprint}`);
    let done = 0;
    let failed = 0;
    for (const block of blocks) {
      const key = await blockKey(doc, block, fingerprint);
      const gaps = missingLines(block, await loadDirection(this.store, key));
      missing.push(...gaps);
      const task = epoch + "|" + key;
      if (!gaps.length) done++;
      else if (this.running.has(task)) running = true;
      else if ((this.failedUntil.get(task) ?? 0) > Date.now()) failed++;
    }
    return { total: blocks.length, done, failed, running, missingLines: missing };
  }

  private async prefetch(doc: ScriptDoc, blocks: DirectorBlock[], at: number, fingerprint: string, config: AppConfig, generation: ScriptGenerationToken): Promise<void> {
    try {
      const key = await blockKey(doc, blocks[at], fingerprint);
      const task = generation.epoch + "|" + key;
      if (this.running.has(task) || (this.failedUntil.get(task) ?? 0) > Date.now()) return;
      if (!missingLines(blocks[at], await loadDirection(this.store, key)).length) return;
      await this.ensure(doc, blocks, at, key, fingerprint, config, generation);
    } catch (error) {
      console.warn(`[voice-director] ${doc.id} 预排失败:${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private ensure(doc: ScriptDoc, blocks: DirectorBlock[], at: number, key: string, fingerprint: string, config: AppConfig, generation: ScriptGenerationToken, playFrom?: number): Promise<StoredDirection | null> {
    this.check(generation);
    const task = generation.epoch + "|" + key;
    const running = this.running.get(task);
    if (running) return running;
    const job = (async () => {
      let acquired = false;
      let warmKey = "";
      let finishWarmup: (() => void) | undefined;
      try {
        const preCached = await loadDirection(this.store, key);
        if (!missingLines(blocks[at], preCached).length) return preCached;
        // 排队等待预热/并发名额时不长期持有整本正文字符串，只保留摘要后的缓存键。
        const cacheKey = await directorIndex(doc).cacheKey();
        warmKey = `${generation.epoch}|${cacheKey}|${fingerprint}`;
        const replay = supportsFirstChunkReplay(config);
        const warmed = () => replay ? !!this.warmAnchors.get(warmKey) : (this.warmedUntil.get(warmKey) ?? 0) > Date.now();
        while (!warmed()) {
          const pendingWarmup = this.warmups.get(warmKey);
          if (pendingWarmup) {
            await pendingWarmup;
            const warmedCached = await loadDirection(this.store, key);
            this.check(generation);
            if (!missingLines(blocks[at], warmedCached).length) return warmedCached;
            // 首块预热失败时重新竞争，只放行一个场次尝试预热，避免冷本惊群。
            continue;
          }
          let releaseGate!: () => void;
          const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
          finishWarmup = releaseGate;
          this.warmups.set(warmKey, gate);
          break;
        }
        await this.acquire();
        acquired = true;
        const cached = await loadDirection(this.store, key);
        if (!missingLines(blocks[at], cached).length) return cached;
        const carry = await this.carryFor(doc, blocks, at, fingerprint, generation);
        const started = Date.now();
        const { direction, usage, replayed } = await this.direct(doc, blocks[at], carry, config, generation, cached, {
          cacheKey,
          warmKey,
          task,
          playFrom,
        });
        if (!replay && finishWarmup) {
          this.warmedUntil.delete(warmKey);
          if (this.warmedUntil.size >= 200) this.warmedUntil.delete(this.warmedUntil.keys().next().value!);
          this.warmedUntil.set(warmKey, Date.now() + 20 * 60 * 60_000);
        }
        const missing = blocks[at].lines.length - Object.keys(direction.lines).length;
        const hitRate = formatCacheHitRate(config.provider, usage);
        const usageNote = usage.inputTokens > 0 || usage.outputTokens > 0 || usage.cacheReadTokens > 0
          ? ` replay=${replayed ? 1 : 0} in=${usage.inputTokens} cached=${usage.cacheReadTokens}(${hitRate}) write=${usage.cacheWriteTokens}`
          : "";
        console.log(`[voice-director] ${doc.id} #${blocks[at].from}–#${blocks[at].to} ${Object.keys(direction.lines).length} 句 ${direction.beats.length} 段 ${((Date.now() - started) / 1000).toFixed(0)}s${usageNote}${missing ? `,漏 ${missing} 句` : ""}`);
        await withCurrentScriptGeneration(this.store, generation, () => putJson(this.store, key, direction));
        return direction;
      } catch (error) {
        this.check(generation);
        if (error instanceof ScriptUnavailableError) throw error;
        for (const [id, until] of this.failedUntil) if (until <= Date.now()) this.failedUntil.delete(id);
        this.failedUntil.set(task, Date.now() + this.failMs);
        console.warn(`[voice-director] ${doc.id} #${blocks[at].from}–#${blocks[at].to} 失败:${error instanceof Error ? error.message : String(error)}`);
        return null;
      } finally {
        if (acquired) this.release();
        if (finishWarmup) {
          this.warmups.delete(warmKey);
          finishWarmup();
        }
        this.live.delete(task);
        this.running.delete(task);
      }
    })();
    this.running.set(task, job);
    return job;
  }

  /** 上一块已排好就把它最后一段的强度和底色带过来;没排好不等 */
  private async carryFor(doc: ScriptDoc, blocks: DirectorBlock[], at: number, fingerprint: string, generation: ScriptGenerationToken): Promise<Carry | null> {
    if (at === 0) return null;
    const key = await blockKey(doc, blocks[at - 1], fingerprint);
    const prev = this.live.get(generation.epoch + "|" + key) ?? await loadDirection(this.store, key);
    const last = prev?.beats.at(-1);
    if (!last) return null;
    const sceneOf = (block: DirectorBlock) => block.part?.sceneFrom ?? block.from;
    return { energy: last.energy, tones: last.tones, sameScene: sceneOf(blocks[at - 1]) === sceneOf(blocks[at]) };
  }

  private async direct(
    doc: ScriptDoc,
    block: DirectorBlock,
    carry: Carry | null,
    config: AppConfig,
    generation: ScriptGenerationToken,
    previous: StoredDirection | null,
    cache: { cacheKey: string; warmKey: string; task: string; playFrom?: number },
  ): Promise<{ direction: StoredDirection; usage: LlmUsage; replayed: boolean }> {
    this.check(generation);
    const client = this.clientFor(config);
    const context = buildScriptContext(doc);
    const { cacheKey, warmKey } = cache;
    const { byIndex } = directorIndex(doc);
    const draft: DirectionDraft = { arc: previous?.arc ?? "", beats: previous?.beats ?? [], lines: new Map() };
    this.live.set(cache.task, draft);
    const got = draft.lines;
    for (const i of block.lines) if (previous?.lines[i]) got.set(i, previous.lines[i]);
    const initial = got.size;
    const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let replayed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const missing = block.lines.filter((i) => !got.has(i));
      if (!missing.length) break;
      // 四十字以上的长台词说戏写整段走向,多给一点预算
      const long = missing.filter((i) => Array.from(byIndex.get(i)?.text ?? "").length >= 40).length;
      const retry = attempt || initial ? { missing, arc: draft.arc, beats: draft.beats } : undefined;
      const instruction = buildBlockInstruction(doc, block, carry, retry, cache.playFrom);
      const firstChunkInstruction = supportsFirstChunkReplay(config) ? this.warmAnchors.get(warmKey) : undefined;
      if (shouldReplayFirstChunk(config.model, { firstChunkInstruction, instruction })) replayed = true;
      this.check(generation);
      const controller = new AbortController();
      let active = this.requests.get(doc.id);
      if (!active) this.requests.set(doc.id, active = new Set());
      active.add(controller);
      let result;
      try {
        const feed = directionStream(draft, missing, block);
        result = await client.complete({
          signal: controller.signal,
          system: DIRECTOR_SYSTEM,
          jsonNote: DIRECTOR_JSON_NOTE,
          schema: DIRECTOR_SCHEMA as unknown as Record<string, unknown>,
          context,
          cacheKey,
          instruction,
          firstChunkInstruction,
          firstChunkReply: attempt > 0 ? REPAIR_FIRST_CHUNK_REPLY : DEFAULT_FIRST_CHUNK_REPLY,
          maxOutputTokens: reasoningOutputBudget(Math.max(2_500, missing.length * 280 + long * 200), config.openaiReasoningEffort ?? "high"),
        }, delta => {
          if (active.has(controller) && !controller.signal.aborted) feed(delta);
        });
      } catch (error) {
        this.check(generation);
        if (error instanceof ScriptUnavailableError || got.size === initial) throw error;
        break; // 断流或补句请求失败也保留本轮已得到的有效行
      } finally {
        active.delete(controller);
        if (!active.size && this.requests.get(doc.id) === active) this.requests.delete(doc.id);
      }
      this.check(generation);
      addUsage(usage, result.usage);
      const parsed = parseDirection(result.text, missing, block.lines);
      if (supportsFirstChunkReplay(config) && !firstChunkInstruction && (result.usage.inputTokens > 0 || (!result.truncated && parsed.lines.size > 0))) {
        this.warmAnchors.set(warmKey, instruction);
      }
      if (!draft.arc) draft.arc = parsed.arc;
      if (!draft.beats.length) draft.beats = parsed.beats;
      for (const [i, line] of parsed.lines) if (!got.has(i)) got.set(i, line);
    }
    if (got.size === initial) throw new Error("没有返回可用的说戏");
    return {
      direction: {
        v: DIRECTOR_VERSION,
        model: config.model,
        createdAt: new Date().toISOString(),
        arc: draft.arc,
        beats: draft.beats,
        lines: Object.fromEntries([...got].map(([i, line]) => [String(i), line])),
      },
      usage,
      replayed,
    };
  }

  private async acquire(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}
