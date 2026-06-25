import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { AiProbDoc, OverviewDoc, ScoreDoc, ScriptDoc } from "../types.ts";
import { createLlmClient } from "./llm.ts";
import {
  AIPROB_JSON_NOTE,
  AIPROB_JSON_SCHEMA,
  AIPROB_PROMPT_VERSION,
  AIPROB_SYSTEM_PROMPT,
  audioVisualDependencyIndices,
  audioVisualLevel,
  buildAiProbInstruction,
  buildHintNote,
  buildOverviewInstruction,
  buildScoreInstruction,
  buildScriptContext,
  OVERVIEW_JSON_NOTE,
  OVERVIEW_JSON_SCHEMA,
  OVERVIEW_PROMPT_VERSION,
  OVERVIEW_SYSTEM_PROMPT,
  SCORE_JSON_NOTE,
  SCORE_JSON_SCHEMA,
  SCORE_PROMPT_VERSION,
  SCORE_SYSTEM_PROMPT,
} from "./prompt.ts";

// 越界/非整数/字符串分值一律拒绝、不静默修正(见 test/analyzer.test.ts):异常值代表模型跑偏,
// 宁可失败重试也不伪造一个夹取后的分数。JSON schema 已加 minimum/maximum 从源头压低越界概率(见 prompt.ts)。
export const ScoreOut = z.object({
  aiScore: z.number().int().min(0).max(100),
  artScore: z.number().int().min(0).max(100),
  playScore: z.number().int().min(0).max(100),
  scoreComment: z.string(),
});

const AiProbEvidenceOut = z.object({
  indices: z.array(z.number().int().nonnegative()).max(3),
  note: z.string(),
});

// v33:模型先分别提交 AI / 非 AI 证据,再给一个综合痕迹强度;后端不做机械加权。
export const AiProbOut = z.object({
  score: z.number().int().min(0).max(100),
  reason: z.string(),
  aiEvidence: z.array(AiProbEvidenceOut).max(4),
  humanEvidence: z.array(AiProbEvidenceOut).max(4),
});

export const OverviewOut = z.object({
  overview: z.string(),
  characters: z.array(z.object({ name: z.string(), profile: z.string() })),
});

const clamp = (s: string, max: number) => {
  const chars = [...s.trim()];
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : chars.join("");
};

/* ── 分档表达痕迹强度,不暗示“人写/AI 作者概率” ── */
export const AIPROB_BANDS = [
  { label: "未见明显痕迹", min: 0, max: 20, tone: "human" },
  { label: "痕迹较弱", min: 21, max: 40, tone: "lean-human" },
  { label: "两可", min: 41, max: 60, tone: "mixed" },
  { label: "AI痕迹明显", min: 61, max: 80, tone: "lean-ai" },
  { label: "AI痕迹很强", min: 81, max: 100, tone: "ai" },
] as const;
export type AiBand = (typeof AIPROB_BANDS)[number];

function bandIndexOf(score: number): number {
  const i = AIPROB_BANDS.findIndex((b) => score >= b.min && score <= b.max);
  return i < 0 ? (score < 0 ? 0 : AIPROB_BANDS.length - 1) : i;
}

/**
 * 档位解析:无 prevScore 时纯按切点;有 prevScore(仅「重新生成」时由缓存旧分提供)时,
 * 对相邻档加 ±3 缓冲死区——新分越过单档边界但落在缓冲带内,则吸附回旧档,避免合法小抖动来回切档。
 * 多档跳变(≥2 档)一律采用新档,不迟滞真正的大变化。
 */
export function resolveBand(score: number, previousBand?: string | number): AiBand {
  let idx = bandIndexOf(score);
  if (previousBand != null) {
    const byLabel = typeof previousBand === "string"
      ? AIPROB_BANDS.findIndex((band) => band.label === previousBand)
      : -1;
    const prevIdx = byLabel >= 0
      ? byLabel
      : typeof previousBand === "number" && Number.isFinite(previousBand)
        ? bandIndexOf(previousBand)
        : -1;
    const HYST = 3;
    if (prevIdx >= 0) {
      if (idx === prevIdx + 1 && score - AIPROB_BANDS[prevIdx].max <= HYST) idx = prevIdx;
      else if (idx === prevIdx - 1 && AIPROB_BANDS[prevIdx].min - score <= HYST) idx = prevIdx;
    }
  }
  return AIPROB_BANDS[idx];
}

/** 生效配置指纹:供应商+网关+模型,任一变化即让对应分析块缓存失效、重算 */
export function analysisConfigFingerprint(config: AppConfig): string {
  const baseUrl =
    config.provider === "openai"
      ? config.openaiCompatBaseUrl
      : config.provider === "anthropic"
        ? config.anthropicBaseUrl
        : "chatgpt-oauth";
  return `${config.provider}|${baseUrl}|${config.model}`;
}

function blockMeta(doc: ScriptDoc, config: AppConfig, promptVersion: number) {
  return {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion,
    model: config.model,
    configFingerprint: analysisConfigFingerprint(config),
    generatedAt: new Date().toISOString(),
  };
}

/** 评分 + 评语 */
export async function analyzeScore(doc: ScriptDoc, config: AppConfig, hint?: string): Promise<ScoreDoc> {
  const result = await createLlmClient(config).complete({
    system: SCORE_SYSTEM_PROMPT,
    jsonNote: SCORE_JSON_NOTE,
    schema: SCORE_JSON_SCHEMA,
    context: buildScriptContext(doc),
    instruction: buildScoreInstruction(doc) + buildHintNote(hint),
  });
  if (result.text === null) throw new Error("评分输出被截断,请重试");
  let parsed: z.infer<typeof ScoreOut>;
  try {
    parsed = ScoreOut.parse(JSON.parse(result.text));
  } catch {
    throw new Error("评分输出格式不合规,请重试");
  }
  return {
    ...blockMeta(doc, config, SCORE_PROMPT_VERSION),
    usage: result.usage,
    aiScore: parsed.aiScore,
    artScore: parsed.artScore,
    playScore: parsed.playScore,
    scoreComment: clamp(parsed.scoreComment, 80),
    truncated: doc.maybeTruncated,
  };
}

/**
 * AI 文本痕迹 v33:大模型一次通读全文,按早期疑似度规则分别取 AI / 非 AI 证据后给净判断。
 * 后端只做最小处理:范围由 schema/zod 把关,两类证据 #编号只保留正文真实段落,score→档位(可滞回)。
 * 听觉失效另有确定性提醒,程序端不机械加分;模型仍可把明确依赖字形的台词作为 AI 证据。
 */
export async function analyzeAiProb(
  doc: ScriptDoc,
  config: AppConfig,
  hint?: string,
  previousBand?: string | number,
): Promise<AiProbDoc> {
  const result = await createLlmClient(config).complete({
    system: AIPROB_SYSTEM_PROMPT,
    jsonNote: AIPROB_JSON_NOTE,
    schema: AIPROB_JSON_SCHEMA,
    context: buildScriptContext(doc),
    instruction: buildAiProbInstruction(doc) + buildHintNote(hint),
  });
  if (result.text === null) throw new Error("AI 痕迹输出被截断,请重试");
  let parsed: z.infer<typeof AiProbOut>;
  try {
    parsed = AiProbOut.parse(JSON.parse(result.text));
  } catch {
    throw new Error("AI 痕迹输出格式不合规,请重试");
  }

  // 证据 #编号只保留正文(台词/旁白)真实段落,模型若引用包装层/越界编号一律剔除
  const validIndices = new Set(
    doc.paragraphs
      .filter((p) => p.type === "dialogue" || p.type === "narration")
      .map((p) => p.index),
  );
  const cleanEvidence = (items: z.infer<typeof AiProbEvidenceOut>[]) => items
    .map((e) => ({
      indices: [...new Set(e.indices.filter((i) => validIndices.has(i)))].slice(0, 3),
      reason: clamp(e.note, 80),
    }))
    .filter((e) => e.indices.length > 0 && e.reason)
    .slice(0, 4);
  const aiSignals = cleanEvidence(parsed.aiEvidence);
  const humanSignals = cleanEvidence(parsed.humanEvidence);

  const band = resolveBand(parsed.score, previousBand);

  // 听觉适配:确定性预扫描,只在明显(≥2)时给一条独立提醒;此处不机械加分
  const avLevel = audioVisualLevel(doc);
  const adaptationSignals = avLevel >= 2
    ? [{
        indices: audioVisualDependencyIndices(doc).slice(0, 3),
        reason: `纯听觉适配风险(${avLevel}/3):正文靠字形区分同音信息,配音时不易听辨;此提醒不机械加减 AI 分。`,
      }]
    : [];

  return {
    ...blockMeta(doc, config, AIPROB_PROMPT_VERSION),
    usage: result.usage,
    aiProbability: parsed.score,
    aiBand: band.label,
    aiTone: band.tone,
    aiReason: clamp(parsed.reason, 140),
    aiSignals,
    humanSignals,
    adaptationSignals,
    truncated: doc.maybeTruncated,
  };
}

/** 剧本简介 + 人物小传 */
export async function analyzeOverview(doc: ScriptDoc, config: AppConfig, hint?: string): Promise<OverviewDoc> {
  const result = await createLlmClient(config).complete({
    system: OVERVIEW_SYSTEM_PROMPT,
    jsonNote: OVERVIEW_JSON_NOTE,
    schema: OVERVIEW_JSON_SCHEMA,
    context: buildScriptContext(doc),
    instruction: buildOverviewInstruction(doc) + buildHintNote(hint),
  });
  if (result.text === null) throw new Error("简介输出被截断,请重试");
  let parsed: z.infer<typeof OverviewOut>;
  try {
    parsed = OverviewOut.parse(JSON.parse(result.text));
  } catch {
    throw new Error("简介输出格式不合规,请重试");
  }
  // 角色名以剧本角色表为准:精确匹配优先,留下无法匹配的(模型可能合并双角色等)
  const roleNames = new Set(doc.roles.map((r) => r.name));
  const characters = parsed.characters
    .map((ch) => ({ name: ch.name.trim(), profile: clamp(ch.profile, 200) }))
    .filter((ch) => ch.name && ch.profile);
  const matched = characters.filter((ch) => roleNames.has(ch.name));
  return {
    ...blockMeta(doc, config, OVERVIEW_PROMPT_VERSION),
    usage: result.usage,
    overview: clamp(parsed.overview, 300),
    characters: matched.length > 0 ? matched : characters,
    truncated: doc.maybeTruncated,
  };
}
