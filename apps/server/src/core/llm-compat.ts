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

export function geminiAuthHeaders(url: string, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { "x-goog-api-key": apiKey };
  // Google treats Bearer as OAuth. Compatible gateways may require both headers.
  if (baseUrlHost(url) !== "generativelanguage.googleapis.com") headers.authorization = `Bearer ${apiKey}`;
  return headers;
}

// Gemini 没有 MAX 枚举，将后台的最高档映射到协议的 XHIGH。
export function geminiThinkingLevel(effort: OpenAIReasoningEffort): string {
  return effort === "max" ? "XHIGH" : effort.toUpperCase();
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

export function reportedServiceTier(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/i.test(value) ? value : undefined;
}

function serviceTierOptions(baseUrl: string, codexUltrafast: boolean): Record<string, string> {
  if (codexUltrafast) return { service_tier: "ultrafast" };
  return baseUrlHost(baseUrl) === "sub2api.piaxi.fun" ? { service_tier: "fast" } : {};
}

export function openAIProviderOptions(
  baseUrl: string,
  reasoningEffort: OpenAIReasoningEffort | null = "high",
  codexUltrafast = false,
): Record<string, unknown> {
  // 按接口协议原样传递；是否支持由模型/供应商决定，不猜型号或静默降档。
  // null = 该供应商已明确拒绝 effort 参数，本次不发送(见 startWithReasoningEffortFallback)。
  return {
    ...serviceTierOptions(baseUrl, codexUltrafast),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
  };
}

export function openAIResponsesOptions(
  baseUrl: string,
  reasoningEffort: OpenAIReasoningEffort | null = "high",
  codexUltrafast = false,
): Record<string, unknown> {
  return {
    ...serviceTierOptions(baseUrl, codexUltrafast),
    ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
  };
}

/**
 * 网关/模型明确拒绝思考强度参数(400/422 且错误点名 reasoning/effort)。
 * 此时去掉该参数重发一次,而不是让标注/分析/审核/结构化全部失败。
 */
export function isReasoningEffortCompatibilityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: unknown } | null)?.status;
  const badRequest = /LLM HTTP (400|422)/.test(msg) || status === 400 || status === 422;
  return badRequest && /(reasoning_effort|reasoning\.effort|reasoning|effort)/i.test(msg);
}

// 进程内记住已拒绝 effort 的 (协议,端点,模型),后续请求直接不发,避免每组标注都先吃一次 400。
const rejectedReasoningEffort = new Set<string>();
const rejectedPromptCacheKey = new Set<string>();
const MAX_REMEMBERED_REJECTIONS = 200;

export function reasoningEffortRejectionKey(protocol: string, baseUrl: string, model: string): string {
  return `${protocol}|${baseUrl}|${model}`;
}

/** 生成 <=64 ASCII 字符的稳定前缀缓存键,同一剧本同任务的所有分块共享同一键。 */
export function promptCacheKey(task: string, contentHash: string): string {
  const safeTask = task.replace(/[^a-z0-9_-]/gi, "").slice(0, 12) || "req";
  const safeHash = contentHash.replace(/[^a-z0-9_-]/gi, "").slice(0, 32) || "default";
  return `pia:${safeTask}:${safeHash}`;
}

export function isPromptCacheKeyCompatibilityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: unknown } | null)?.status;
  const badRequest = /LLM HTTP (400|422)/.test(msg) || status === 400 || status === 422;
  return badRequest && /prompt_cache_key/i.test(msg);
}

export function isGeminiCachedContentError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: unknown } | null)?.status;
  const clientError = /LLM HTTP (400|404)/.test(msg) || status === 400 || status === 404;
  return clientError && /cached[_ ]?content/i.test(msg);
}

/** 仅供测试复位进程内记忆。 */
export function resetReasoningEffortRejections(): void {
  rejectedReasoningEffort.clear();
  rejectedPromptCacheKey.clear();
}

export function resetPromptCacheKeyRejections(): void {
  rejectedPromptCacheKey.clear();
}

/**
 * 先带 effort 发起;若被判定为"不支持该参数",记住并去掉 effort 重发一次。
 * 其余错误原样抛出;已记住被拒绝的组合直接不带 effort。
 */
export async function startWithReasoningEffortFallback<T>(
  key: string,
  start: (sendEffort: boolean) => Promise<T>,
  isCompatibilityError = isReasoningEffortCompatibilityError,
): Promise<T> {
  if (rejectedReasoningEffort.has(key)) return start(false);
  try {
    return await start(true);
  } catch (err) {
    if (!isCompatibilityError(err)) throw err;
    const result = await start(false);
    if (rejectedReasoningEffort.size >= MAX_REMEMBERED_REJECTIONS) rejectedReasoningEffort.clear();
    rejectedReasoningEffort.add(key);
    return result;
  }
}

/**
 * 先带 prompt_cache_key 发起;若网关明确拒绝 prompt_cache_key(400/422),记住并去掉后重发一次。
 */
export async function startWithPromptCacheKeyFallback<T>(
  key: string,
  hasCacheKey: boolean,
  start: (sendCacheKey: boolean) => Promise<T>,
): Promise<T> {
  if (!hasCacheKey || rejectedPromptCacheKey.has(key)) return start(false);
  try {
    return await start(true);
  } catch (err) {
    if (!isPromptCacheKeyCompatibilityError(err)) throw err;
    const result = await start(false);
    if (rejectedPromptCacheKey.size >= MAX_REMEMBERED_REJECTIONS) rejectedPromptCacheKey.clear();
    rejectedPromptCacheKey.add(key);
    return result;
  }
}

/** 审核、结构化、连通性测试这类轻任务固定用 low,不跟随全局(可能是 max)的思考强度。 */
export function withLightReasoning(config: AppConfig): AppConfig {
  return { ...config, openaiReasoningEffort: "low" };
}

/**
 * 思考型模型把 reasoning token 也计入输出上限;按思考强度在可见输出预算上追加余量,
 * 避免高强度时思考耗尽上限、JSON 被截断后整组重请求白白花钱。只加不减。
 */
const REASONING_HEADROOM: Record<OpenAIReasoningEffort, number> = {
  low: 1_000,
  medium: 4_000,
  high: 8_000,
  xhigh: 16_000,
  max: 24_000,
};

export function reasoningOutputBudget(visibleTokens: number, effort: OpenAIReasoningEffort): number {
  return visibleTokens + (REASONING_HEADROOM[effort] ?? REASONING_HEADROOM.high);
}

/**
 * 缓存指纹里的思考强度。默认档位 high 一律沿用上一版指纹,部署后已有标注/分析缓存继续命中,
 * 不让用户为同一剧本重复扣配额;只有显式改成其它档位才隔离。
 */
export function llmReasoningFingerprint(config: AppConfig): string {
  const effort = config.openaiReasoningEffort;
  // Anthropic 未发送 effort 时服务端默认即 high,与旧 "adaptive" 结果等价。
  if (config.provider === "anthropic") return effort === "high" ? "adaptive" : `adaptive:effort-v2:${effort}`;
  if (config.openaiCompatFormat === "gemini") return `gemini-thinking-v1:${effort}`;
  if (previouslySentDeepSeekEffort(config.model)) {
    // 之前将 medium 改成 high；即使官方等价，也不能假设所有中转同样映射。
    if (effort === "medium") return "effort-v2:medium";
    return effort === "low" ? "low:deepseek-effort-v1" : effort;
  }
  if (baseUrlHost(config.openaiCompatBaseUrl) === "sub2api.piaxi.fun" && effort !== "max") return effort;
  if (effort === "high") return effort;
  return `effort-v2:${effort}`;
}

/** 只在网关明确点名结构化输出参数时回退。 */
export function isResponsesFormatCompatibilityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /LLM HTTP (400|422)/.test(msg) && /(json_schema|json_object|text\.format|response_format)/i.test(msg);
}

export function isGeminiThinkingCompatibilityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /LLM HTTP (400|422)/.test(msg) && /thinking[_ ]?(config|level)|thinking is not supported/i.test(msg);
}

export function isGeminiFormatCompatibilityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /LLM HTTP (400|422)/.test(msg) && /(responseSchema|response_schema|responseMimeType|response_mime_type)/i.test(msg);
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
