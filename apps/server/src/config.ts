import type { LibraryVoice } from "./core/voice-library.ts";

export type LlmProvider = "anthropic" | "openai";
export type OpenAICompatFormat = "chat" | "responses" | "gemini";
export type OpenAIReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export function isOpenAIReasoningEffort(value: unknown): value is OpenAIReasoningEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

export interface AppConfig {
  /** LLM 协议:anthropic / openai(OpenAI 兼容) */
  provider: LlmProvider;
  onboardingDemoScriptId?: string;
  anthropicApiKey: string;
  /** Anthropic API 中转地址;空 = 官方直连 */
  anthropicBaseUrl: string;
  openaiCompatBaseUrl: string;
  openaiCompatApiKey: string;
  /** OpenAI 兼容调用格式:Chat Completions / Responses / Gemini API */
  openaiCompatFormat: OpenAICompatFormat;
  codexUltrafast?: boolean;
  model: string;
  /** 共享口令;空字符串 = 关闭共享口令登录 */
  accessToken: string;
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
  /** 各协议共用的思考强度，由客户端转换为供应商的请求字段 */
  openaiReasoningEffort: OpenAIReasoningEffort;
  /** 标注流水线:首组行数、后续组行数、预取并发 */
  annotationStarterChunkSize: number;
  annotationFollowupChunkSize: number;
  annotationPrefetchConcurrency: number;
  /** 实验:标注前先排整本强度曲线(只能在后台开,默认关) */
  annotationCurve?: boolean;
  /** BreezeBlue 语音合成 API Key;空 = 关闭台词示范朗读 */
  breezeApiKey: string;
  /** 示范朗读的默认声音(Breeze voice_id):玩家没给角色选声音时用它 */
  ttsVoiceId: string;
  ttsModel: string;
  /** 预设音色库:玩家在阅读页给角色选声音的范围;只能在管理后台配,.env 没有对应项 */
  ttsVoiceLibrary: LibraryVoice[];
  /** 每人每日示范朗读句数(只计未命中缓存的新合成);0 = 不限 */
  dailyTtsLimit: number;
  /** 示范朗读每句合成几遍、留最稳的那遍(1–3);额度按遍数花 */
  ttsCandidates: number;
  /** 同时向 Breeze 发几路合成;0 = 按套餐自动(GET /v1/entitlements),见 tts-gate.ts */
  ttsConcurrency: number;
  /** 朗读导演:按场给语音模型说戏,代替标注里的 voice(见 voice-director.ts);false = 只按标注读 */
  ttsDirector: boolean;
  port: number;
  /** 监听地址;默认只听本机,由 Caddy 反代对外。需要直连调试时设 LISTEN_HOST=0.0.0.0 */
  host: string;
  dataDir: string;
}

/** 当前 provider 对应的凭据标记(用于"是否已配置"检查) */
export function activeLlmKey(config: AppConfig): string {
  return config.provider === "openai" ? config.openaiCompatApiKey : config.anthropicApiKey;
}

/** 示范朗读每句合成几遍:最多 3 遍(再多挑不出多少差别,额度却按遍数花) */
export const MAX_TTS_CANDIDATES = 3;
export const clampTtsCandidates = (n: number): number => Math.min(MAX_TTS_CANDIDATES, Math.max(1, Math.floor(n)));

function intOr(value: string | undefined, fallback: number): number {
  // Number("") === 0:空值(如 `DAILY_ANNOTATE_LIMIT=`)必须当"未设置",否则配额变不限、分块变 1。
  if (value === undefined || value.trim() === "") return fallback;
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
  const demoId = env.ONBOARDING_DEMO_SCRIPT_ID?.trim() ?? "";
  const dataDir = env.DATA_DIR || ".data";
  const provider: LlmProvider = env.ANNOTATE_PROVIDER === "openai" ? "openai" : "anthropic";
  const openaiCompatFormat = inferOpenAICompatFormat(env.OPENAI_COMPAT_BASE_URL ?? "", env.OPENAI_COMPAT_FORMAT);
  const openaiCompatBaseUrl = normalizeOpenAICompatBaseUrl(env.OPENAI_COMPAT_BASE_URL ?? "", openaiCompatFormat);
  return {
    provider,
    onboardingDemoScriptId: /^[A-Za-z0-9_-]{1,64}$/.test(demoId) ? demoId : "226466",
    anthropicApiKey: env.ANTHROPIC_API_KEY ?? "",
    anthropicBaseUrl: (env.ANTHROPIC_BASE_URL ?? "").replace(/\/+$/, ""),
    openaiCompatBaseUrl,
    openaiCompatApiKey: env.OPENAI_COMPAT_API_KEY ?? "",
    openaiCompatFormat,
    model: env.ANNOTATE_MODEL || "claude-opus-4-8",
    accessToken: env.ACCESS_TOKEN ?? "",
    dailyAnnotateLimit: intOr(env.DAILY_ANNOTATE_LIMIT, 10),
    dailyUploadLimit: intOr(env.DAILY_UPLOAD_LIMIT, 5),
    dailyAnalysisLimit: intOr(env.DAILY_ANALYSIS_LIMIT, 10),
    chunkSize: Math.max(1, intOr(env.CHUNK_SIZE, 40)),
    llmMaxConcurrency: Math.max(1, intOr(env.LLM_MAX_CONCURRENCY, 6)),
    openaiReasoningEffort: reasoningEffortOr(env.OPENAI_REASONING_EFFORT, "high"),
    annotationStarterChunkSize: Math.max(1, intOr(env.ANNOTATION_STARTER_CHUNK_SIZE, 10)),
    annotationFollowupChunkSize: Math.max(1, intOr(env.ANNOTATION_FOLLOWUP_CHUNK_SIZE, 20)),
    annotationPrefetchConcurrency: Math.max(1, intOr(env.ANNOTATION_PREFETCH_CONCURRENCY, 3)),
    breezeApiKey: env.BREEZE_API_KEY?.trim() ?? "",
    ttsVoiceId: env.BREEZE_TTS_VOICE_ID?.trim() ?? "",
    ttsModel: env.BREEZE_TTS_MODEL?.trim() || "breeze-tts-2",
    ttsVoiceLibrary: [],
    dailyTtsLimit: intOr(env.DAILY_TTS_LIMIT, 100),
    ttsCandidates: clampTtsCandidates(intOr(env.TTS_CANDIDATES, 2)),
    ttsConcurrency: Math.min(64, intOr(env.TTS_CONCURRENCY, 0)),
    ttsDirector: !/^(0|false|off|no)$/i.test(env.TTS_DIRECTOR?.trim() ?? ""),
    port: intOr(env.PORT, 4173) || 4173,
    host: env.LISTEN_HOST?.trim() || "127.0.0.1",
    dataDir,
  };
}
