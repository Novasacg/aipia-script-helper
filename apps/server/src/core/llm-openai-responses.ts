import { tokenCount } from "./llm-usage.ts";
import type { AppConfig } from "../config.ts";
import {
  credentialScope,
  DEFAULT_FIRST_CHUNK_REPLY,
  formatFallbackKey,
  isResponsesFormatCompatibilityError,
  openAIResponsesOptions,
  promptCacheKeyRejectionKey,
  reportedServiceTier,
  reasoningEffortRejectionKey,
  shouldReplayFirstChunk,
  startWithPromptCacheKeyFallback,
  startWithReasoningEffortFallback,
} from "./llm-compat.ts";
import { startWithFormatFallback } from "./llm-format-fallback.ts";
import { createSseParser, LlmStreamInterruptedError, readUtf8Stream } from "./llm-stream.ts";
import { createLlmDeadlineSignal, redactSecrets, startLlmStream } from "./llm-transport.ts";
import { createTimingTracker } from "./llm-timing.ts";
import type { LlmClient, LlmRequest, LlmResult, LlmUsage } from "./llm-types.ts";

type OpenAIResponsesFormatMode = "json_schema" | "json_object" | "prompt";

/**
 * OpenAI Responses 路线:Responses 原生流式事件 + text.format 结构化输出。
 * sub2api 的 Codex 中转走这里,保留 service_tier fast 与高 reasoning effort。
 */
export function createOpenAIResponsesClient(config: AppConfig): LlmClient {
  const url = `${config.openaiCompatBaseUrl}/responses`;
  return {
    async complete(req, onDelta) {
      const timing = createTimingTracker(onDelta);
      const deadlineSignal = createLlmDeadlineSignal(req.signal);
      const res = await startResponsesWithFormatFallback(url, config, req, deadlineSignal);
      return timing.finish(await readOpenAIResponsesStream(res, delta => timing.onDelta(delta), deadlineSignal, config.openaiCompatApiKey));
    },
  };
}

function buildOpenAIResponsesBody(
  config: AppConfig,
  req: LlmRequest,
  formatMode: OpenAIResponsesFormatMode,
  sendEffort = true,
  sendCacheKey = true,
): Record<string, unknown> {
  // GPT-6.2 隐式缓存在末条合格消息处落断点：后续块复放首块用户消息，再追加本块指令。
  const replayFirstChunk = shouldReplayFirstChunk(config.model, req) ? req.firstChunkInstruction : null;
  const body: Record<string, unknown> = {
    model: config.model,
    ...openAIResponsesOptions(config.openaiCompatBaseUrl, sendEffort ? config.openaiReasoningEffort : null, config.codexUltrafast),
    ...(sendCacheKey && req.cacheKey ? { prompt_cache_key: req.cacheKey } : {}),
    max_output_tokens: req.maxOutputTokens ?? 16_000,
    store: false,
    stream: true,
    input: [
      { role: "system", content: `${req.system}\n${req.jsonNote}` },
      { role: "user", content: `${req.context}\n\n${replayFirstChunk || req.instruction}` },
      ...(replayFirstChunk ? [
        { role: "assistant", content: req.firstChunkReply ?? DEFAULT_FIRST_CHUNK_REPLY },
        { role: "user", content: req.instruction },
      ] : []),
    ],
  };
  if (formatMode === "json_schema") {
    body.text = {
      format: {
        type: "json_schema",
        name: "pia_output",
        strict: true,
        schema: req.schema,
      },
    };
  } else if (formatMode === "json_object") {
    body.text = { format: { type: "json_object" } };
  }
  return body;
}

async function startResponsesWithFormatFallback(
  url: string,
  config: AppConfig,
  req: LlmRequest,
  signal: AbortSignal,
): Promise<Response> {
  const scope = await credentialScope(config.openaiCompatApiKey);
  const modes = ["json_schema", "json_object", "prompt"] as const;
  const cacheKeyRejection = promptCacheKeyRejectionKey("responses", config.openaiCompatBaseUrl, config.model, scope);
  const effortKey = reasoningEffortRejectionKey(
    "responses",
    config.openaiCompatBaseUrl,
    config.model,
    config.openaiReasoningEffort,
    scope,
  );
  const formatKey = formatFallbackKey("responses", config.openaiCompatBaseUrl, config.model, req.schema, scope);
  return startWithPromptCacheKeyFallback(cacheKeyRejection, Boolean(req.cacheKey), (sendCacheKey) =>
    startWithReasoningEffortFallback(effortKey, (sendEffort) => startWithFormatFallback(modes, (mode) =>
      startLlmStream({
        url,
        responseByteLimit: config.llmResponseByteLimit,
        body: JSON.stringify(buildOpenAIResponsesBody(config, req, mode, sendEffort, sendCacheKey)),
        headers: {
          authorization: `Bearer ${config.openaiCompatApiKey}`,
          "content-type": "application/json",
        },
        htmlErrorMessage:
          "LLM 接口返回了网页而非数据,Base URL 可能填错(应指向 API 地址,通常以 /v1 结尾,如 https://api.xxx.com/v1)",
        signal,
      }),
    isResponsesFormatCompatibilityError, formatKey)));
}

function readResponseUsage(usageJson: unknown): LlmUsage {
  const usage = usageJson as {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  };
  return {
    inputTokens: tokenCount(usage?.input_tokens),
    outputTokens: tokenCount(usage?.output_tokens),
    cacheReadTokens: tokenCount(usage?.input_tokens_details?.cached_tokens),
    cacheWriteTokens: tokenCount(usage?.input_tokens_details?.cache_write_tokens ?? usage?.cache_creation_input_tokens),
  };
}

function extractOpenAIResponsesText(responseJson: unknown): string {
  const response = responseJson as { output_text?: unknown; output?: unknown };
  if (typeof response?.output_text === "string" && response.output_text.trim()) return response.output_text;
  const output = Array.isArray(response?.output) ? response.output : [];
  const parts: string[] = [];
  for (const item of output) {
    const content = (item as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const text = (block as { type?: unknown; text?: unknown })?.text;
      if ((block as { type?: unknown })?.type === "output_text" && typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

function openAIResponsesStatus(responseJson: unknown): string {
  const status = (responseJson as { status?: unknown })?.status;
  return typeof status === "string" ? status : "";
}

function openAIResponsesIncompleteReason(responseJson: unknown): string {
  const reason = (responseJson as { incomplete_details?: { reason?: unknown } | null })?.incomplete_details?.reason;
  return typeof reason === "string" ? reason : "";
}

function hasOpenAIResponsesRefusal(responseJson: unknown): boolean {
  const output = (responseJson as { output?: unknown })?.output;
  if (!Array.isArray(output)) return false;
  for (const item of output) {
    const content = (item as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if ((block as { type?: unknown })?.type !== "refusal") continue;
      return true;
    }
  }
  return false;
}

// 未验证的状态、拒答原文和网关诊断不进入异常正文，避免旁路日志泄露凭据。
function responseFailure(json: unknown, key: string): Error {
  const value = json as { error?: unknown; message?: unknown; response?: { error?: unknown } };
  const error = value?.response?.error ?? value?.error ?? value?.message;
  const message = typeof error === "string" ? error : (error as { message?: unknown })?.message;
  const detail = typeof message === "string" ? redactSecrets(message, key).slice(0, 300) : "";
  return new Error("大模型 Responses 请求失败", { cause: detail });
}

async function readOpenAIResponsesStream(
  res: Response,
  onDelta?: (text: string) => void,
  signal?: AbortSignal,
  apiKey = "",
): Promise<LlmResult> {
  let raw = "";
  let jsonBody: boolean | undefined;
  let fullText = "";
  // output_index / content_index 允许不同输出块交错到达。没有索引的中转按 done 分段。
  let implicitIndex = 0;
  const blocks = new Map<string, { output: number; content: number; delta: string; done?: string }>();
  let sawRefusal = false;
  let sawSse = false;
  let terminalType = "";
  let finalResponse: unknown;
  let usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  const parser = createSseParser((event) => {
    if (!event.data || event.data === "[DONE]") return;
    sawSse = true;
    let json: unknown;
    try {
      json = JSON.parse(event.data);
    } catch {
      throw new Error("大模型 Responses 返回了损坏的流式帧");
    }
    raw = "";
    const frame = json as {
      type?: string; delta?: unknown; text?: unknown; output_index?: number; content_index?: number;
      response?: { status?: string }; error?: unknown;
    };
    const type = frame?.type ?? event.event;
    if (type === "error" || type === "response.failed" || frame?.error || frame?.response?.status === "failed") {
      throw responseFailure(frame, apiKey);
    }
    if (type === "response.output_text.delta" || type === "response.output_text.done") {
      const output = Number.isSafeInteger(frame.output_index) ? frame.output_index! : 0;
      const implicit = frame.output_index == null && frame.content_index == null;
      const content = implicit ? implicitIndex : Number.isSafeInteger(frame.content_index) ? frame.content_index! : 0;
      const key = output + ":" + content;
      const block = blocks.get(key) ?? { output, content, delta: "" };
      blocks.set(key, block);
      if (type === "response.output_text.delta") {
        if (typeof frame.delta === "string" && frame.delta) {
          block.delta += frame.delta;
          onDelta?.(frame.delta);
        }
      } else {
        if (typeof frame.text === "string" && frame.text.trim()) block.done = frame.text;
        if (implicit) implicitIndex++;
      }
    } else if (type === "response.refusal.delta" || type === "response.refusal.done") {
      sawRefusal = true;
    } else if (type === "response.completed" || type === "response.incomplete") {
      if (terminalType && terminalType !== type) {
        throw new Error(`大模型 Responses 返回了冲突终态:${terminalType}/${type}`);
      }
      terminalType ||= type;
      finalResponse = (json as { response?: unknown }).response;
      const responseUsage = (finalResponse as { usage?: unknown } | undefined)?.usage;
      if (responseUsage) usage = readResponseUsage(responseUsage);
      const text = extractOpenAIResponsesText(finalResponse);
      if (text.trim()) fullText = text;
    }
  });

  await readUtf8Stream(res.body!, (text) => {
    if (jsonBody === undefined && text.trimStart()) jsonBody = text.trimStart().startsWith("{");
    if (!sawSse) raw += text;
    if (!jsonBody) parser.push(text);
  }, signal);
  parser.finish();

  if (!sawSse) {
    try {
      const json = JSON.parse(raw);
      finalResponse = (json as { response?: unknown }).response ?? json;
      const status = (finalResponse as { status?: unknown } | undefined)?.status;
      if (status === "completed" || status === "incomplete" || status === "failed") {
        terminalType = `response.${status}`;
      }
      fullText = extractOpenAIResponsesText(finalResponse);
      const responseUsage = (finalResponse as { usage?: unknown } | undefined)?.usage;
      if (responseUsage) usage = readResponseUsage(responseUsage);
    } catch {
      throw new LlmStreamInterruptedError("大模型 Responses 未返回有效响应");
    }
  }

  if (sawSse && !fullText) {
    fullText = [...blocks.values()]
      .sort((a, b) => a.output - b.output || a.content - b.content)
      .map(block => block.done ?? block.delta).join("");
  }
  if (sawRefusal || hasOpenAIResponsesRefusal(finalResponse)) {
    throw new Error("大模型 Responses 拒绝响应");
  }
  if (!terminalType) throw new LlmStreamInterruptedError("大模型 Responses 流意外中断:未收到终态事件");
  if (terminalType === "response.failed") throw responseFailure(finalResponse, apiKey);
  const status = openAIResponsesStatus(finalResponse);
  const serviceTier = reportedServiceTier((finalResponse as { service_tier?: unknown } | null)?.service_tier);
  if (terminalType === "response.completed") {
    if (status && status !== "completed") throw new Error("大模型 Responses 终态不一致");
    return { text: fullText, truncated: false, usage, serviceTier };
  }
  if (status && status !== "incomplete") throw new Error("大模型 Responses 终态不一致");
  const incompleteReason = openAIResponsesIncompleteReason(finalResponse);
  if (incompleteReason !== "max_output_tokens" && incompleteReason !== "max_tokens") {
    throw new Error("大模型 Responses 非正常不完整");
  }
  const truncated = true;
  return { text: truncated ? null : fullText, truncated, usage, serviceTier };
}
