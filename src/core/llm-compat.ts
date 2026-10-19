import type { OpenAICompatFormat, OpenAIReasoningEffort } from "../config.ts";

const isDeepSeekModel = (model: string) => /^deepseek(?:-|$)/i.test(model.trim());
export const isMimoModel = (model: string) => /^mimo(?:-|$)/i.test(model.trim());
const isClaudeModel = (model: string) => /(?:^|[\/.])claude(?:[-\/.]|$)|^opus(?:[-\/.]|$)/i.test(model.trim());

/** Claude/Opus 即使套 OpenAI 兼容协议也会拒绝 temperature。 */
export function compatibleTemperatureOptions(model: string, temperature?: number): Record<string, number> {
  if (typeof temperature !== "number" || isClaudeModel(model)) return {};
  return { temperature };
}

function baseUrlHost(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).host;
  } catch {
    return null;
  }
}

export function openAIUsesResponsesApi(baseUrl: string, format?: OpenAICompatFormat): boolean {
  if (format) return format === "responses";
  return baseUrlHost(baseUrl) === "sub2api.piaxi.fun";
}

/** 各 OpenAI 兼容模型族的思考开关;其余模型不受影响。 */
export function openAIReasoningOptions(model: string): Record<string, unknown> {
  if (isDeepSeekModel(model)) return { thinking: { type: "enabled" } };
  if (isMimoModel(model)) return { thinking: { type: "enabled" } };
  return {};
}

export function openAIResponseFormatOptions(model: string): Record<string, unknown> {
  // MiMo ultraspeed 的 OpenAI 兼容 JSON mode 会输出乱码/截断;靠提示词约束 JSON。
  if (isMimoModel(model)) return {};
  return { response_format: { type: "json_object" } };
}

export function openAIProviderOptions(
  baseUrl: string,
  reasoningEffort: OpenAIReasoningEffort = "high",
): Record<string, unknown> {
  if (baseUrlHost(baseUrl) === "sub2api.piaxi.fun") return { service_tier: "fast", reasoning_effort: reasoningEffort };
  return {};
}

export function openAIResponsesOptions(
  baseUrl: string,
  reasoningEffort: OpenAIReasoningEffort = "high",
): Record<string, unknown> {
  if (baseUrlHost(baseUrl) === "sub2api.piaxi.fun") {
    return { service_tier: "fast", reasoning: { effort: reasoningEffort } };
  }
  return {};
}

/** 只在网关明确点名结构化输出参数时回退。 */
export function isResponsesFormatCompatibilityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /LLM HTTP (400|422)/.test(msg) && /(json_schema|json_object|text\.format|response_format)/i.test(msg);
}

export function isGeminiFormatCompatibilityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /LLM HTTP (400|422)/.test(msg) && /(responseSchema|response_schema|responseMimeType|response_mime_type|generationConfig)/i.test(msg);
}

export function isOpenAIChatFormatCompatibilityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /LLM HTTP (400|422)/.test(msg) && /(response_format|json_object|json mode)/i.test(msg);
}

/**
 * 少数 OpenAI 兼容网关把最终 JSON 错放在 reasoning_content。
 * 只在 content 全程为空、且备用字段本身是完整 JSON 时回收。
 */
export function selectOpenAIChatOutput(content: string, reasoningContent: string): string {
  if (content.trim()) return content;
  const raw = reasoningContent.trim();
  const candidate = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  if (!candidate.startsWith("{") && !candidate.startsWith("[")) return content;
  try {
    JSON.parse(candidate);
    return candidate;
  } catch {
    return content;
  }
}
