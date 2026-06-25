export type LlmProvider = "anthropic" | "openai" | "codex";

export interface AppConfig {
  /** LLM 协议:anthropic / openai(OpenAI 兼容) / codex(ChatGPT 订阅) */
  provider: LlmProvider;
  anthropicApiKey: string;
  /** Anthropic API 中转地址;空 = 官方直连 */
  anthropicBaseUrl: string;
  openaiCompatBaseUrl: string;
  openaiCompatApiKey: string;
  /** Codex SDK 的隔离工作目录；认证仍读取运行用户的 CODEX_HOME / ~/.codex */
  codexWorkingDirectory: string;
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
  port: number;
  dataDir: string;
}

/** 当前 provider 对应的凭据标记(用于"是否已配置"检查) */
export function activeLlmKey(config: AppConfig): string {
  if (config.provider === "codex") return "codex-chatgpt-oauth";
  return config.provider === "openai" ? config.openaiCompatApiKey : config.anthropicApiKey;
}

function intOr(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const dataDir = env.DATA_DIR || ".data";
  const provider: LlmProvider =
    env.ANNOTATE_PROVIDER === "openai"
      ? "openai"
      : env.ANNOTATE_PROVIDER === "codex"
        ? "codex"
        : "anthropic";
  return {
    provider,
    anthropicApiKey: env.ANTHROPIC_API_KEY ?? "",
    anthropicBaseUrl: (env.ANTHROPIC_BASE_URL ?? "").replace(/\/+$/, ""),
    openaiCompatBaseUrl: (env.OPENAI_COMPAT_BASE_URL ?? "").replace(/\/+$/, ""),
    openaiCompatApiKey: env.OPENAI_COMPAT_API_KEY ?? "",
    codexWorkingDirectory: env.CODEX_WORKING_DIRECTORY || `${dataDir}/codex-workspace`,
    model: env.ANNOTATE_MODEL || "claude-opus-4-8",
    accessToken: env.ACCESS_TOKEN ?? "",
    dailyAnnotateLimit: intOr(env.DAILY_ANNOTATE_LIMIT, 10),
    dailyUploadLimit: intOr(env.DAILY_UPLOAD_LIMIT, 5),
    dailyAnalysisLimit: intOr(env.DAILY_ANALYSIS_LIMIT, 10),
    chunkSize: Math.max(1, intOr(env.CHUNK_SIZE, 40)),
    port: intOr(env.PORT, 4173) || 4173,
    dataDir,
  };
}
