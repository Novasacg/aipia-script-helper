import type { AppConfig, OpenAICompatFormat, OpenAIReasoningEffort } from "../config.ts";

const isDeepSeekModel = (model: string) => /^deepseek(?:-|$)/i.test(model.trim());
// 仅用于兼容上一版已显式发送 effort 的缓存，不作为厂商能力白名单。
const previouslySentDeepSeekEffort = (model: string) =>
  /^deepseek-(?:flash|v4(?:\.\d+)?-(?:pro|flash))(?:-|$)/i.test(model.trim());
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

/** 模型特有的思考开关与 effort 是独立参数；此处不限制可选档位。 */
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
  // 按接口协议原样传递；是否支持由模型/供应商决定，不猜型号或静默降档。
  return {
    ...(baseUrlHost(baseUrl) === "sub2api.piaxi.fun" ? { service_tier: "fast" } : {}),
    reasoning_effort: reasoningEffort,
  };
}

export function openAIResponsesOptions(
  baseUrl: string,
  reasoningEffort: OpenAIReasoningEffort = "high",
): Record<string, unknown> {
  return {
    ...(baseUrlHost(baseUrl) === "sub2api.piaxi.fun" ? { service_tier: "fast" } : {}),
    reasoning: { effort: reasoningEffort },
  };
}

/** 显式发送 effort 后隔离旧版被忽略/降档的结果，保留已正确发送的缓存。 */
export function llmReasoningFingerprint(config: AppConfig): string {
  const effort = config.openaiReasoningEffort;
  if (config.provider === "anthropic") return `adaptive:effort-v2:${effort}`;
  // Gemini 原生协议尚未接入此设置；不把 effort 伪装成 thinkingLevel。
  if (config.openaiCompatFormat === "gemini") return effort;
  if (previouslySentDeepSeekEffort(config.model)) {
    // 之前将 medium 改成 high；即使官方等价，也不能假设所有中转同样映射。
    if (effort === "medium") return "effort-v2:medium";
    return effort === "low" ? "low:deepseek-effort-v1" : effort;
  }
  if (baseUrlHost(config.openaiCompatBaseUrl) === "sub2api.piaxi.fun" && effort !== "max") return effort;
  return `effort-v2:${effort}`;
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
