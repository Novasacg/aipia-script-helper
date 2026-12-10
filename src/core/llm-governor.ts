import type { LlmClient } from "./llm-types.ts";

export const DEFAULT_LLM_MAX_CONCURRENCY = 6;

interface QueuedCall {
  signal?: AbortSignal;
  start: () => void;
  reject: (reason?: unknown) => void;
  onAbort?: () => void;
}

export interface LlmGovernorSnapshot {
  limit: number;
  active: number;
  queued: number;
}

function positiveLimit(value: number | undefined): number {
  return Number.isFinite(value) && value !== undefined && value >= 1
    ? Math.floor(value)
    : DEFAULT_LLM_MAX_CONCURRENCY;
}

/** FIFO 进程内并发闸门；排队期间可用调用方的 AbortSignal 立即取消。 */
export class LlmConcurrencyGovernor {
  readonly #queue: QueuedCall[] = [];
  #limit: number;
  #active = 0;
  #drainScheduled = false;

  constructor(limit = DEFAULT_LLM_MAX_CONCURRENCY) {
    this.#limit = positiveLimit(limit);
  }

  setLimit(limit: number | undefined): void {
    this.#limit = positiveLimit(limit);
    if (this.#queue.length > 0) this.#scheduleDrain();
  }

  snapshot(): LlmGovernorSnapshot {
    return { limit: this.#limit, active: this.#active, queued: this.#queue.length };
  }

  run<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);

    return new Promise<T>((resolve, reject) => {
      const entry: QueuedCall = {
        signal,
        reject,
        start: () => {
          if (signal && entry.onAbort) signal.removeEventListener("abort", entry.onAbort);
          this.#active += 1;
          let pending: Promise<T>;
          try {
            pending = operation();
          } catch (error) {
            reject(error);
            this.#release();
            return;
          }
          void Promise.resolve(pending).then(
            (value) => {
              resolve(value);
              this.#release();
            },
            (error) => {
              reject(error);
              this.#release();
            },
          );
        },
      };

      if (signal) {
        entry.onAbort = () => {
          const index = this.#queue.indexOf(entry);
          if (index < 0) return;
          this.#queue.splice(index, 1);
          if (entry.onAbort) signal.removeEventListener("abort", entry.onAbort);
          reject(signal.reason);
          this.#scheduleDrain();
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      this.#queue.push(entry);
      if (!this.#drainScheduled) this.#drain();
    });
  }

  #release(): void {
    this.#active -= 1;
    this.#scheduleDrain();
  }

  #scheduleDrain(): void {
    if (this.#drainScheduled) return;
    this.#drainScheduled = true;
    queueMicrotask(() => {
      this.#drainScheduled = false;
      this.#drain();
    });
  }

  #drain(): void {
    while (this.#active < this.#limit) {
      const entry = this.#queue.shift();
      if (!entry) return;
      if (entry.signal?.aborted) {
        if (entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);
        entry.reject(entry.signal.reason);
        continue;
      }
      entry.start();
    }
  }
}

const processGovernor = new LlmConcurrencyGovernor();

/** 所有 createLlmClient 产生的客户端共享同一个进程级上限。 */
export function governLlmClient(client: LlmClient, limit?: number): LlmClient {
  if (limit !== undefined) processGovernor.setLimit(limit);
  return {
    complete(req, onDelta) {
      return processGovernor.run(req.signal, () => client.complete(req, onDelta));
    },
    ...(client.createContextCache
      ? {
          createContextCache(req) {
            return client.createContextCache!(req);
          },
        }
      : {}),
  };
}
