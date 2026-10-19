export const LLM_REQUEST_TIMEOUT_MS = 280_000;
export const LLM_ERROR_BODY_LIMIT_BYTES = 4 * 1024;

const DEFAULT_RETRY_DELAYS_MS = [2_000, 8_000] as const;

export interface LlmTransportRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
  htmlErrorMessage: string;
  /** 整个 complete 共用的 deadline signal，由调用方只创建一次。 */
  signal?: AbortSignal;
}

export interface LlmTransportPolicy {
  /** 仅供传输策略与快速单测覆盖；生产默认为 2s / 8s。 */
  retryDelaysMs?: readonly number[];
  /** 错误响应最多读取的字节数。 */
  maxErrorBodyBytes?: number;
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("LLM 请求已取消");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (
    error.name === "AbortError" ||
    error.name === "TimeoutError" ||
    /aborted|取消|中断|timeout/i.test(error.message)
  );
}

function isTerminalTransportError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("LLM ");
}

/** 外部取消 + 一次 complete 的总超时；不得在每次 retry 里重建。 */
export function createLlmDeadlineSignal(
  external?: AbortSignal,
  timeoutMs = LLM_REQUEST_TIMEOUT_MS,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([external, timeout]);

  const controller = new AbortController();
  const forwardExternal = () => controller.abort(external.reason);
  const forwardTimeout = () => controller.abort(timeout.reason);
  const cleanup = () => {
    external.removeEventListener("abort", forwardExternal);
    timeout.removeEventListener("abort", forwardTimeout);
  };
  controller.signal.addEventListener("abort", cleanup, { once: true });
  external.addEventListener("abort", forwardExternal, { once: true });
  timeout.addEventListener("abort", forwardTimeout, { once: true });
  if (external.aborted) forwardExternal();
  else if (timeout.aborted) forwardTimeout();
  return controller.signal;
}

async function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal ? abortReason(signal) : new Error("LLM 请求已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, milliseconds));
  });
}

function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  if (!body) return;
  try {
    void body.cancel().catch(() => {});
  } catch {
    // 取消失败不能覆盖权威错误。
  }
}

function declaredLengthExceeds(headers: Headers, limit: number): boolean {
  const value = headers.get("content-length")?.trim();
  return Boolean(value && /^\d+$/.test(value) && BigInt(value) > BigInt(limit));
}

async function readErrorBodyWithinLimit(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  if (declaredLengthExceeds(response.headers, limit)) {
    cancelBody(response.body);
    return "[上游错误正文过大]";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      if (!value?.byteLength) continue;
      const remaining = limit - total;
      const kept = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(kept);
      total += kept.byteLength;
      if (value.byteLength >= remaining) break;
    }
  } finally {
    if (!complete) {
      try {
        void reader.cancel().catch(() => {});
      } catch {
        // 保留原始 HTTP / 读取错误。
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // 清理失败不能覆盖权威 HTTP / 读取错误。
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function secretHeaderValues(headers: Record<string, string>): string[] {
  const normalized = new Headers(headers);
  const values = new Set<string>();
  for (const name of ["authorization", "x-goog-api-key", "x-api-key"]) {
    const value = normalized.get(name)?.trim();
    if (!value) continue;
    values.add(value);
    const bearer = value.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (bearer) values.add(bearer);
  }
  return [...values].sort((left, right) => right.length - left.length);
}

function redactSecrets(text: string, headers: Record<string, string>): string {
  let safe = text;
  for (const secret of secretHeaderValues(headers)) safe = safe.replaceAll(secret, "[REDACTED]");
  return safe;
}

/** OpenAI Chat / Responses / Gemini 共用的连接、重试与错误体边界。 */
export async function startLlmStream(
  request: LlmTransportRequest,
  policy: LlmTransportPolicy = {},
): Promise<Response> {
  const retryDelays = policy.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const errorBodyLimit = Math.max(1, Math.floor(
    policy.maxErrorBodyBytes ?? LLM_ERROR_BODY_LIMIT_BYTES,
  ));

  for (let attempt = 0; ; attempt++) {
    throwIfAborted(request.signal);
    let response: Response;
    try {
      response = await fetch(request.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        redirect: "error",
        signal: request.signal,
      });
    } catch (error) {
      if (
        request.signal?.aborted ||
        isAbortLike(error) ||
        isTerminalTransportError(error) ||
        attempt >= retryDelays.length
      ) throw error;
      await abortableDelay(retryDelays[attempt]!, request.signal);
      continue;
    }

    if (response.ok && response.body) {
      if ((response.headers.get("content-type") ?? "").includes("text/html")) {
        cancelBody(response.body);
        throw new Error(request.htmlErrorMessage);
      }
      return response;
    }

    if ((response.status === 429 || response.status >= 500) && attempt < retryDelays.length) {
      // 还有重试机会时不等待可能无尽的错误正文；先释放连接再退避。
      cancelBody(response.body);
      await abortableDelay(retryDelays[attempt]!, request.signal);
      continue;
    }

    let detail: string;
    try {
      detail = await readErrorBodyWithinLimit(response, errorBodyLimit);
    } catch (error) {
      if (
        request.signal?.aborted ||
        isAbortLike(error) ||
        isTerminalTransportError(error) ||
        attempt >= retryDelays.length
      ) throw error;
      await abortableDelay(retryDelays[attempt]!, request.signal);
      continue;
    }
    detail = redactSecrets(detail, request.headers).slice(0, 300);

    throw new Error(`LLM HTTP ${response.status}: ${detail}`);
  }
}
