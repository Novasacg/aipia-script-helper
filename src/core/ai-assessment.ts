import { z } from "zod";
import type { AiAssessment, AiEvidence, AiEvidenceKind, AiEvidenceRef, ScriptDoc } from "../types.ts";
import { audioReviewCandidates } from "./analysis-audio.ts";

export const AI_EVIDENCE_KINDS = [
  "context_break", "unearned_turn", "interaction_loop", "voice_convergence", "generation_residue",
  "audio_medium_mismatch", "formulaic_progression",
] as const;

const RefOut = z.object({
  index: z.number().int().nonnegative(),
  quote: z.string().trim().min(2).max(120),
});

/** 模型只交观察和替代解释，不直接填写分数或来源概率。 */
export const AiReviewOut = z.object({
  status: z.enum(["assessed", "insufficient"]),
  evidence: z.array(z.object({
    kind: z.enum(AI_EVIDENCE_KINDS),
    explanation: z.string().trim().min(1).max(260),
    alternative: z.string().trim().min(1).max(220),
    verdict: z.enum(["unexplained", "ambiguous"]),
    refs: z.array(RefOut).min(1).max(4),
  })).max(6),
  counterEvidence: z.array(z.object({
    kind: z.enum(AI_EVIDENCE_KINDS),
    claim: z.string().trim().min(1).max(180),
    explanation: z.string().trim().min(1).max(260),
    limitation: z.string().trim().min(1).max(180),
    refs: z.array(RefOut).min(1).max(4),
  })).max(3),
  limitations: z.array(z.string().trim().min(1).max(180)).max(4),
});

export type AiReviewOutput = z.infer<typeof AiReviewOut>;

// 与 Zod 契约共享 schema，避免 Chat 与原生 structured output 走出两套字段约束。
export const AI_REVIEW_JSON_SCHEMA = z.toJSONSchema(AiReviewOut, { target: "draft-7" });

export class AiEvidenceError extends Error {
  constructor(path: string, reason: string) {
    // 只包含字段位置及错误类型；不得把正文/模型引文写入日志或 HTTP 错误。
    super(`${path}:${reason}`);
    this.name = "AiEvidenceError";
  }
}

/** 允许 XML 转义及排版空白差异，不接受改写、补字、改标点或错段引用。 */
function unescapeContext(value: string): string {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function findQuote(text: string, quote: string): string | null {
  let compact = "";
  const offsets: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (/\s/u.test(text[index])) continue;
    compact += text[index];
    offsets.push(index);
  }
  // 正文也可能真的含字面 &lt;，先匹配原样，再接受上下文包装造成的一层转义。
  for (const candidate of [quote, unescapeContext(quote)]) {
    const needle = candidate.replace(/\s/gu, "");
    if ([...needle].length < 2) continue;
    const start = compact.indexOf(needle);
    if (start >= 0) return text.slice(offsets[start], offsets[start + needle.length - 1] + 1);
  }
  return null;
}

function groundRefs(doc: ScriptDoc, refs: z.infer<typeof RefOut>[], path: string): AiEvidenceRef[] {
  const byIndex = new Map(doc.paragraphs.map((paragraph) => [paragraph.index, paragraph]));
  const seen = new Set<number>();
  return refs.map((ref, i) => {
    const paragraph = byIndex.get(ref.index);
    if (!paragraph || paragraph.type === "image" || paragraph.type === "boundary") {
      throw new AiEvidenceError(`${path}.${i}`, "invalid_index");
    }
    if (seen.has(ref.index)) throw new AiEvidenceError(`${path}.${i}`, "duplicate_index");
    seen.add(ref.index);
    const quote = findQuote(paragraph.text, ref.quote);
    if (quote === null) throw new AiEvidenceError(`${path}.${i}`, "quote_mismatch");
    return { index: paragraph.index, paragraphId: paragraph.id, quote };
  });
}

/** “解释代替戏剧”的不同表现同族计数，媒介失配单列，均不是来源证明。 */
function family(kind: AiEvidenceKind): "continuity" | "dramatic_recycling" | "medium" | "residue" {
  if (kind === "context_break") return "continuity";
  if (kind === "generation_residue") return "residue";
  if (kind === "audio_medium_mismatch") return "medium";
  return "dramatic_recycling";
}

const kindOrder = (kind: AiEvidenceKind): number => AI_EVIDENCE_KINDS.indexOf(kind);

/** 重叠的引用属于同一组证据；传递重叠也合并，避免换一条相邻引文重复计分。 */
function independentGroups(evidence: AiEvidence[]): AiEvidence[][] {
  const groups: AiEvidence[][] = [];
  for (const item of evidence) {
    const matching = groups.filter((group) => group.some((other) =>
      other.refs.some((ref) => item.refs.some((candidate) => candidate.index === ref.index))
    ));
    if (!matching.length) groups.push([item]);
    else {
      const combined = [item, ...matching.flat()];
      for (const group of matching) groups.splice(groups.indexOf(group), 1);
      groups.push(combined);
    }
  }
  return groups;
}

// 只用于判断“分散在正文”而非 AI 片段占比。保留预录音，其内可能有关键剧情。
const POSITION_TYPES = new Set(["dialogue", "narration", "emphasis", "sound"]);

function distributedEvidence(doc: ScriptDoc, groups: AiEvidence[][]): boolean {
  if (groups.length < 2) return false;
  const positions = new Map<number, number>();
  let length = 0;
  for (const paragraph of doc.paragraphs) {
    if (!POSITION_TYPES.has(paragraph.type)) continue;
    const size = [...paragraph.text.replace(/\s/gu, "")].length;
    positions.set(paragraph.index, length + size / 2);
    length += size;
  }
  if (!length) return false;
  const anchors = groups.map((group) => {
    const indices = [...new Set(group.flatMap((item) => item.refs.map((ref) => ref.index)))];
    const points = indices.flatMap((index) => positions.has(index) ? [positions.get(index)!] : []);
    return points.length ? points.reduce((sum, point) => sum + point, 0) / points.length / length : null;
  }).filter((point): point is number => point !== null);
  return anchors.length >= 2 && Math.max(...anchors) - Math.min(...anchors) >= 0.45;
}

export function assessAiTraces(doc: ScriptDoc, review: AiReviewOutput): {
  aiAssessment: AiAssessment;
  aiProbability: number | null;
  aiReason: string;
} {
  const evidence: AiEvidence[] = review.evidence.map((item, i) => {
    const refs = groundRefs(doc, item.refs, `aiAssessment.evidence.${i}.refs`);
    const minRefs = item.kind === "formulaic_progression" ? 3
      : item.kind === "generation_residue" || item.kind === "audio_medium_mismatch" ? 1 : 2;
    if (refs.length < minRefs) throw new AiEvidenceError(`aiAssessment.evidence.${i}.refs`, "missing_context");
    // 太短的口头应答本身不足以定位一个可复核的生成机制。
    if (refs.reduce((sum, ref) => sum + [...ref.quote.replace(/\s/gu, "")].length, 0) < 12) {
      throw new AiEvidenceError(`aiAssessment.evidence.${i}.refs`, "insufficient_quote");
    }
    return { kind: item.kind, explanation: item.explanation, alternative: item.alternative, verdict: item.verdict, refs };
  });
  const counterEvidence = review.counterEvidence.map((item, i) => {
    const refs = groundRefs(doc, item.refs, `aiAssessment.counterEvidence.${i}.refs`);
    if (refs.reduce((sum, ref) => sum + [...ref.quote.replace(/\s/gu, "")].length, 0) < 12) {
      throw new AiEvidenceError(`aiAssessment.counterEvidence.${i}.refs`, "insufficient_quote");
    }
    return { kind: item.kind, claim: item.claim, explanation: item.explanation, limitation: item.limitation, refs };
  });
  const limitations = [...new Set(review.limitations)];
  if (review.status === "assessed") {
    for (const index of audioReviewCandidates(doc)) {
      const addressed = [...evidence, ...counterEvidence].some((item) => item.kind === "audio_medium_mismatch"
        && item.refs.some((ref) => ref.index === index));
      if (!addressed) throw new AiEvidenceError(`aiAssessment.audioReview.${index}`, "missing_review");
    }
  }
  if (doc.maybeTruncated) limitations.push("当前文本可能是截断或付费预览，缺失部分不能用来证明情节断裂，也无法评价整本。");

  const insufficient = review.status === "insufficient" || (evidence.length === 0 && counterEvidence.length === 0);
  if (insufficient && limitations.length === 0) limitations.push("当前缺少足够的可定位文本依据，暂不生成指数。");
  const aiAssessment: AiAssessment = {
    version: 2,
    status: insufficient ? "insufficient" : "assessed",
    scope: "undetermined",
    evidence,
    counterEvidence,
    limitations: [...new Set(limitations)],
  };
  if (insufficient) return { aiAssessment, aiProbability: null, aiReason: "证据不足，暂不能给出有依据的痕迹指数。" };

  const groups = independentGroups(evidence.filter((item) => item.verdict === "unexplained"));
  const clear = groups.map((group) => group.slice().sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind))[0]);
  const familyCounts = new Map<string, number>();
  for (const item of clear) familyCounts.set(family(item.kind), (familyCounts.get(family(item.kind)) ?? 0) + 1);

  // 产品约定的文本现象指数，尚无来源真值校准。反证不机械扣分。
  // 两可观察按独立组低权重记录，不能靠数量进入明确证据的高档。
  let score = [...familyCounts.values()].reduce((sum, count) => sum + Math.min(count, 2) * 20, 0);
  const tentative = independentGroups(evidence).filter((group) => group.every((item) => item.verdict === "ambiguous"));
  if (familyCounts.size === 1) score = Math.min(score, 39);
  const distributed = distributedEvidence(doc, groups);
  if (clear.length) aiAssessment.scope = distributed ? "distributed" : "local";
  if (!distributed || doc.maybeTruncated || clear.length < 3 || familyCounts.size < 2) score = Math.min(score, 59);
  if (clear.length < 4 || familyCounts.size < 3) score = Math.min(score, 79);
  score = Math.min(score, 95);
  // 先完成所有明确证据门槛，再在其档内记录两可观察；两可族不能解除单族封顶。
  const ceiling = score < 20 ? 19 : score < 40 ? 39 : score < 60 ? 59 : score < 80 ? 79 : 95;
  score += Math.min(Math.min(tentative.length, 2) * 8, ceiling - score);

  const aiReason = clear.length === 0
    ? evidence.length
      ? "当前保留了待复核的文本疑点，尚无明确计分证据；可展开原文与竞争解释。"
      : "本次未采纳明确的生成痕迹证据；这不等于确认纯人工创作。"
    : score < 40
      ? "疑点主要来自单一机制或少量片段，仍不足以推断创作方式。"
      : aiAssessment.scope === "local" || doc.maybeTruncated
        ? "存在多种可复核的局部疑点，结论仅适用于所列片段，不能外推整本。"
        : "不同位置出现了多种相互独立的文本异常，值得重点复核；仅凭文本仍不能确认创作来源。";
  return { aiAssessment, aiProbability: score, aiReason };
}
