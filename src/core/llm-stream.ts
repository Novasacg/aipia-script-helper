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

export type SseEvent = { event: string; data: string };
export function createSseParser(onEvent: (event: SseEvent) => void): {
  push(chunk: string): void;
  finish(): void;
} {
  let buf = "";
  let eventName = "";
  let dataLines: string[] = [];

  const flush = () => {
    if (!eventName && dataLines.length === 0) return;
    onEvent({ event: eventName, data: dataLines.join("\n") });
    eventName = "";
    dataLines = [];
  };

  const pushLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      flush();
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("event:")) eventName = line.slice(6).trim();
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  };

  return {
    push(chunk: string) {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        pushLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    },
    finish() {
      if (buf) pushLine(buf);
      buf = "";
      flush();
    },
  };
}

type ReadPromise = ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>;

export async function readUtf8Stream(
  body: ReadableStream<Uint8Array>,
  onText: (text: string) => void,
  signal?: AbortSignal,
): Promise<void> {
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
        throw new LlmStreamInterruptedError("大模型流读取中断", { cause: error });
      });
      // read 与 abort 同时完成时以取消为准，不得误判为自然 EOF。
      throwIfAborted(signal);
      if (done) {
        naturalEof = true;
        break;
      }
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
