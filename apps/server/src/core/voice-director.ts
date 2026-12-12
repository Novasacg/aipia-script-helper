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

/**
 * 朗读导演(后台「示范朗读」里的开关,默认开):示范朗读不再用标注里的 voice,改由一次按场的请求专门给语音模型说戏。
 * 标注的 voice 逐组生成,各组看不到前后,同一角色相邻句情绪一平一冲;导演先通读整场,把一场分 2–4 段,
 * 每段两个人共用一档强度(low/mid/high),各给一句底色,再逐句写意图和情绪边界。
 *
 * 2026-10-28《棋握榆梅》#213–#279 三版试听定下的写法(v1 只写声音 → 情绪读错;v2 逐句推高压低 → 用力过猛、泄气句又慢又拖):
 * - 强度按段给,段里不逐句推;段落强度由代码换成语速、响度和句间停顿(ENERGY),不写进说戏;
 * - 说戏只写意图 + 情绪边界 + 至多一个处理,不写泄气状态词(懵/愣/发空/塌…,会被念得又慢又拖),加劲词只许高段用;
 * - 哭只在原文提示处,低中段只写嗓子发紧;高段的哭用 guidance 3,底色里的哭留给这一句;
 * - 说戏点名「从“某某”起」的转折处断成句号(语音模型一转情绪就冲过逗号)。
 * 改提示词或映射升 DIRECTOR_VERSION(进缓存键)。
 */
export const DIRECTOR_VERSION = 1;

export const DIRECTOR_SYSTEM = `你是pia戏示范朗读的导演,要给语音模型逐句说戏。语音模型一句一句单独合成:看不到剧本,听不到上一句,只拿到这句台词和你的说戏。它分辨情绪靠的是"这句想干什么、带着什么情绪、情绪到什么为止";场景、站位、动作、剧情经过它演不出来。它还有两个毛病:说戏里写了什么状态就演到最满;写到泄气、发愣、说不出话的状态,就把这句念得又慢又拖。

你会拿到完整剧本和这一场要排的台词。先通读整场,再按下面的顺序写。

一、arc(不超过 150 字):这场两人之间在发生什么;分几段、在哪几句转;全场唯一的顶点在哪一句。

二、beats(分段):一场分 2–4 段(不到 8 句的短场可以只有 1 段),新的一段只从真正的转折开始(一方的态度变了:从客气变成摊牌、从质问变成崩溃)。情绪强度按段给,段里每一句都在这一档,不逐句推高、压低。每段写:
  from:这段第一句台词的行号;
  energy:这段两个人共用的强度 low / mid / high。low 情绪收在里面:客气、应付、公事公办、压着的难过,听上去平常;mid 情绪露出来一点,但不争不吵:摊开心里话、试探、恳求、冷冷回绝;high 当面冲突:质问、揭穿、喝止、崩溃。两个人在同一档,对话是两人一起把气氛推上去或压下来。没有当面冲突的场,整场留在 low 和 mid,不给 high;相邻两段至多差一档,只有真正翻脸的一下(推翻棋盘、当面揭穿)才能从 low 直接到 high。
  tones:这段里每个开口角色的底色,一个短语(不超过 14 字),写情绪和它的边界,强度要和这一段相符:low 写"客气,心里难过但不露""公事公办,平平的";mid 写"摊开心里话,难过但撑着""冷,但不凶";high 写"恨,当面逼问""冷硬地顶回去"。底色会自动放在这段里该角色每一句说戏的前面,所以要能管住整段,不写只属于某一句的东西。底色里不写哭、泪、哽咽。

三、lines(逐句):
voice:这一句自己的说戏,接在底色后面,不重复底色。只写:
  1. 意图——这句想对对方干什么:应付、搪塞、试探、岔开话题、交代公事、安抚、求他、追问、逼问、刺他、挑衅、喝止、赶他走、认下、反问自己……平常的应答也有意图,"很好。"写"敷衍地应一句,不想多谈"。
  2. 情绪和它的边界,强度不超过本段:"难过,但不哭""冷,但不凶""恨,但不喊"。
  3. 至多一个听得见的处理:一个重音(重音落在“骗”上),或开口先一声冷笑/苦笑/叹气。
  情绪往下掉的句子(说不下去、自问、发愣),只写意图——"追问一句""像在问自己""把这两个字重复一遍"——音量由代码压低一点,节奏照常往下接。不写这些状态词:懵、愣、发空、空了、声音落着、落下来、塌、泄气、咽、压实、每个字、字字、气接不上、没了力气、有气无力、发虚、发软。
  加劲的说法只许 high 段用:一句比一句重、一句比一句高、一句比一句狠、最重、往外放、砸、顶回去、堵死、不留余地、狠。low 和 mid 段一个都不写。
  两三个字的短台词(很好。未曾。说吧。我知道了。)voice 不超过 12 字,只写意图,例如"应一句,不多说。""简短地回绝。",不写状态、不写重音。
  同一角色相邻几句不要用一模一样的说法。
  不写:场景、站位、动作、表情、剧情经过和来由("想起……""因为……""听到……之后""掀了棋盘后");不转述台词;不写"比刚才""比上一句"。
  不写快慢和停顿:快、慢、急、缓、赶、促、一字一顿、一字一字、慢慢、缓缓、一口气、拖长、脱口、停顿、顿住都不出现——快慢由段落强度管,停连由 phrasing 管。底色里也一样。
  不写到顶的词:压不住、爆发、失控、歇斯底里、嘶吼、猛然、厉声、怒极。不写"边界是……""意图:"这类说明字眼。
  字数:四十字以内的台词不超过 30 字。四十字以上的长台词整段一次合成,写整段走向,不超过 150 字:先写开口的意图和情绪,再用台词原词当路标标出至多两处转折,转折一律写成"从“某某”起……",某某是台词里紧跟在标点后面的那几个字(句子从那里起头),代码会在那里断开。high 段的长台词点名全段唯一的顶点——往外放的写"一句比一句高、一句比一句重,到“……”最高";往里收的写"一句比一句冷、一句比一句硬,到“……”最重,音量压着"。low 和 mid 段的长台词不写顶点,只写转折,情绪始终收在里面。

cry:none / tears / sob。只有原文括号里写了哭、泣、哽咽、落泪、带泪,或台词明摆着哭出来(大哭、哭喊)的句子才给 tears 或 sob,其余一律 none,也不在 voice 里写任何哭泪字眼。low 和 mid 段至多给 tears,voice 只写"嗓子发紧",不写眼泪、哭音。high 段给了 tears 的,在开始哭的位置用原词当路标写"忍着眼泪,嗓子发紧,话里带着哭音"。sob 是哭出声,不写"忍着眼泪":原文的哭在句首(括号提示在开头)的,从开口就哭,写"一开口就哭着喊……,话里带着哭音",不用"从“…”起";哭在句中的,才在那里用原词当路标。再写"说着说着抽噎起来,一直哭着往上推"。哭着往外放的长台词,顶点前一定写"一句比一句高、一句比一句重,到“……”最高"——只写"高"不写"重",后半段会越哭越轻。

distance(按站位定,不按身份定):inner 心里话、自言自语;whisper 耳语;close 贴近、压低;normal 正常对话;far 隔远喊、冲着走远的人。

phrasing(停连):把这句台词要念出来的字原样抄一遍(括号里的提示不抄),一个字都不改、不增、不删,只标哪里停、哪里断、哪里连。语音模型逢标点就停,没有标点就一口气念下去:
  "/" 停:换口气、稍顿。只加在原文没有标点、但意思上该顿开的地方(长句里意群的分界、要强调的词之前);
  "//" 断:明显断开——话被噎住、欲言又止、重话出口前的沉默。一句至多一处,多数句子没有;
  连:原文的逗号、顿号、分号、冒号处若该一口气连下去(话赶话、短促的口头语和称呼),把那个标点删掉;
  句号、问号、叹号、省略号、破折号照抄,不删也不改。
  短句多半原样照抄;二十字以上的长句通常有一两处该处理:十来个字连着没有标点的一长串,在意群分界处补一个"/"。一句里补"/"一般不超过两处,删逗号至多一两处。

entry(接话):这句和前一句有声台词怎么接:cut 抢话、打断、紧咬着上一句;follow 正常接话;beat 过了一拍再开口——中间写了动作或时间流逝、换场、听完一句重话愣住。多数是 follow。

格式示例(只示范写法,不可套用剧情):
low 段底色"公事公办,平平的" + "很好。" → voice:"敷衍地应一句。"
mid 段底色"摊开心里话,难过但撑着" + "(拉住他的袖子)你别走，回来。" → voice:"求他留下,难过但不哭,重音落在“回来”上。"
high 段底色"恨,当面逼问" + "(冷笑)你以为我还会信你？" → voice:"开口先一声冷笑,刺他,冷,但不凶。" entry:cut
high 段底色"恨,当面逼问" + "你什么意思？" → voice:"追问一句,不让他躲。"(反例:"懵住,气接不上,声音落下来"——会被念得又慢又拖)
${INJECTION_GUARD}`;

export const DIRECTOR_JSON_NOTE =
  `输出严格 JSON,不要输出任何其他内容,格式:{"arc":"本场走向","beats":[{"from":行号,"energy":"low|mid|high","tones":[{"role":"角色名","tone":"底色"}]}],"lines":[{"index":行号数字,"voice":"...","distance":"inner|whisper|close|normal|far","cry":"none|tears|sob","phrasing":"照抄本句台词并标停连","entry":"cut|follow|beat"}]},beats 按顺序、第一段从本场第一句开始,每段给出该段里所有开口角色的底色;lines 按正文顺序覆盖指定的每一句。`;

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
const STAGE_CUE_RE = /[(（【][^()（）【】]*[)）】]/gu;
const READABLE_RE = /[\p{L}\p{N}]/u;
/** 一块至多几句:22 句的一场约一分钟;再长的场均分成几块,首句等得太久 */
export const DIRECTOR_MAX_BLOCK_LINES = 24;

function isDirected(p: ScriptDoc["paragraphs"][number]): boolean {
  return p.type === "dialogue" && !p.voiceEffect && READABLE_RE.test(p.text.replace(STAGE_CUE_RE, ""));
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
  return { blocks, blockByIndex, byIndex: new Map(doc.paragraphs.map(p => [p.index, p])) };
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
): string {
  const { byIndex } = directorIndex(doc);
  const wanted = retry?.missing ?? block.lines;
  const lines = wanted.map((i) => `#${i} ${byIndex.get(i)?.role ?? "?"}:${byIndex.get(i)?.text.trim() ?? ""}`);
  const where = block.part
    ? `这一场是剧本 #${block.part.sceneFrom}–#${block.part.sceneTo},太长,分 ${block.part.of} 次排,这次排第 ${block.part.n} 部分 #${block.from}–#${block.to}(arc 和 beats 只写这一部分)`
    : `这一场是剧本 #${block.from}–#${block.to}`;
  const tones = carry ? Object.entries(carry.tones).map(([role, tone]) => `${role}:${carry.energy},${tone}`) : [];
  const carryText = !tones.length ? "" : carry!.sameScene
    ? `\n\n同一场上一部分结尾那段的强度和底色(紧接着往下,不要重新起):\n${tones.join("\n")}`
    : `\n\n上一场结尾那段的强度和底色(只供衔接参考;换场、隔了时间可以重新起):\n${tones.join("\n")}`;
  const retryText = retry
    ? `\n\n上次这些句子没有返回合格的说戏,本次只写这几句;arc 和 beats 照上次的写:${retry.arc}\n${JSON.stringify(retry.beats)}`
    : "";
  return `${where}(上方剧本里能看到这一场的旁白、音效和原生提示)。请先写 arc 和 beats,再为下列 ${lines.length} 句台词逐句写说戏(index 与编号完全一致,按顺序每句一项;phrasing 照下面的整句抄到句尾):\n${lines.join("\n")}${carryText}${retryText}`;
}

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback;

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const safeIndex = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

export function parseDirection(text: string | null, wanted: number[]): { arc: string; beats: Beat[]; lines: Map<number, DirectedLine> } {
  const lines = new Map<number, DirectedLine>();
  if (!text) return { arc: "", beats: [], lines };
  let value: unknown;
  try {
    value = parseJsonValue(text);
  } catch {
    return { arc: "", beats: [], lines };
  }
  if (!record(value)) return { arc: "", beats: [], lines };
  const want = new Set(wanted);
  for (const entry of Array.isArray(value?.lines) ? value.lines : []) {
    if (!record(entry) || !safeIndex(entry.index)) continue;
    const index = entry.index;
    if (!want.has(index) || lines.has(index) || typeof entry.voice !== "string" || !entry.voice.trim()) continue;
    lines.set(index, {
      voice: entry.voice.trim(),
      distance: pick(entry.distance, ["inner", "whisper", "close", "normal", "far"], "normal"),
      cry: pick(entry.cry, ["none", "tears", "sob"], "none"),
      phrasing: typeof entry.phrasing === "string" ? entry.phrasing.trim() : "",
      entry: pick(entry.entry, ["cut", "follow", "beat"], "follow"),
    });
  }
  const beats: Beat[] = [];
  for (const beat of Array.isArray(value.beats) ? value.beats : []) {
    if (!record(beat) || !safeIndex(beat.from)) continue;
    const tones: Record<string, string> = Object.create(null);
    for (const item of Array.isArray(beat.tones) ? beat.tones : []) {
      if (record(item) && typeof item.role === "string" && typeof item.tone === "string") tones[item.role.trim()] = item.tone.trim();
    }
    beats.push({ from: beat.from, energy: pick(beat.energy, ["low", "mid", "high"], "mid"), tones });
  }
  beats.sort((a, b) => a.from - b.from);
  return { arc: typeof value?.arc === "string" ? value.arc.trim() : "", beats, lines };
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
const CRY_CUE_RE = /哭|泣|哽咽|呜咽|抽噎|泪/u;
const TONE_CRY_RE = /哭|泪|哽咽/u;
const TONE_NOT_CRY_RE = /不哭|不落泪|不流泪|没哭/u;
const MAX_SPEED = Math.max(...TTS_SPEEDS);

export function beatOf(beats: Beat[], index: number): Beat {
  let hit: Beat = beats[0] ?? { from: index, energy: "mid", tones: {} };
  for (const b of beats) if (b.from <= index) hit = b;
  return hit;
}

export function joinInstructions(tone: string | undefined, voice: string): string {
  const head = (tone ?? "").trim().replace(/[，,。；;、\s]+$/u, "");
  return head ? `${head}。${voice}` : voice;
}

/** 底色管整段,写了哭会让段里每句都哭(导演仍会写「恨到底，哭喊着撂狠话」);去掉正面写哭的小句,「不哭」这类边界留着 */
export function cleanTone(tone: string | undefined): string {
  return (tone ?? "").split(/[，,]/u).filter((c) => !TONE_CRY_RE.test(c) || TONE_NOT_CRY_RE.test(c)).join("，");
}

/**
 * 说戏点名「从“某某”起」的转折处断成句号:v2 #230「你的算计，不过输了也好」逗号只停 0.09s,
 * 语音模型一转情绪就冲过了逗号。只改紧挨在路标前面的逗号顿号分号冒号,路标在句首或前面没有标点的不动(免得断在词中间)。
 */
export function breakAtTurns(text: string, voice: string): string {
  let out = text;
  for (const m of voice.matchAll(/从“([^”]{1,12})”起/gu)) {
    const at = out.indexOf(m[1]);
    if (at <= 0 || !/[，,、；;：:]/u.test(out[at - 1])) continue;
    out = `${out.slice(0, at - 1)}。${out.slice(at)}`;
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
  const crying = beat.energy === "high" && (line.cry !== "none" || CRY_CUE_RE.test(splitStageCues(text).cues.join("")));
  const toneRaw = role && beat.tones && Object.hasOwn(beat.tones, role) && typeof beat.tones[role] === "string"
    ? beat.tones[role] : undefined;
  // 哭的那句自己留着底色里的哭(v3 #279 底色被删成「恨到底」,后半段越哭越轻)
  const tone = crying ? (toneRaw ?? "") : cleanTone(toneRaw);
  const built = buildTtsRequest(text, { performance: "", distance: line.distance, voice: joinInstructions(tone, line.voice), phrasing: line.phrasing });
  if (!built) return null;
  const shout = /[！!]/u.test(text);
  return {
    request: {
      // 哭着往上推的长句不在转折处断句号:v3 #279「苟延残喘。可我不敢死」断开后顶点没起来
      text: crying ? built.text : breakAtTurns(built.text, line.voice),
      instructions: built.instructions,
      levelDb: (built.levelDb ?? 0) + energy.db + (shout ? SHOUT_DB : 0),
      // guidance 只看导演给的哭:低中段原文写了哽咽也只嗓子发紧,guidance 2(v2 #247 给 3 情绪太高)
      ...(crying ? { crying: true } : {}),
      ...(built.keepBreath || crying ? { keepBreath: true } : {}),
    },
    pace: crying ? CRY_SPEED : energy.speed,
    gap: energy.gap,
    entry: line.entry,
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
  const digest = await sha256Hex(JSON.stringify([DIRECTOR_VERSION, fingerprint, doc.contentHash, block.from, block.to, block.lines]));
  return `vdir:${doc.id}:${digest}`;
}

async function loadDirection(store: KVStore, key: string): Promise<StoredDirection | null> {
  const doc = await getJson<StoredDirection>(store, key);
  if (!doc || doc.v !== DIRECTOR_VERSION || !record(doc.lines) || !Array.isArray(doc.beats)) return null;
  for (const [index, line] of Object.entries(doc.lines)) {
    if (!line || typeof line.voice !== "string" || !line.voice.trim()) delete doc.lines[index];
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

export interface VoiceDirectorOptions {
  /** 同时跑几场导演请求 */
  concurrency?: number;
  /** 朗读请求最多等导演多久,过了这句先按标注读,导演照常跑完落缓存 */
  waitMs?: number;
  /** 导演失败后多久内这块直接按标注读,不再每句都等一遍 */
  failMs?: number;
  clientFor?: (config: AppConfig) => LlmClient;
}

/**
 * 导演任务注册表:每块一份缓存(`vdir:{id}:{sha256}`,全站共享),同一块只跑一次,后来的朗读请求等同一个任务。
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
  async forLine(doc: ScriptDoc, index: number, config: AppConfig, options: { waitMs?: number; cachedOnly?: boolean; generation?: ScriptGenerationToken; prefetch?: boolean } = {}): Promise<LineDirection | null> {
    const generation = options.generation ?? this.snapshot(doc);
    this.check(generation);
    const { blocks, blockByIndex } = directorIndex(doc);
    const at = blockByIndex.get(index);
    if (at === undefined) return null;
    const fingerprint = directorConfigFingerprint(config);
    const key = await blockKey(doc, blocks[at], fingerprint);
    let direction = await loadDirection(this.store, key);
    if (!direction?.lines[index] && !options.cachedOnly) {
      if ((this.failedUntil.get(generation.epoch + "|" + key) ?? 0) > Date.now()) return null;
      const waitMs = options.waitMs ?? this.waitMs;
      const job = this.ensure(doc, blocks, at, key, fingerprint, config, generation);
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

  /** 已排好的各句说戏(按段号),不发导演请求:制作台一次算整本每句的状态用 */
  async cachedDirections(doc: ScriptDoc, config: AppConfig): Promise<Map<number, LineDirection>> {
    const fingerprint = directorConfigFingerprint(config);
    const out = new Map<number, LineDirection>();
    for (const block of directorIndex(doc).blocks) {
      const direction = await loadDirection(this.store, await blockKey(doc, block, fingerprint));
      if (!direction) continue;
      for (const index of block.lines) {
        const line = direction.lines[String(index)];
        if (line) out.set(index, { line, beat: beatOf(direction.beats, index) });
      }
    }
    return out;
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

  private ensure(doc: ScriptDoc, blocks: DirectorBlock[], at: number, key: string, fingerprint: string, config: AppConfig, generation: ScriptGenerationToken): Promise<StoredDirection | null> {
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
        const cacheKey = promptCacheKey("dir", await sha256Hex(buildScriptContext(doc)));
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
        const carry = await this.carryFor(doc, blocks, at, fingerprint);
        const started = Date.now();
        const { direction, usage, replayed } = await this.direct(doc, blocks[at], carry, config, generation, cached, {
          cacheKey,
          warmKey,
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
        this.running.delete(task);
      }
    })();
    this.running.set(task, job);
    return job;
  }

  /** 上一块已排好就把它最后一段的强度和底色带过来;没排好不等 */
  private async carryFor(doc: ScriptDoc, blocks: DirectorBlock[], at: number, fingerprint: string): Promise<Carry | null> {
    if (at === 0) return null;
    const prev = await loadDirection(this.store, await blockKey(doc, blocks[at - 1], fingerprint));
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
    cache: { cacheKey: string; warmKey: string },
  ): Promise<{ direction: StoredDirection; usage: LlmUsage; replayed: boolean }> {
    this.check(generation);
    const client = this.clientFor(config);
    const context = buildScriptContext(doc);
    const { cacheKey, warmKey } = cache;
    const { byIndex } = directorIndex(doc);
    let arc = previous?.arc ?? "";
    let beats: Beat[] = previous?.beats ?? [];
    const got = new Map<number, DirectedLine>();
    for (const i of block.lines) if (previous?.lines[i]) got.set(i, previous.lines[i]);
    const initial = got.size;
    const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let replayed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const missing = block.lines.filter((i) => !got.has(i));
      if (!missing.length) break;
      // 四十字以上的长台词说戏写整段走向,多给一点预算
      const long = missing.filter((i) => Array.from(byIndex.get(i)?.text ?? "").length >= 40).length;
      const instruction = buildBlockInstruction(doc, block, carry, attempt || initial ? { missing, arc, beats } : undefined);
      const firstChunkInstruction = supportsFirstChunkReplay(config) ? this.warmAnchors.get(warmKey) : undefined;
      if (shouldReplayFirstChunk(config.model, { firstChunkInstruction, instruction })) replayed = true;
      this.check(generation);
      const controller = new AbortController();
      let active = this.requests.get(doc.id);
      if (!active) this.requests.set(doc.id, active = new Set());
      active.add(controller);
      let result;
      try {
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
        });
      } catch (error) {
        this.check(generation);
        if (error instanceof ScriptUnavailableError || got.size === initial) throw error;
        break; // 补句请求失败也保留本轮已得到的有效行
      } finally {
        active.delete(controller);
        if (!active.size && this.requests.get(doc.id) === active) this.requests.delete(doc.id);
      }
      this.check(generation);
      addUsage(usage, result.usage);
      const parsed = parseDirection(result.text, missing);
      if (supportsFirstChunkReplay(config) && !firstChunkInstruction && (result.usage.inputTokens > 0 || (!result.truncated && parsed.lines.size > 0))) {
        this.warmAnchors.set(warmKey, instruction);
      }
      if (!arc) arc = parsed.arc;
      if (!beats.length) beats = parsed.beats;
      for (const [i, line] of parsed.lines) got.set(i, line);
    }
    if (got.size === initial) throw new Error("没有返回可用的说戏");
    return {
      direction: {
        v: DIRECTOR_VERSION,
        model: config.model,
        createdAt: new Date().toISOString(),
        arc,
        beats,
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
