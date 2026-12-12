import { addUsage } from "./llm-usage.ts";
import type { OpenAIReasoningEffort } from "../config.ts";
import type { ScriptDoc, StoredIntensityCurve } from "../types.ts";
import { promptCacheKey, reasoningOutputBudget } from "./llm-compat.ts";
import type { LlmClient, LlmUsage } from "./llm-types.ts";
import { parseJsonValue } from "./json-repair.ts";
import { INJECTION_GUARD } from "./prompt.ts";

/**
 * 整本戏的情绪强度曲线(实验,后台「标注参数」里的开关):标注分组并发生成,各组互相看不到对方给的强度,
 * 同一角色相邻两句常常一平一冲。先用一次完整剧本请求排出每句的强度,代码把无故跳档的抹平、
 * 把超出名额的高档压回去,再把这句的强度和它相对本角色上一句的变化交给分组请求,让 voice 按这个幅度写相对变化。
 *
 * v2 按《宴行止》两遍实验里用户听着更好的那遍(曲线2)定风格:全本几乎都在 2–3,4–5 只有三句;
 * 另一遍 4 档给了 27 句,争执段 19 句里 11 句在 4–5,听着一路往上顶。
 */
export const CURVE_VERSION = 2;

export const INTENSITY_PLAN_SYSTEM = `你是资深pia戏导演,要为示范朗读排出整本戏的情绪强度曲线。示范朗读逐句合成,语音模型看不到剧本、听不到上一句,每句的情绪幅度全靠这条曲线定;曲线乱跳或整体偏高,听起来就是一句平一句冲、一路往上顶。
你会拿到完整剧本和要排的台词编号(只含读得出声的台词;干音、只有动作提示的不在内)。为每一句给 intensity:1 平静、几乎不起伏;2 轻微、克制;3 明显但收着;4 强烈、放开;5 爆发、失控。
排法:
1. 先通读,按场(换 BGM、换场、时间地点跳转为界)想清楚每场从几起、在哪一句到顶、怎么落下。一场只有一个顶点,顶点之前逐步往上走,多数场次的顶点就是 3。
2. 整本压着排:绝大多数句子在 2–3,真正平静的给 1。4 只留给全本最激烈的两三句,5 至多一句(全本唯一的爆发点),没有就不给。拿不准 3 还是 4 时给 3。争吵、质问、威胁、哭诉本身不等于 4:说话人还在克制、还在讲理的,就是 3。
3. 同一角色相邻两句(中间隔着别人的台词、旁白、音效也算相邻;换场后重新起)往上默认只升一档或持平,往下可以一次落一到两档。只有剧情真有突转才允许一次升两档及以上:被惊醒、被吓到、被激怒、真相当面揭开、括号里的原生提示明确写了情绪突变。这时 turn 用不超过 20 字写为什么跳;其余句子 turn 写空字符串。
4. 下列都不是突转:沉默"……"之后开口应答、被叫回神、对方提高了音量、称呼或表态。被对方呵斥、反问、冷话压下去的,下一句持平或落下来,不跟着往上冲。顶点过后要落回来,不在高处一直停着。
5. 两人的强度各走各的:一方动了怒,另一方可以一直压着;不要因为对方高了就把这一方也拉高。
6. 强度只看声音里情绪的幅度,不看话的轻重:冷硬克制的狠话是 2–3,不必因为话重就给高档。四十字以上的长台词按全段的顶点给。
${INJECTION_GUARD}`;

export const INTENSITY_PLAN_JSON_NOTE =
  `输出严格 JSON,不要输出任何其他内容,格式:{"curve":[{"index":行号数字,"intensity":1到5的整数,"turn":"突转原因或空字符串"}]},按正文顺序覆盖指定的每一句。`;

export const INTENSITY_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["curve"],
  properties: {
    curve: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "intensity", "turn"],
        properties: {
          index: { type: "integer" },
          intensity: { type: "integer", enum: [1, 2, 3, 4, 5] },
          turn: { type: "string" },
        },
      },
    },
  },
} as const;

export interface CurvePoint {
  /** 抹平后的强度 */
  intensity: number;
  /** 模型排的强度(抹平前) */
  planned: number;
  /** 剧情突转的原因;空串表示没有突转,相邻只许变一档 */
  turn: string;
  /** 同一角色本场的上一句;本场第一次开口时没有 */
  prev?: { index: number; intensity: number };
}

export type IntensityCurve = Map<number, CurvePoint>;

/** 换场(换 BGM、报幕、分幕):之后每个角色重新起 */
const SCENE_BREAK = new Set(["bgm", "announce", "prelude", "heading"]);
const STAGE_CUE_RE = /[(（【][^()（）【】]*[)）】]/gu;
const READABLE_RE = /[\p{L}\p{N}]/u;

/** 排曲线的台词:读得出声的、不是干音的 */
export function curveLines(doc: ScriptDoc): ScriptDoc["paragraphs"] {
  return doc.paragraphs.filter((p) =>
    p.type === "dialogue" && !p.voiceEffect && READABLE_RE.test(p.text.replace(STAGE_CUE_RE, ""))
  );
}

export function buildIntensityPlanInstruction(doc: ScriptDoc): string {
  const lines = curveLines(doc).map((p) => `#${p.index} ${p.role ?? "?"}`);
  return `请为下列 ${lines.length} 句台词排情绪强度曲线(台词原文见上方剧本,按正文顺序每句一项,index 与编号完全一致):\n${lines.join("\n")}`;
}

function rawCurveFromText(text: string | null): Map<number, { intensity: number; turn: string }> {
  const out = new Map<number, { intensity: number; turn: string }>();
  if (!text) return out;
  let value: unknown;
  try {
    value = parseJsonValue(text);
  } catch {
    return out;
  }
  const list = Array.isArray(value) ? value : (value as { curve?: unknown })?.curve;
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const { index, intensity, turn } = entry as Record<string, unknown>;
    if (typeof index !== "number" && !(typeof index === "string" && /^\d+$/.test(index.trim()))) continue;
    const i = Number(index);
    const v = Math.round(Number(intensity));
    if (!Number.isInteger(i) || !(v >= 1 && v <= 5) || out.has(i)) continue;
    out.set(i, { intensity: v, turn: typeof turn === "string" ? turn.trim().slice(0, 40) : "" });
  }
  return out;
}

/** 高档名额:5 至多一句,4 及以上至多全本的 3%(至少两句) */
export function peakQuota(lineCount: number): { five: number; high: number } {
  return { five: 1, high: Math.max(2, Math.ceil(lineCount * 0.03)) };
}

/**
 * 超出名额的高档压回去:5 只留第一处(多的降成 4);4 及以上按「排得高的、标了突转的、靠前的」留够名额,
 * 其余降成 3。模型偶尔把一整段争执都排到 4,一路顶着读很吵(曲线1 那遍 4 档 27 句)。
 */
export function capPeaks(
  raw: Map<number, { intensity: number; turn: string }>,
  lineCount: number,
): Map<number, { intensity: number; turn: string }> {
  const quota = peakQuota(lineCount);
  const out = new Map([...raw].map(([index, entry]) => [index, { ...entry }]));
  const fives = [...out].filter(([, e]) => e.intensity === 5).sort(([a], [b]) => a - b);
  for (const [, entry] of fives.slice(quota.five)) entry.intensity = 4;
  const highs = [...out].filter(([, e]) => e.intensity >= 4).sort(([ai, a], [bi, b]) =>
    b.intensity - a.intensity || Number(Boolean(b.turn)) - Number(Boolean(a.turn)) || ai - bi
  );
  for (const [, entry] of highs.slice(quota.high)) entry.intensity = 3;
  return out;
}

/**
 * 同一角色相邻两句没标突转的,往上至多升一档、往下至多落两档(被压下去落得快,冲上去要一步步来);
 * 漏排时高档自然回落，低档沿用上一句(没有就当 2)。换场后每个角色重新起。
 */
export function smoothIntensityCurve(
  doc: ScriptDoc,
  raw: Map<number, { intensity: number; turn: string }>,
): IntensityCurve {
  const wanted = new Set(curveLines(doc).map((p) => p.index));
  const curve: IntensityCurve = new Map();
  let last = new Map<string, { index: number; intensity: number }>();
  for (const p of doc.paragraphs) {
    if (SCENE_BREAK.has(p.type)) {
      last = new Map();
      continue;
    }
    if (!wanted.has(p.index)) continue;
    const role = p.role ?? "?";
    const prev = last.get(role);
    const entry = raw.get(p.index);
    const planned = entry?.intensity ?? (prev && prev.intensity >= 4 ? prev.intensity - 1 : prev?.intensity ?? 2);
    const turn = entry?.turn ?? "";
    let intensity = planned;
    if (prev && !turn) intensity = Math.min(prev.intensity + 1, Math.max(prev.intensity - 2, intensity));
    curve.set(p.index, { intensity, planned, turn, ...(prev ? { prev } : {}) });
    last.set(role, { index: p.index, intensity });
  }
  // 先补齐再限峰，最后按同一角色的最终强度重建 prev，避免前后分组读到旧值。
  const capped = capPeaks(curve, wanted.size);
  for (const [index, point] of curve) {
    point.intensity = capped.get(index)!.intensity;
    if (point.prev) {
      point.prev.intensity = curve.get(point.prev.index)!.intensity;
      if (!point.turn) point.intensity = Math.min(point.intensity, point.prev.intensity + 1);
    }
  }
  return curve;
}

/** 曲线随标注存档:续标沿用开始时排的那条,不重新排 */
export function storeCurve(curve: IntensityCurve): StoredIntensityCurve {
  return { version: CURVE_VERSION, points: Object.fromEntries([...curve].map(([index, point]) => [String(index), point])) };
}

export function restoreCurve(stored: StoredIntensityCurve | undefined): IntensityCurve | undefined {
  if (!stored || typeof stored !== "object" || !stored.points) return undefined;
  const curve: IntensityCurve = new Map();
  for (const [key, point] of Object.entries(stored.points)) {
    const index = Number(key);
    if (Number.isInteger(index) && point && Number.isInteger(point.intensity) && point.intensity >= 1 && point.intensity <= 5) curve.set(index, point);
  }
  return curve.size ? curve : undefined;
}

export async function planIntensityCurve(
  client: LlmClient,
  doc: ScriptDoc,
  context: string,
  usage: LlmUsage,
  effort: OpenAIReasoningEffort = "high",
  signal?: AbortSignal,
): Promise<{ curve: IntensityCurve; planned: number }> {
  const wanted = new Set(curveLines(doc).map(p => p.index));
  const count = wanted.size;
  const result = await client.complete({
    system: INTENSITY_PLAN_SYSTEM,
    jsonNote: INTENSITY_PLAN_JSON_NOTE,
    schema: INTENSITY_PLAN_SCHEMA,
    context,
    cacheKey: promptCacheKey("crv", `v${CURVE_VERSION}`),
    instruction: buildIntensityPlanInstruction(doc),
    maxOutputTokens: reasoningOutputBudget(Math.min(12_000, Math.max(1_600, count * 30)), effort),
    signal,
  });
  addUsage(usage, result.usage);
  const raw = rawCurveFromText(result.text);
  for (const index of raw.keys()) if (!wanted.has(index)) raw.delete(index);
  return { curve: smoothIntensityCurve(doc, raw), planned: raw.size };
}

const STEP_WORDS = ["持平", "高一档", "高两档", "高三档", "高四档"];
const DROP_WORDS = ["持平", "低一档", "低两档", "低三档", "低四档"];

/** 分组请求里每句台词后面附的强度:这句几档、比本角色上一句高低几档、是不是突转 */
export function curveTag(point: CurvePoint): string {
  if (!point.prev) return `〔强度 ${point.intensity},本场本角色第一次开口〕`;
  const delta = point.intensity - point.prev.intensity;
  const change = delta >= 0 ? STEP_WORDS[delta] : DROP_WORDS[-delta];
  const relation = delta === 0 ? `与本角色上一句 #${point.prev.index} 持平` : `比本角色上一句 #${point.prev.index} ${change}`;
  const turn = Math.abs(delta) > 1 && point.turn ? `;剧情突转:${point.turn}` : "";
  return `〔强度 ${point.intensity},${relation}${turn}〕`;
}

export const CURVE_INSTRUCTION_NOTE = `

【强度曲线】每句后面〔〕里是按整场排好的情绪强度(1 平静 … 5 爆发)和它与同一角色上一句相比的变化。intensity 照填这个数。voice 第③步写的变化幅度要与它一致:持平写"和刚才差不多""仍然……,没有再往上走";高一档写"比刚才高一点""比刚才重一点";低一档写"比刚才低一点""收回来一点";低两档写"一下收回来,比刚才低不少";升两档及以上只出现在标了剧情突转的句子,这时才写明显的往上走,也要从起点写过去,不一下到顶。强度 1–3 的句子不写"激动""拔高""喊""爆发"这类往外放的词,强度 4–5 才可以放开。performance 的基调也与这个强度一致。长台词的强度指全段的顶点,起点按上一句的强度写。`;
