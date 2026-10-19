export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface LlmTiming {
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
}
