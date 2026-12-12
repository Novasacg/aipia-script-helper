import { tokenCount } from "./llm-usage.ts";
import type { AppConfig } from "../config.ts";
import {
  credentialScope,
  compatibleTemperatureOptions, formatFallbackKey, geminiAuthHeaders, geminiThinkingLevel, isGeminiCachedContentError,
  isGeminiFormatCompatibilityError, isGeminiThinkingCompatibilityError, reasoningEffortRejectionKey,
  startWithReasoningEffortFallback,
} from "./llm-compat.ts";
import { startWithFormatFallback } from "./llm-format-fallback.ts";
import { createSseParser, LlmResponseLimitError, LlmStreamInterruptedError, readUtf8Stream, throwIfAborted } from "./llm-stream.ts";
import { createLlmDeadlineSignal, limitResponseBody, startLlmStream } from "./llm-transport.ts";
import { createTimingTracker } from "./llm-timing.ts";
import type { LlmClient, LlmContextCache, LlmContextCacheRequest, LlmRequest, LlmResult, LlmUsage } from "./llm-types.ts";

type GeminiFormatMode = "schema" | "json" | "prompt";

const GEMINI_EXPLICIT_CACHE_MIN_CHARS = 4_000;
const GEMINI_EXPLICIT_CACHE_CREATE_TIMEOUT_MS = 12_000;
const GEMINI_EXPLICIT_CACHE_DELETE_TIMEOUT_MS = 5_000;
const MAX_UNSUPPORTED_EXPLICIT_CACHE = 200;
const unsupportedGeminiExplicitCache = new Map<string, number>();
const expiredGeminiContextCaches = new Map<string, number>();

function unavailable(memory: Map<string, number>, key: string): boolean {
  if ((memory.get(key) ?? 0) > Date.now()) return true;
  memory.delete(key);
  return false;
}

function rememberUnavailable(memory: Map<string, number>, key: string): void {
  memory.delete(key);
  if (memory.size >= MAX_UNSUPPORTED_EXPLICIT_CACHE) memory.delete(memory.keys().next().value!);
  memory.set(key, Date.now() + 6 * 60 * 60_000);
}

/** 仅供测试复位 Gemini 显式缓存支持状态记忆。 */
export function resetGeminiExplicitCacheSupport(): void {
  unsupportedGeminiExplicitCache.clear();
  expiredGeminiContextCaches.clear();
}

function explicitCacheSupportKey(baseUrl: string, model: string): string {
  return `${baseUrl}|${model}`;
}

function isExplicitCachePermanentUnsupported(status: number, body: string): boolean {
  if (status === 404 || status === 405 || status === 501) return true;
  if (status !== 400 && status !== 422) return false;
  // 短文本触发的最小 token 门槛不是模型不支持,不拉黑模型
  if (/too small|min_total_token_count|minimum|token count|at least/i.test(body)) return false;
  return /not supported|unsupported|unimplemented|does not support|cannot be cached|explicit caching/i.test(body);
}

/**
 * Gemini API 路线:Google 原生 generateContent 结构。
 * 部分中转不完整支持 responseSchema,因此按 schema -> JSON mime -> prompt 逐级回退。
 * 多块复用同一前缀时尝试建立显式 cachedContents;不支持(如 Gemini 4 / 中转)则记住并回落隐式缓存。
 */
export function createGeminiCompatClient(config: AppConfig): LlmClient {
  const model = config.model.startsWith("models/") ? config.model : `models/${config.model}`;
  const url = `${config.openaiCompatBaseUrl}/${model}:streamGenerateContent?alt=sse`;
  return {
    async complete(req, onDelta) {
      const timing = createTimingTracker(onDelta);
      const deadlineSignal = createLlmDeadlineSignal(req.signal);
      const res = await startGeminiWithFormatFallback(url, config, req, deadlineSignal);
      return timing.finish(await readGeminiStream(res, delta => timing.onDelta(delta), deadlineSignal));
    },
    async createContextCache(cacheReq) {
      return createGeminiContextCache(config, model, cacheReq);
    },
  };
}

async function createGeminiContextCache(
  config: AppConfig,
  model: string,
  req: LlmContextCacheRequest,
): Promise<LlmContextCache | null> {
  if (!req.context) return null;
  if (req.system.length + req.jsonNote.length + req.context.length < GEMINI_EXPLICIT_CACHE_MIN_CHARS) {
    return null;
  }
  const supportKey = explicitCacheSupportKey(config.openaiCompatBaseUrl, model) + "|" + await credentialScope(config.openaiCompatApiKey);
  if (unavailable(unsupportedGeminiExplicitCache, supportKey)) return null;

  throwIfAborted(req.signal);
  const url = `${config.openaiCompatBaseUrl}/cachedContents`;
  const ttlSeconds = Math.max(60, Math.min(3_600, Math.floor(req.ttlSeconds ?? 600)));
  const signal = createLlmDeadlineSignal(req.signal, GEMINI_EXPLICIT_CACHE_CREATE_TIMEOUT_MS);
  const headers = {
    ...geminiAuthHeaders(url, config.openaiCompatApiKey),
    "content-type": "application/json",
  };
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      redirect: "error",
      signal,
      body: JSON.stringify({
        model,
        systemInstruction: { parts: [{ text: `${req.system}\n${req.jsonNote}` }] },
        contents: [{ role: "user", parts: [{ text: req.context }] }],
        ttl: `${ttlSeconds}s`,
      }),
    });
    res = limitResponseBody(res, res.ok ? 1024 * 1024 : 4096, signal);
  } catch (error) {
    throwIfAborted(req.signal);
    if (error instanceof LlmResponseLimitError) throw error;
    return null;
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throwIfAborted(req.signal);
    if (isExplicitCachePermanentUnsupported(res.status, body)) {
      rememberUnavailable(unsupportedGeminiExplicitCache, supportKey);
    }
    return null;
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch (error) {
    throwIfAborted(req.signal);
    if (error instanceof LlmResponseLimitError) throw error;
    return null;
  }
  const name = typeof (json as { name?: unknown })?.name === "string"
    ? (json as { name: string }).name.trim()
    : "";
  if (!name) return null;

  const deletePath = name.startsWith("/") ? name.slice(1) : name;
  const deleteUrl = `${config.openaiCompatBaseUrl}/${deletePath}`;
  let released = false;
  return {
    name,
    async release() {
      if (released) return;
      released = true;
      try {
        const deleted = await fetch(deleteUrl, {
          method: "DELETE",
          headers: geminiAuthHeaders(deleteUrl, config.openaiCompatApiKey),
          redirect: "error",
          signal: AbortSignal.timeout(GEMINI_EXPLICIT_CACHE_DELETE_TIMEOUT_MS),
        });
        void deleted.body?.cancel().catch(() => {});
      } catch {
        // 清理失败交由远端 TTL 自动过期,不影响主流程。
      }
    },
  };
}

function buildGeminiBody(
  config: AppConfig,
  req: LlmRequest,
  formatMode: GeminiFormatMode,
  thinkingLevel: string | null,
  cachedContentName: string | null = null,
): Record<string, unknown> {
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: req.maxOutputTokens ?? 16_000,
    ...compatibleTemperatureOptions(config.model, req.temperature),
  };
  if (thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel };
  if (formatMode !== "prompt") generationConfig.responseMimeType = "application/json";
  if (formatMode === "schema") generationConfig.responseSchema = req.schema;
  if (cachedContentName) {
    return {
      cachedContent: cachedContentName,
      contents: [
        {
          role: "user",
          parts: [{ text: req.instruction }],
        },
      ],
      generationConfig,
    };
  }
  const userParts = req.context
    ? [{ text: req.context }, { text: req.instruction }]
    : [{ text: req.instruction }];
  return {
    systemInstruction: { parts: [{ text: `${req.system}\n${req.jsonNote}` }] },
    contents: [
      {
        role: "user",
        parts: userParts,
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
  const scope = await credentialScope(config.openaiCompatApiKey);
  const modes = ["schema", "json", "prompt"] as const;
  const level = geminiThinkingLevel(config.openaiReasoningEffort);
  const key = reasoningEffortRejectionKey("gemini", config.openaiCompatBaseUrl, config.model, level, scope);
  const formatKey = formatFallbackKey("gemini", config.openaiCompatBaseUrl, config.model, req.schema, scope);
  const start = (cachedContentName: string | null) =>
    startWithFormatFallback(modes, (mode) => startWithReasoningEffortFallback(key, (sendEffort) =>
      startLlmStream({
        url,
        responseByteLimit: config.llmResponseByteLimit,
        body: JSON.stringify(buildGeminiBody(config, req, mode, sendEffort ? level : null, cachedContentName)),
        headers: {
          ...geminiAuthHeaders(url, config.openaiCompatApiKey),
          "content-type": "application/json",
        },
        htmlErrorMessage:
          "LLM 接口返回了网页而非数据,Base URL 可能填错(Gemini 格式通常以 /v1beta 结尾)",
        signal,
      }), isGeminiThinkingCompatibilityError),
    isGeminiFormatCompatibilityError, formatKey);

  const expiredKey = req.contextCacheName ? scope + "|" + `${config.openaiCompatBaseUrl}|${req.contextCacheName}` : "";
  if (!req.contextCacheName || unavailable(expiredGeminiContextCaches, expiredKey)) return start(null);
  try {
    return await start(req.contextCacheName);
  } catch (error) {
    // 显式缓存在长本中途过期或被拒绝时,按端点+资源名记下失效状态让同作业后续块直接内联,避免每块反复撞 400/404。
    if (!isGeminiCachedContentError(error)) throw error;
    rememberUnavailable(expiredGeminiContextCaches, expiredKey);
    return start(null);
  }
}

function readGeminiUsage(usageJson: unknown): LlmUsage {
  const usage = usageJson as {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
  return {
    inputTokens: tokenCount(usage?.promptTokenCount),
    outputTokens: Math.min(Number.MAX_SAFE_INTEGER, tokenCount(usage?.candidatesTokenCount) + tokenCount(usage?.thoughtsTokenCount)),
    cacheReadTokens: tokenCount(usage?.cachedContentTokenCount),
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
