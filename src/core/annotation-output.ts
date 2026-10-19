import type { AnnotationItem } from "../types.ts";
import { ANNOTATION_MAX_CHARS } from "./prompt.ts";

const FIELD_LABELS: Record<keyof AnnotationItem, string> = {
  performance: "演|表演指导|performance",
  scene: "景|场景沉浸|scene",
  subtext: "心|潜台词心理|潜台词|subtext",
};
const QUOTE_PAIRS: Record<string, string> = {
  '"': '"', "'": "'", "“": "”", "‘": "’", "「": "」", "『": "』", "＂": "＂", "＇": "＇",
};
const QUOTE_ENDS = new Set(Object.values(QUOTE_PAIRS));
const LATIN_WORD = /[A-Za-z0-9]/u;

/** 只转换配对的引用符号；保留 don't、actors'、数字后的英尺/英寸符号。 */
function normalizeQuotes(text: string): { text: string; balanced: boolean } {
  const chars = [...text];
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

function normalizeField(raw: string, field: keyof AnnotationItem): string | null {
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
  const content = text.replace(/^[\s（(【\["'“‘「『]+/u, "")
    .replace(/[\s）)】\]"'”’」』。.!！?？…]+$/u, "");
  if (!/[\p{L}\p{N}]/u.test(content) || /^(?:无|暂无|无标注|待补充|null|undefined|n\/?a)$/iu.test(content)) return null;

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
  // 无句末符号时补句号；保留疑问、感叹、省略号以及引号内的句末符号。
  if (!/[。！？!?….][”’）]*$/u.test(text)) text = text.replace(/[，,；;：:]+$/u, "") + "。";
  // 不再截断句子：不合格字段让调用方补请求，避免丢掉因果或半个引文。
  return [...text].length <= ANNOTATION_MAX_CHARS ? text : null;
}

/** 流式与最终响应使用同一入口，三字段全部合格才接受整条标注。 */
export function normalizeAnnotationItem(item: AnnotationItem): AnnotationItem | null {
  const performance = normalizeField(item.performance, "performance");
  const scene = normalizeField(item.scene, "scene");
  const subtext = normalizeField(item.subtext, "subtext");
  if (!performance || !scene || !subtext) return null;
  return { performance, scene, subtext };
}
