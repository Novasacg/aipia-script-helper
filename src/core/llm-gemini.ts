import type { AppConfig } from "../config.ts";
import { compatibleTemperatureOptions, isGeminiFormatCompatibilityError } from "./llm-compat.ts";
import { startWithFormatFallback } from "./llm-format-fallback.ts";
import { createSseParser, LlmStreamInterruptedError, readUtf8Stream, throwIfAborted } from "./llm-stream.ts";
import { createLlmDeadlineSignal, startLlmStream } from "./llm-transport.ts";
import { createTimingTracker } from "./llm-timing.ts";
import type { LlmClient, LlmRequest, LlmResult, LlmUsage } from "./llm-types.ts";

type GeminiFormatMode = "schema" | "json" | "prompt";

/**
 * Gemini API 路线:Google 原生 generateContent 结构。
 * 部分中转不完整支持 responseSchema,因此按 schema -> JSON mime -> prompt 逐级回退。
 */
export function createGeminiCompatClient(config: AppConfig): LlmClient {
  const model = config.model.startsWith("models/") ? config.model : `models/${config.model}`;
  const url = `${config.openaiCompatBaseUrl}/${model}:streamGenerateContent?alt=sse`;
  return {
    async complete(req, onDelta) {
      const timing = createTimingTracker(onDelta);
      const deadlineSignal = createLlmDeadlineSignal(req.signal);
      const res = await startGeminiWithFormatFallback(url, config, req, deadlineSignal);
      return timing.finish(await readGeminiStream(res, timing.onDelta, deadlineSignal));
    },
  };
}

function buildGeminiBody(config: AppConfig, req: LlmRequest, formatMode: GeminiFormatMode): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: req.maxOutputTokens ?? 16_000,
    ...compatibleTemperatureOptions(config.model, req.temperature),
  };
  if (formatMode !== "prompt") generationConfig.responseMimeType = "application/json";
  if (formatMode === "schema") generationConfig.responseSchema = req.schema;
  return {
    systemInstruction: { parts: [{ text: `${req.system}\n${req.jsonNote}` }] },
    contents: [
      {
        role: "user",
        parts: [{ text: `${req.context}\n\n${req.instruction}` }],
      },
    ],
    generationConfig,
  };
}

async function startGeminiWithFormatFallback(
  url: string,
  config: AppConfig,
  req: LlmRequest,
  signal: AbortSignal,
): Promise<Response> {
  const modes = ["schema", "json", "prompt"] as const;
  return startWithFormatFallback(modes, (mode) =>
    startLlmStream({
      url,
      body: JSON.stringify(buildGeminiBody(config, req, mode)),
      headers: {
        authorization: `Bearer ${config.openaiCompatApiKey}`,
        "content-type": "application/json",
        "x-goog-api-key": config.openaiCompatApiKey,
      },
      htmlErrorMessage:
        "LLM 接口返回了网页而非数据,Base URL 可能填错(Gemini 格式通常以 /v1beta 结尾)",
      signal,
    }),
  isGeminiFormatCompatibilityError);
}

function readGeminiUsage(usageJson: unknown): LlmUsage {
  const usage = usageJson as {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
  };
  return {
    inputTokens: usage?.promptTokenCount ?? 0,
    outputTokens: usage?.candidatesTokenCount ?? 0,
    cacheReadTokens: usage?.cachedContentTokenCount ?? 0,
    cacheWriteTokens: 0,
  };
}

function extractGeminiText(json: unknown): string {
  const candidates = (json as { candidates?: unknown })?.candidates;
  const first = Array.isArray(candidates) ? candidates[0] : undefined;
  const parts = (first as { content?: { parts?: unknown } } | undefined)?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => {
      const value = part as { text?: unknown; thought?: unknown };
      return value.thought === true ? undefined : value.text;
    })
    .filter((text): text is string => typeof text === "string")
    .join("");
}

function geminiBlockReason(json: unknown): string {
  const reason = (json as { promptFeedback?: { blockReason?: unknown } })?.promptFeedback?.blockReason;
  if (typeof reason !== "string" || !reason || reason === "BLOCK_REASON_UNSPECIFIED") return "";
  return reason;
}

function geminiFinishReason(json: unknown): string {
  const candidates = (json as { candidates?: unknown })?.candidates;
  const first = Array.isArray(candidates) ? candidates[0] : undefined;
  const reason = (first as { finishReason?: unknown } | undefined)?.finishReason;
  return typeof reason === "string" ? reason.trim().toUpperCase() : "";
}

function assertGeminiTerminal(reason: string): boolean {
  if (!reason) throw new LlmStreamInterruptedError("大模型 Gemini 流意外中断:未收到结束原因");
  if (reason === "MAX_TOKENS") return true;
  if (reason !== "STOP") throw new Error(`大模型 Gemini 非正常结束:${reason}`);
  return false;
}

async function readGeminiResponse(res: Response): Promise<LlmResult> {
  const json = await res.json();
  const blockReason = geminiBlockReason(json);
  if (blockReason) throw new Error(`大模型 Gemini 拒绝请求:${blockReason}`);
  const finishReason = geminiFinishReason(json);
  const usage = readGeminiUsage((json as { usageMetadata?: unknown })?.usageMetadata);
  const text = extractGeminiText(json);
  const truncated = assertGeminiTerminal(finishReason);
  return { text: truncated ? null : text, truncated, usage };
}

async function readGeminiStream(
  res: Response,
  onDelta?: (text: string) => void,
  signal?: AbortSignal,
): Promise<LlmResult> {
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.includes("text/event-stream")) {
    throwIfAborted(signal);
    const result = await readGeminiResponse(res);
    throwIfAborted(signal);
    if (result.text) onDelta?.(result.text);
    return result;
  }

  let fullText = "";
  let finishReason = "";
  let usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  const parser = createSseParser((event) => {
    if (!event.data || event.data === "[DONE]") return;
    let json: unknown;
    try {
      json = JSON.parse(event.data);
    } catch {
      throw new Error("大模型 Gemini 返回了损坏的流式帧");
    }
    if ((json as { error?: unknown })?.error) throw new Error("大模型 Gemini 返回错误");
    const blockReason = geminiBlockReason(json);
    if (blockReason) throw new Error(`大模型 Gemini 拒绝请求:${blockReason}`);
    const reason = geminiFinishReason(json);
    if (reason && reason !== "STOP" && reason !== "MAX_TOKENS") {
      throw new Error(`大模型 Gemini 非正常结束:${reason}`);
    }
    const delta = extractGeminiText(json);
    if (delta) {
      fullText += delta;
      onDelta?.(delta);
    }
    if (reason) {
      if (finishReason && finishReason !== reason) {
        throw new Error(`大模型 Gemini 返回了冲突终态:${finishReason}/${reason}`);
      }
      finishReason ||= reason;
    }
    const chunkUsage = (json as { usageMetadata?: unknown })?.usageMetadata;
    if (chunkUsage) usage = readGeminiUsage(chunkUsage);
  });

  await readUtf8Stream(res.body!, parser.push, signal);
  parser.finish();

  const truncated = assertGeminiTerminal(finishReason);
  return { text: truncated ? null : fullText, truncated, usage };
}
