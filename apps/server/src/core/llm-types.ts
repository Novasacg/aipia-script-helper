export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface LlmTiming {
  /** 等待全局并发槽的时间，不计入供应商耗时 */
  queueMs?: number;
  /** 从发起请求到第一段可见文本的耗时;未流式返回文本时为 null */
  firstDeltaMs: number | null;
  /** 从发起请求到完整响应读完的耗时 */
  totalMs: number;
}

export interface LlmResult {
  /** 模型输出的完整 JSON 文本;截断时为 null */
  text: string | null;
  truncated: boolean;
  usage: LlmUsage;
  timing?: LlmTiming;
  /** 上游响应声明的服务档位。 */
  serviceTier?: string;
}

export interface LlmContextCacheRequest {
  system: string;
  jsonNote: string;
  context: string;
  ttlSeconds?: number;
  signal?: AbortSignal;
}

export interface LlmContextCache {
  /** 传给后续 LlmRequest.contextCacheName 的远端显式缓存资源名 */
  name: string;
  /** 本次作业结束或中断时尽力删除远端缓存,绝不抛错 */
  release: () => Promise<void>;
}

export interface LlmRequest {
  system: string;
  /** 不支持原生 schema 的兼容路线会把它附加到 system 后约束 JSON 格式 */
  jsonNote: string;
  /** 原生结构化输出用的 json_schema */
  schema: Record<string, unknown>;
  /** 稳定前缀(整本剧本),利用 prompt cache */
  context: string;
  instruction: string;
  /** 本次多块作业首块已送达上游预填充时的原始指令，用于 GPT-6.2 消息边界缓存复用。 */
  firstChunkInstruction?: string;
  /** 复用首块输入时的占位 assistant 回复；缺省为普通续批回复，补行重试可传中性占位。 */
  firstChunkReply?: string;
  /** 稳定前缀缓存路由键(<=64 ASCII 字符):OpenAI 路线作为 prompt_cache_key 提高多节点缓存命中 */
  cacheKey?: string;
  /** 可选:远端显式上下文缓存资源名(如 Gemini cachedContents/xxx),命中时不再重复发送 system 与 context */
  contextCacheName?: string;
  /** 单次请求输出上限;未指定时走客户端默认值 */
  maxOutputTokens?: number;
  /** 只在兼容路线与目标模型都明确支持时传递;Claude / Anthropic / Responses 会忽略。 */
  temperature?: number;
  /** 可选:调用方取消(断连/切页);与内部 280s 超时合并 */
  signal?: AbortSignal;
}

export interface LlmClient {
  /** onDelta:流式回调,每收到一段输出文本立即触发(思考内容不回调) */
  complete(req: LlmRequest, onDelta?: (text: string) => void): Promise<LlmResult>;
  /** 可选:为多块复用同一前缀的作业预建远端显式缓存;不支持或失败时返回 null */
  createContextCache?(req: LlmContextCacheRequest): Promise<LlmContextCache | null>;
}
