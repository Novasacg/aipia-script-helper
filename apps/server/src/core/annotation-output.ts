import { ANNOTATION_DISTANCES, ANNOTATION_ENTRIES, type AnnotationDistance, type AnnotationEntry, type AnnotationItem } from "../types.ts";
import { PERFORMANCE_MAX_CHARS, PHRASING_MAX_CHARS, SCENE_MAX_CHARS, SUBTEXT_MAX_CHARS, VOICE_MAX_CHARS } from "./prompt.ts";

type TextField = "performance" | "scene" | "subtext";

const FIELD_LABELS: Record<TextField | "voice", string> = {
  performance: "演|表演指导|performance",
  scene: "景|场景沉浸|scene",
  subtext: "心|潜台词心理|潜台词|subtext",
  voice: "声|语音表演提示|语音提示|voice",
};
const PLACEHOLDER_RE = /^(?:无|暂无|无变化|无明显变化|画面无变化|同上|略|无潜台词|表里一致|无标注|待补充|null|undefined|none|n\/?a)$/iu;
const QUOTE_PAIRS: Record<string, string> = {
  '"': '"', "'": "'", "“": "”", "‘": "’", "「": "」", "『": "』", "＂": "＂", "＇": "＇",
};
const QUOTE_ENDS = new Set(Object.values(QUOTE_PAIRS));
const LATIN_WORD = /[A-Za-z0-9]/u;

/** 只转换配对的引用符号；保留 don't、actors'、数字后的英尺/英寸符号。 */
function normalizeQuotes(text: string): { text: string; balanced: boolean } {
  const chars = Array.from(text);
  const stack: Array<{ start: number; end: string; depth: number }> = [];
  let balanced = true;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const previous = chars[i - 1] ?? "";
    const next = chars[i + 1] ?? "";
    const top = stack.at(-1);
    if ((ch === "'" || ch === "’") && LATIN_WORD.test(previous) && LATIN_WORD.test(next)) continue;
    if (top?.end === ch) {
      stack.pop();
      chars[top.start] = top.depth % 2 === 0 ? "“" : "‘";
      chars[i] = top.depth % 2 === 0 ? "”" : "’";
      continue;
    }
    if ((ch === "'" || ch === "’") && /[A-Za-z]/u.test(previous) && (!next || /\s|[.,;!?\p{Script=Han}]/u.test(next))) continue;
    if ((ch === "'" || ch === '"') && /\d/u.test(previous)) continue;
    if (QUOTE_PAIRS[ch]) stack.push({ start: i, end: QUOTE_PAIRS[ch], depth: stack.length });
    else if (QUOTE_ENDS.has(ch)) balanced = false;
  }
  return { text: chars.join(""), balanced: balanced && stack.length === 0 };
}

/** 仅规整引号外的间隔号（基调 · 抓手），不改引文里的人名/书名间隔号。 */
function normalizeMiddleDot(text: string): string {
  let depth = 0;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "“" || ch === "‘") { depth++; out += ch; continue; }
    if ((ch === "”" || ch === "’") && depth > 0) { depth--; out += ch; continue; }
    if (depth === 0 && (ch === "·" || ch === "•" || ch === "・")) {
      out = out.trimEnd() + " · ";
      while (i + 1 < text.length && /\s/u.test(text[i + 1]!)) i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/^(?:\s*·\s*)+|(?:\s*·\s*)+$/gu, "").replace(/(?:\s*·\s*){2,}/gu, " · ");
}

function normalizeField(
  raw: string,
  field: TextField | "voice",
  { maxChars, optional = false, requirePeriod = false }: { maxChars: number; optional?: boolean; requirePeriod?: boolean },
): string | null {
  // 只去掉格式包装，不替换人称、角色名或剧情措辞。
  let text = raw.trim()
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/__([^_]+)__/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/gu, "$1")
    .replace(/^[-*•]\s+/u, "")
    .replace(/^\d+[.)、]\s+/u, "")
    .replace(new RegExp(`^(?:【|\\[)?(?:${FIELD_LABELS[field]})(?:】|\\])?\\s*[:：]\\s*`, "iu"), "")
    .replace(/\s+/gu, " ")
    .trim();
  const content = text.replace(/^[\s（(【["'“‘「『—–-]+/u, "")
    .replace(/[\s）)】\]"'”’」』。.!！?？…—–-]+$/u, "");
  if (!/[\p{L}\p{N}]/u.test(content) || PLACEHOLDER_RE.test(content)) return optional ? "" : null;

  const quotes = normalizeQuotes(text);
  if (!quotes.balanced) return null;
  text = quotes.text;
  // 中文语境的标点统一全角；小数、时间、英文短语的标点保留。
  const punctuation: Record<string, string> = { ",": "，", ":": "：", ";": "；", "!": "！", "?": "？" };
  text = text.replace(/[,;:!?]/gu, (mark, offset: number, source: string) => {
    const left = source.slice(0, offset).trimEnd().at(-1) ?? "";
    const right = source.slice(offset + 1).trimStart()[0] ?? "";
    return /[\p{Script=Han}”’）]/u.test(left) || /[\p{Script=Han}“‘（]/u.test(right)
      ? punctuation[mark] : mark;
  });
  if (/\p{Script=Han}/u.test(text)) {
    text = text.replace(/\.{3,}/gu, "……").replace(/…+/gu, "……")
      .replace(/\(([^()]*\p{Script=Han}[^()]*)\)/gu, "（$1）")
      .replace(/(?<=[\p{Script=Han}”’）])\.(?=[”’）]*$)/u, "。");
  }
  text = text.replace(/\s*([，。；：！？])\s*/gu, "$1")
    .replace(/([“‘（])\s+/gu, "$1")
    .replace(/\s+([”’）])/gu, "$1");
  if (field === "performance") text = normalizeMiddleDot(text);
  if (requirePeriod) {
    // voice 交给语音模型,缺句末符号时补句号。
    if (!/[。！？!?….][”’）]*$/u.test(text)) text = text.replace(/[，,；;：:]+$/u, "") + "。";
  } else {
    // 玩家短口令去掉句末多余句号和残余分隔符,保留问号/叹号/省略号。
    text = text.replace(/[，,；;：:。]+$/u, "").replace(/\s*·\s*$/u, "").trim();
  }
  if (!text) return optional ? "" : null;
  // 不再截断句子：不合格字段让调用方补请求，避免丢掉因果或半个引文。
  return Array.from(text).length <= maxChars ? text : null;
}

function normalizeIntensity(raw: unknown): number | undefined {
  const value = typeof raw === "string" && /^\s*\d\s*$/u.test(raw) ? Number(raw) : raw;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5 ? value : undefined;
}

function normalizeDistance(raw: unknown): AnnotationDistance | undefined {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (ANNOTATION_DISTANCES as readonly string[]).includes(value) ? value as AnnotationDistance : undefined;
}

function normalizeEntry(raw: unknown): AnnotationEntry | undefined {
  const value = typeof raw === "string" ? raw.replace(/[^a-z]/giu, "").toLowerCase() : "";
  return (ANNOTATION_ENTRIES as readonly string[]).includes(value) ? value as AnnotationEntry : undefined;
}

/** 停连稿只去掉包装和换行,字对不对得上原句由示范朗读那边核对(tts-phrasing.ts),这里看不到原句 */
function normalizePhrasing(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.replace(/\s+/gu, " ").trim().replace(/^(?:停连|phrasing)\s*[:：]\s*/iu, "");
  return /[\p{L}\p{N}]/u.test(text) && Array.from(text).length <= PHRASING_MAX_CHARS ? text : undefined;
}

/**
 * 流式与最终响应使用同一入口：performance 必须合格，scene/subtext 允许留白 ""（有内容时须合格）。
 * 朗读信号(voice/phrasing/entry/intensity/distance)不合格只丢掉该信号、不让整条重标——它只影响示范朗读,
 * 不值得多花一次请求;没有 voice 时示范朗读回落到演 + 景拼的指导。
 */
export function normalizeAnnotationItem(
  item: {
    performance: string;
    scene?: string;
    subtext?: string;
    voice?: unknown;
    phrasing?: unknown;
    entry?: unknown;
    intensity?: unknown;
    distance?: unknown;
  },
): AnnotationItem | null {
  const performance = normalizeField(item.performance, "performance", { maxChars: PERFORMANCE_MAX_CHARS });
  const scene = normalizeField(item.scene ?? "", "scene", { maxChars: SCENE_MAX_CHARS, optional: true });
  const subtext = normalizeField(item.subtext ?? "", "subtext", { maxChars: SUBTEXT_MAX_CHARS, optional: true });
  if (!performance || scene === null || subtext === null) return null;
  const out: AnnotationItem = { performance, scene, subtext };
  const voice = typeof item.voice === "string"
    ? normalizeField(item.voice, "voice", { maxChars: VOICE_MAX_CHARS, requirePeriod: true })
    : null;
  if (voice) out.voice = voice;
  const phrasing = normalizePhrasing(item.phrasing);
  if (phrasing) out.phrasing = phrasing;
  const entry = normalizeEntry(item.entry);
  if (entry) out.entry = entry;
  const intensity = normalizeIntensity(item.intensity);
  if (intensity !== undefined) out.intensity = intensity;
  const distance = normalizeDistance(item.distance);
  if (distance) out.distance = distance;
  return out;
}
