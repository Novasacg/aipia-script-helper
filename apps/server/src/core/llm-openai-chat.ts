import { tokenCount } from "./llm-usage.ts";
import type { AppConfig } from "../config.ts";
import {
  credentialScope,
  compatibleTemperatureOptions,
  DEFAULT_FIRST_CHUNK_REPLY,
  formatFallbackKey,
  isMimoModel,
  isOpenAIChatFormatCompatibilityError,
  openAIProviderOptions,
  promptCacheKeyRejectionKey,
  reportedServiceTier,
  openAIReasoningOptions,
  openAIResponseFormatOptions,
  reasoningEffortRejectionKey,
  selectOpenAIChatOutput,
  shouldReplayFirstChunk,
  startWithPromptCacheKeyFallback,
  startWithReasoningEffortFallback,
} from "./llm-compat.ts";
import { startWithFormatFallback } from "./llm-format-fallback.ts";
import { createSseParser, LlmStreamInterruptedError, readUtf8Stream } from "./llm-stream.ts";
import { createLlmDeadlineSignal, startLlmStream } from "./llm-transport.ts";
import { createTimingTracker } from "./llm-timing.ts";
import type { LlmClient, LlmRequest, LlmResult, LlmUsage } from "./llm-types.ts";

type OpenAIChatFormatMode = "json_object" | "prompt";

/**
 * OpenAI 兼容路线(DeepSeek 等):SSE 流式 + response_format json_object。
 * 推理模型的思考(reasoning_content)不计入 onDelta;usage 来自带 include_usage 的末尾块。
 */
export function createOpenAIChatClient(config: AppConfig): LlmClient {
  const url = `${config.openaiCompatBaseUrl}/chat/completions`;
  return {
    async complete(req, onDelta) {
      const timing = createTimingTracker(onDelta);
      const deadlineSignal = createLlmDeadlineSignal(req.signal);
      const res = await startOpenAIChatWithFormatFallback(url, config, req, deadlineSignal);

      return timing.finish(await readOpenAIChatStream(res, delta => timing.onDelta(delta), deadlineSignal));
    },
  };
}

function buildOpenAIChatBody(
  config: AppConfig,
  req: LlmRequest,
  formatMode: OpenAIChatFormatMode,
  sendEffort = true,
  sendCacheKey = true,
): Record<string, unknown> {
  const replayFirstChunk = shouldReplayFirstChunk(config.model, req) ? req.firstChunkInstruction : null;
  return {
    model: config.model,
    ...openAIProviderOptions(config.openaiCompatBaseUrl, sendEffort ? config.openaiReasoningEffort : null, config.codexUltrafast),
    ...openAIReasoningOptions(config.model),
    ...(sendCacheKey && req.cacheKey ? { prompt_cache_key: req.cacheKey } : {}),
    max_tokens: req.maxOutputTokens ?? 16_000,
    ...compatibleTemperatureOptions(config.model, req.temperature),
    ...(formatMode === "json_object" ? openAIResponseFormatOptions(config.model) : {}),
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: "system", content: `${req.system}\n${req.jsonNote}` },
      { role: "user", content: `${req.context}\n\n${replayFirstChunk || req.instruction}` },
      ...(replayFirstChunk ? [
        { role: "assistant", content: req.firstChunkReply ?? DEFAULT_FIRST_CHUNK_REPLY },
        { role: "user", content: req.instruction },
      ] : []),
    ],
  };
}

async function startOpenAIChatWithFormatFallback(
  url: string,
  config: AppConfig,
  req: LlmRequest,
  signal: AbortSignal,
): Promise<Response> {
  const scope = await credentialScope(config.openaiCompatApiKey);
  const modes: readonly [OpenAIChatFormatMode, ...OpenAIChatFormatMode[]] = isMimoModel(config.model)
    ? ["prompt"]
    : ["json_object", "prompt"];
  const cacheKeyRejection = promptCacheKeyRejectionKey("chat", config.openaiCompatBaseUrl, config.model, scope);
  const effortKey = reasoningEffortRejectionKey(
    "chat",
    config.openaiCompatBaseUrl,
    config.model,
    config.openaiReasoningEffort,
    scope,
  );
  const formatKey = formatFallbackKey("chat", config.openaiCompatBaseUrl, config.model, req.schema, scope);
  return startWithPromptCacheKeyFallback(cacheKeyRejection, Boolean(req.cacheKey), (sendCacheKey) =>
    startWithReasoningEffortFallback(effortKey, (sendEffort) => startWithFormatFallback(modes, (mode) =>
      startLlmStream({
        url,
        responseByteLimit: config.llmResponseByteLimit,
        body: JSON.stringify(buildOpenAIChatBody(config, req, mode, sendEffort, sendCacheKey)),
        headers: {
          authorization: `Bearer ${config.openaiCompatApiKey}`,
          "content-type": "application/json",
        },
        htmlErrorMessage:
          "LLM 接口返回了网页而非数据,Base URL 可能填错(应指向 API 地址,通常以 /v1 结尾,如 https://api.xxx.com/v1)",
        signal,
      }),
    isOpenAIChatFormatCompatibilityError, formatKey)));
}

function consumeOpenAIChatSsePayload(
  payload: string,
  state: {
    fullText: string;
    reasoningText: string;
    finishReason: string;
    serviceTier?: string;
    usage: LlmUsage;
  },
  onDelta?: (text: string) => void,
): void {
  const trimmed = payload.trim();
  if (trimmed === "[DONE]") return;
  let json;
  try {
    json = JSON.parse(trimmed);
  } catch {
    throw new Error("大模型 Chat 返回了损坏的流式帧");
  }
  if (json?.error) throw new Error("大模型 Chat 返回错误");
  state.serviceTier = reportedServiceTier(json.service_tier) ?? state.serviceTier;
  const choice = json.choices?.[0];
  const delta = choice?.delta?.content;
  if (typeof delta === "string" && delta) {
    state.fullText += delta;
    onDelta?.(delta);
  }
  const reasoningDelta = choice?.delta?.reasoning_content;
  if (typeof reasoningDelta === "string" && reasoningDelta) state.reasoningText += reasoningDelta;
  if (typeof choice?.finish_reason === "string" && choice.finish_reason.trim()) {
    const reason = choice.finish_reason.trim().toLowerCase();
    if (state.finishReason && state.finishReason !== reason) {
      throw new Error(`大模型 Chat 返回了冲突终态:${state.finishReason}/${reason}`);
    }
    state.finishReason ||= reason;
    if (!["stop", "length", "max_tokens", "max_output_tokens"].includes(reason)) {
      throw new Error(`大模型 Chat 非正常结束:${reason}`);
    }
  }
  if (json.usage) {
    state.usage = {
      inputTokens: tokenCount(json.usage.prompt_tokens),
      outputTokens: tokenCount(json.usage.completion_tokens),
      cacheReadTokens: tokenCount(json.usage.prompt_cache_hit_tokens ?? json.usage.prompt_tokens_details?.cached_tokens),
      cacheWriteTokens: tokenCount(json.usage.prompt_tokens_details?.cache_write_tokens ?? json.usage.prompt_cache_creation_tokens),
    };
  }
}

async function readOpenAIChatStream(
  res: Response,
  onDelta?: (text: string) => void,
  signal?: AbortSignal,
): Promise<LlmResult> {
  const state = {
    fullText: "",
    reasoningText: "",
    finishReason: "",
    serviceTier: undefined as string | undefined,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } satisfies LlmUsage,
  };

  const parser = createSseParser((event) => {
    if (event.data) consumeOpenAIChatSsePayload(event.data, state, onDelta);
  });
  await readUtf8Stream(res.body!, parser.push, signal);
  parser.finish();

  const truncated = ["length", "max_tokens", "max_output_tokens"].includes(state.finishReason);
  if (!state.finishReason) throw new LlmStreamInterruptedError("大模型 Chat 流意外中断:未收到结束原因");
  if (!truncated && state.finishReason !== "stop") {
    throw new Error(`大模型 Chat 非正常结束:${state.finishReason}`);
  }
  return {
    text: truncated ? null : selectOpenAIChatOutput(state.fullText, state.reasoningText),
    truncated,
    usage: state.usage,
    serviceTier: state.serviceTier,
  };
}
