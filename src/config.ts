export type LlmProvider = "anthropic" | "openai";
export type OpenAICompatFormat = "chat" | "responses" | "gemini";
export type OpenAIReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export function isOpenAIReasoningEffort(value: unknown): value is OpenAIReasoningEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

export interface AppConfig {
  /** LLM 协议:anthropic / openai(OpenAI 兼容) */
  provider: LlmProvider;
  anthropicApiKey: string;
  /** Anthropic API 中转地址;空 = 官方直连 */
  anthropicBaseUrl: string;
  openaiCompatBaseUrl: string;
  openaiCompatApiKey: string;
  /** OpenAI 兼容调用格式:Chat Completions / Responses / Gemini API */
  openaiCompatFormat: OpenAICompatFormat;
  model: string;
  /** 共享口令;空字符串 = 关闭共享口令登录 */
  accessToken: string;
  /** 爱Pia戏详情接口 auth-key(AIPIAXI_API_AUTH_KEY);只在服务端环境变量里配置 */
  aipiaxiAuthKey: string;
  /** 每日标注任务上限;0 = 不限 */
  dailyAnnotateLimit: number;
  /** 每日文件导入上限;0 = 不限 */
  dailyUploadLimit: number;
  /** 每日剧本分析上限;0 = 不限 */
  dailyAnalysisLimit: number;
  /** 每次 LLM 请求标注的台词行数 */
  chunkSize: number;
  /** 全进程 LLM 请求并发上限 */
  llmMaxConcurrency?: number;
  /** Chat / Responses / Anthropic 的思考强度；Gemini 原生协议沿用供应商默认 */
  openaiReasoningEffort: OpenAIReasoningEffort;
  /** 标注流水线:首组行数、后续组行数、预取并发 */
  annotationStarterChunkSize: number;
  annotationFollowupChunkSize: number;
  annotationPrefetchConcurrency: number;
  port: number;
  dataDir: string;
}

/** 当前 provider 对应的凭据标记(用于"是否已配置"检查) */
export function activeLlmKey(config: AppConfig): string {
  return config.provider === "openai" ? config.openaiCompatApiKey : config.anthropicApiKey;
}

function intOr(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function reasoningEffortOr(value: string | undefined, fallback: OpenAIReasoningEffort): OpenAIReasoningEffort {
  return isOpenAIReasoningEffort(value) ? value : fallback;
}

export function normalizeOpenAICompatBaseUrl(baseUrl: string, format?: OpenAICompatFormat): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  try {
    const url = new URL(trimmed);
    const path = url.pathname.replace(/\/+$/, "");
    if (url.host === "sub2api.piaxi.fun" && (path === "" || path === "/")) {
      url.pathname = format === "gemini" ? "/v1beta" : "/v1";
      url.search = "";
      url.hash = "";
      return url.toString().replace(/\/+$/, "");
    }
    if (url.host === "sub2api.piaxi.fun" && path === "/antigravity") {
      url.pathname = format === "gemini" ? "/antigravity/v1beta" : "/antigravity/v1";
      url.search = "";
      url.hash = "";
      return url.toString().replace(/\/+$/, "");
    }
    if (url.host === "sub2api.piaxi.fun" && format === "gemini" && (path === "/v1" || path === "/antigravity/v1")) {
      url.pathname = "/v1beta";
      if (path === "/antigravity/v1") url.pathname = "/antigravity/v1beta";
      url.search = "";
      url.hash = "";
      return url.toString().replace(/\/+$/, "");
    }
  } catch {
    // Invalid base URLs are reported by request/probe paths.
  }
  return trimmed;
}

function inferOpenAICompatFormat(baseUrl: string, value: string | undefined): OpenAICompatFormat {
  if (value === "gemini") return "gemini";
  if (value === "responses") return "responses";
  if (value === "chat") return "chat";
  try {
    const url = new URL(baseUrl);
    if (url.host === "sub2api.piaxi.fun" && url.pathname.includes("/v1beta")) return "gemini";
    if (url.host === "sub2api.piaxi.fun") return "responses";
  } catch {
    // Invalid base URLs are reported by request/probe paths.
  }
  return "chat";
}

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const dataDir = env.DATA_DIR || ".data";
  const provider: LlmProvider = env.ANNOTATE_PROVIDER === "openai" ? "openai" : "anthropic";
  const openaiCompatFormat = inferOpenAICompatFormat(env.OPENAI_COMPAT_BASE_URL ?? "", env.OPENAI_COMPAT_FORMAT);
  const openaiCompatBaseUrl = normalizeOpenAICompatBaseUrl(env.OPENAI_COMPAT_BASE_URL ?? "", openaiCompatFormat);
  return {
    provider,
    anthropicApiKey: env.ANTHROPIC_API_KEY ?? "",
    anthropicBaseUrl: (env.ANTHROPIC_BASE_URL ?? "").replace(/\/+$/, ""),
    openaiCompatBaseUrl,
    openaiCompatApiKey: env.OPENAI_COMPAT_API_KEY ?? "",
    openaiCompatFormat,
    model: env.ANNOTATE_MODEL || "claude-opus-4-8",
    accessToken: env.ACCESS_TOKEN ?? "",
    aipiaxiAuthKey: env.AIPIAXI_API_AUTH_KEY ?? "",
    dailyAnnotateLimit: intOr(env.DAILY_ANNOTATE_LIMIT, 10),
    dailyUploadLimit: intOr(env.DAILY_UPLOAD_LIMIT, 5),
    dailyAnalysisLimit: intOr(env.DAILY_ANALYSIS_LIMIT, 10),
    chunkSize: Math.max(1, intOr(env.CHUNK_SIZE, 40)),
    llmMaxConcurrency: Math.max(1, intOr(env.LLM_MAX_CONCURRENCY, 6)),
    openaiReasoningEffort: reasoningEffortOr(env.OPENAI_REASONING_EFFORT, "high"),
    annotationStarterChunkSize: Math.max(1, intOr(env.ANNOTATION_STARTER_CHUNK_SIZE, 10)),
    annotationFollowupChunkSize: Math.max(1, intOr(env.ANNOTATION_FOLLOWUP_CHUNK_SIZE, 20)),
    annotationPrefetchConcurrency: Math.max(1, intOr(env.ANNOTATION_PREFETCH_CONCURRENCY, 3)),
    port: intOr(env.PORT, 4173) || 4173,
    dataDir,
  };
}
