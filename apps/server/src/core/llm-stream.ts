/** 连接已建立后的断流；与拒绝、协议冲突等不可重试错误区分。 */
export class LlmStreamInterruptedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LlmStreamInterruptedError";
  }
}

export function isRetryableLlmReadError(error: unknown): boolean {
  return error instanceof LlmStreamInterruptedError ||
    (error instanceof Error && error.name === "TimeoutError");
}

export const LLM_RESPONSE_LIMIT = 16 * 1024 * 1024;
export const SSE_EVENT_LIMIT = 8 * 1024 * 1024;
export class LlmResponseLimitError extends Error {
  constructor(part = "响应正文") {
    super("LLM " + part + "过大");
    this.name = "LlmResponseLimitError";
  }
}

export type SseEvent = { event: string; data: string };
export function createSseParser(onEvent: (event: SseEvent) => void, limit = SSE_EVENT_LIMIT): {
  push: (chunk: string) => void;
  finish(): void;
} {
  let line = "";
  let lineBytes = 0;
  let eventBytes = 0;
  let afterCR = false;
  let eventName = "";
  let data = "";
  let hasData = false;
  const encoder = new TextEncoder();

  const flush = () => {
    if (hasData) onEvent({ event: eventName, data });
    eventName = data = "";
    hasData = false;
    eventBytes = 0;
  };
  const append = (part: string) => {
    if (!part) return;
    const bytes = encoder.encode(part).byteLength;
    lineBytes += bytes;
    eventBytes += bytes;
    if (lineBytes > limit) throw new LlmResponseLimitError("SSE 单行");
    if (eventBytes > limit) throw new LlmResponseLimitError("SSE 事件");
    line += part;
  };
  const finishLine = () => {
    const raw = line;
    line = "";
    lineBytes = 0;
    if (!raw) return flush();
    const colon = raw.indexOf(":");
    const field = colon < 0 ? raw : raw.slice(0, colon);
    const value = colon < 0 ? "" : raw.slice(colon + (raw[colon + 1] === " " ? 2 : 1));
    if (field === "event") eventName = value;
    if (field === "data") {
      data += (hasData ? "\n" : "") + value;
      hasData = true;
    }
  };
  return {
    push(chunk) {
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        if (afterCR) {
          afterCR = false;
          if (ch === "\n") {
            start = i + 1;
            continue;
          }
        }
        if (ch !== "\r" && ch !== "\n") continue;
        append(chunk.slice(start, i));
        finishLine();
        afterCR = ch === "\r";
        start = i + 1;
      }
      append(chunk.slice(start));
    },
    finish() {
      if (line) finishLine();
      flush();
    },
  };
}

type ReadPromise = ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>;

export async function readUtf8Stream(
  body: ReadableStream<Uint8Array>,
  onText: (text: string) => void,
  signal?: AbortSignal,
  limit = LLM_RESPONSE_LIMIT,
): Promise<void> {
  let bytes = 0;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let naturalEof = false;
  try {
    for (;;) {
      throwIfAborted(signal);
      const pending = reader.read();
      const { done, value } = await waitForRead(pending, signal).catch((error: unknown) => {
        // 显式取消与请求 deadline 必须保留原始原因；仅包装上游读取失败。
        throwIfAborted(signal);
        if (error instanceof LlmResponseLimitError) throw error;
        throw new LlmStreamInterruptedError("大模型流读取中断", { cause: error });
      });
      // read 与 abort 同时完成时以取消为准，不得误判为自然 EOF。
      throwIfAborted(signal);
      if (done) {
        naturalEof = true;
        break;
      }
      bytes += value.byteLength;
      if (bytes > limit) throw new LlmResponseLimitError();
      onText(decoder.decode(value, { stream: true }));
    }
  } finally {
    releaseStreamReader(reader, naturalEof);
  }
  const tail = decoder.decode();
  if (tail) onText(tail);
}

function waitForRead(pending: ReadPromise, signal?: AbortSignal): ReadPromise {
  if (!signal) return pending;
  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  // Promise.race 会给迟到的 read rejection 保留 handler，避免 unhandled rejection。
  return Promise.race([pending, aborted]).finally(() => {
    signal.removeEventListener("abort", onAbort);
  });
}

function releaseStreamReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  naturalEof: boolean,
): void {
  if (!naturalEof) {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      // 连接可能已断开；清理失败不能覆盖原始协议错误。
    }
  }
  try {
    reader.releaseLock();
  } catch {
    // 同上：保留原始终态。
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw abortReason(signal);
}

function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return Object.assign(new Error("LLM 请求已取消"), { name: "AbortError" });
}
