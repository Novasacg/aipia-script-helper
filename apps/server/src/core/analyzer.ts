import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { AnalysisDoc, ScriptDoc } from "../types.ts";
import { createLlmClient } from "./llm.ts";
import { llmReasoningFingerprint, promptCacheKey, reasoningOutputBudget } from "./llm-compat.ts";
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
import { analysisText, createAnalysisPreview, type AnalysisDraft } from "./analysis-preview.ts";

export const AnalysisOut = z.object({
  overview: z.string().trim().min(1),
  characters: z.array(z.object({
    name: z.string().trim().min(1),
    profile: z.string().trim().min(1),
  })).max(12),
  performanceTips: z.array(z.string().trim().min(1)).min(1).max(3),
});

export type AnalysisOutput = z.infer<typeof AnalysisOut>;

/** 8 = 只出简介、人物小传、演绎建议;综合评分与 AI 痕迹审查已去掉。 */
export const ANALYSIS_PIPELINE_VERSION = 8;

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

function normalizeCharacters(doc: ScriptDoc, parsed: AnalysisOutput["characters"]): AnalysisOutput["characters"] {
  const allowed = new Set(analysisRoleNames(doc));
  if (allowed.size === 0) return [];
  const seen = new Set<string>();
  const characters: AnalysisOutput["characters"] = [];
  for (const character of parsed) {
    const name = character.name.trim();
    if (!allowed.has(name) || seen.has(name)) continue;
    seen.add(name);
    characters.push({ name, profile: analysisText(character.profile, "profile") });
  }
  return characters;
}

export async function analyzeScript(
  doc: ScriptDoc,
  config: AppConfig,
  clientOverride?: LlmClient,
  signal?: AbortSignal,
  onPreview?: (draft: AnalysisDraft) => void,
): Promise<AnalysisDoc> {
  const client = clientOverride ?? createLlmClient(config);
  const request: LlmRequest = {
    system: ANALYSIS_SYSTEM_PROMPT,
    jsonNote: ANALYSIS_JSON_NOTE,
    schema: ANALYSIS_JSON_SCHEMA,
    context: buildAnalysisContext(doc),
    cacheKey: promptCacheKey("ana", `v${ANALYSIS_PROMPT_VERSION}`),
    instruction: buildAnalysisInstruction(doc),
    // 思考型兼容模型把 reasoning 也计入此上限;这只是上限,正文短了不会多花,留足余量给思考。
    // high 及以下保持 24k;xhigh/max 按思考强度追加余量(只加不减)。
    maxOutputTokens: Math.max(24_000, reasoningOutputBudget(16_000, config.openaiReasoningEffort)),
    signal,
  };
  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let parsed: AnalysisOutput | undefined;
  let outputError = new Error("分析输出格式不合规,请重试");
  // 正常仍是一次完整分析；暂时断流或无效输出最多补一次，不放宽 schema 或伪造缺失字段。
  for (let attempt = 0; attempt < 2; attempt++) {
    throwIfAborted(signal);
    const preview = onPreview ? createAnalysisPreview(analysisRoleNames(doc), onPreview) : null;
    if (attempt > 0 && preview) onPreview?.(preview.draft);
    let result: LlmResult;
    try {
      result = await client.complete(request, preview?.feed);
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
        parsed = parseAnalysisOutput(result.text);
        break;
      } catch (error) {
        // 只记录字段位置和校验类型，不把完整剧本或模型原文写入日志。
        const reason = error instanceof z.ZodError
          ? error.issues.map((issue) => `${issue.path.join(".") || "root"}:${issue.code}`).join(", ")
          : "invalid_json";
        outputError = new Error(`分析输出格式不合规,请重试(${reason})`);
      }
    }
    console.warn("[analysis] invalid output", {
      scriptId: doc.id, model: config.model, attempt: attempt + 1,
      textLength: result.text?.length ?? 0, reason: outputError.message,
    });
  }
  if (!parsed) throw outputError;

  return {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: ANALYSIS_PROMPT_VERSION,
    model: config.model,
    configFingerprint: analysisConfigFingerprint(config),
    generatedAt: new Date().toISOString(),
    usage,
    truncated: doc.maybeTruncated,
    overview: analysisText(parsed.overview, "overview"),
    characters: normalizeCharacters(doc, parsed.characters),
    performanceTips: parsed.performanceTips.map((tip) => analysisText(tip, "tip")).filter(Boolean).slice(0, 3),
  };
}
