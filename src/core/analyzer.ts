import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { AnalysisDoc, ScriptDoc } from "../types.ts";
import { createLlmClient } from "./llm.ts";
import { llmReasoningFingerprint, reasoningOutputBudget } from "./llm-compat.ts";
import type { LlmClient, LlmRequest, LlmResult, LlmUsage } from "./llm-types.ts";
import { isRetryableLlmReadError, throwIfAborted } from "./llm-stream.ts";
import {
  ANALYSIS_JSON_NOTE,
  ANALYSIS_JSON_SCHEMA,
  ANALYSIS_PROMPT_VERSION,
  ANALYSIS_SYSTEM_PROMPT,
  analysisRoleNames,
  buildAnalysisContext as buildFullAnalysisContext,
  buildAnalysisInstruction,
} from "./prompt.ts";
import { parseJsonObject } from "./json-repair.ts";
import { AiEvidenceError, AiReviewOut, assessAiTraces } from "./ai-assessment.ts";

export const AnalysisOut = z.object({
  overview: z.string().trim().min(1),
  characters: z.array(z.object({
    name: z.string().trim().min(1),
    profile: z.string().trim().min(1),
  })).max(12),
  performanceTips: z.array(z.string().trim().min(1)).min(1).max(3),
  overallScore: z.number().int().min(0).max(100),
  scoreComment: z.string().trim().min(1),
  aiAssessment: AiReviewOut,
});

export type AnalysisOutput = z.infer<typeof AnalysisOut>;

/** 7 = 限定反证与分档，短词对比候选须给出有引用的可听性核查。 */
export const ANALYSIS_PIPELINE_VERSION = 7;

export function analysisConfigFingerprint(config: AppConfig): string {
  const baseUrl = config.provider === "openai" ? config.openaiCompatBaseUrl : config.anthropicBaseUrl;
  const format = config.provider === "openai" ? config.openaiCompatFormat : "";
  const reasoning = llmReasoningFingerprint(config);
  return `${config.provider}|${format}|${baseUrl}|${config.model}|reasoning:${reasoning}|pipeline:${ANALYSIS_PIPELINE_VERSION}`;
}

/** 分析直接使用完整剧本正文，不经过摘要、圣经或检索。 */
export function buildAnalysisContext(doc: ScriptDoc): string {
  return buildFullAnalysisContext(doc);
}

export function parseAnalysisOutput(text: string): AnalysisOutput {
  return AnalysisOut.parse(parseJsonObject(text));
}

const clamp = (value: string, max: number): string => {
  const chars = [...value.trim()];
  return chars.length > max ? chars.slice(0, max).join("") : chars.join("");
};

function normalizeCharacters(doc: ScriptDoc, parsed: AnalysisOutput["characters"]): AnalysisOutput["characters"] {
  const allowed = new Set(analysisRoleNames(doc));
  if (allowed.size === 0) return [];
  const seen = new Set<string>();
  const characters: AnalysisOutput["characters"] = [];
  for (const character of parsed) {
    const name = character.name.trim();
    if (!allowed.has(name) || seen.has(name)) continue;
    seen.add(name);
    characters.push({ name, profile: clamp(character.profile, 220) });
  }
  return characters;
}

export async function analyzeScript(
  doc: ScriptDoc,
  config: AppConfig,
  clientOverride?: LlmClient,
  signal?: AbortSignal,
): Promise<AnalysisDoc> {
  const client = clientOverride ?? createLlmClient(config);
  const request: LlmRequest = {
    system: ANALYSIS_SYSTEM_PROMPT,
    jsonNote: ANALYSIS_JSON_NOTE,
    schema: ANALYSIS_JSON_SCHEMA,
    context: buildAnalysisContext(doc),
    instruction: buildAnalysisInstruction(doc),
    // 思考型兼容模型把 reasoning 也计入此上限；长本 12k 可能在 JSON 前耗尽。
    // high 及以下保持原 24k;xhigh/max 按思考强度追加余量(只加不减)。
    maxOutputTokens: Math.max(24_000, reasoningOutputBudget(16_000, config.openaiReasoningEffort)),
    signal,
  };
  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let parsed: AnalysisOutput | undefined;
  let assessment: ReturnType<typeof assessAiTraces> | undefined;
  let repairNote = "";
  let outputError = new Error("分析输出格式不合规,请重试");
  // 正常仍是一次完整分析；暂时断流或无效输出最多补一次，不放宽 schema 或伪造缺失字段。
  for (let attempt = 0; attempt < 2; attempt++) {
    throwIfAborted(signal);
    let result: LlmResult;
    try {
      result = await client.complete(repairNote ? { ...request, instruction: request.instruction + repairNote } : request);
    } catch (error) {
      throwIfAborted(signal);
      if (attempt === 0 && isRetryableLlmReadError(error)) continue;
      throw error;
    }
    throwIfAborted(signal);
    usage.inputTokens += result.usage.inputTokens;
    usage.outputTokens += result.usage.outputTokens;
    usage.cacheReadTokens += result.usage.cacheReadTokens;
    usage.cacheWriteTokens += result.usage.cacheWriteTokens;
    if (result.truncated || result.text === null) {
      outputError = new Error("分析输出被截断,请重试");
    } else {
      try {
        const candidate = parseAnalysisOutput(result.text);
        assessment = assessAiTraces(doc, candidate.aiAssessment);
        parsed = candidate;
        break;
      } catch (error) {
        // 只记录字段位置和校验类型，不把完整剧本或模型原文写入日志。
        const reason = error instanceof AiEvidenceError ? error.message : error instanceof z.ZodError
          ? error.issues.map((issue) => `${issue.path.join(".") || "root"}:${issue.code}`).join(", ")
          : "invalid_json";
        outputError = new Error(`分析输出格式不合规,请重试(${reason})`);
        if (error instanceof AiEvidenceError) {
          repairNote = error.message.endsWith(":missing_review")
            ? "\n上一版漏掉可听性预检候选,请对指令所列每个#编号在audio_medium_mismatch的evidence或counterEvidence中引用原文并说明实际听觉判断;候选不等于缺陷,能听清就给具体反证。"
            : "\n上一版原文证据校验未通过,请重新核对每条refs的编号和连续原文,不得改写或拼接。缺少可核对依据时删除该观察,不编造引用。";
        }
      }
    }
    console.warn("[analysis] invalid output", {
      scriptId: doc.id, model: config.model, attempt: attempt + 1,
      textLength: result.text?.length ?? 0, reason: outputError.message,
    });
  }
  if (!parsed || !assessment) throw outputError;

  return {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: ANALYSIS_PROMPT_VERSION,
    model: config.model,
    configFingerprint: analysisConfigFingerprint(config),
    generatedAt: new Date().toISOString(),
    usage,
    truncated: doc.maybeTruncated,
    overview: clamp(parsed.overview, 420),
    characters: normalizeCharacters(doc, parsed.characters),
    performanceTips: parsed.performanceTips.map((tip) => clamp(tip, 180)).filter(Boolean).slice(0, 3),
    overallScore: parsed.overallScore,
    scoreComment: clamp(parsed.scoreComment, 220),
    ...assessment,
  };
}
