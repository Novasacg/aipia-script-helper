import type { LlmClient } from "./llm-types.ts";

export const DEFAULT_LLM_MAX_CONCURRENCY = 6;

interface QueuedCall {
  slot: number;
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
  #queue: (QueuedCall | undefined)[] = [];
  #head = 0;
  #queued = 0;
  #limit: number;
  #active = 0;
  #drainScheduled = false;

  constructor(limit = DEFAULT_LLM_MAX_CONCURRENCY) {
    this.#limit = positiveLimit(limit);
  }

  setLimit(limit: number | undefined): void {
    this.#limit = positiveLimit(limit);
    if (this.#queued > 0) this.#scheduleDrain();
  }

  snapshot(): LlmGovernorSnapshot {
    return { limit: this.#limit, active: this.#active, queued: this.#queued };
  }

  run<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);

    return new Promise<T>((resolve, reject) => {
      const entry: QueuedCall = {
        slot: this.#queue.length,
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
          if (this.#queue[entry.slot] !== entry) return;
          this.#queue[entry.slot] = undefined;
          this.#queued--;
          if (entry.onAbort) signal.removeEventListener("abort", entry.onAbort);
          reject(signal.reason);
          this.#scheduleDrain();
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      this.#queue.push(entry);
      this.#queued++;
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
    while (this.#active < this.#limit && this.#head < this.#queue.length) {
      const entry = this.#queue[this.#head];
      this.#queue[this.#head++] = undefined;
      if (!entry) continue;
      this.#queued--;
      if (entry.signal?.aborted) {
        if (entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);
        entry.reject(entry.signal.reason);
        continue;
      }
      entry.start();
    }
    if (!this.#queued || (this.#queue.length > 256 && this.#queued * 2 < this.#queue.length)) {
      this.#queue = this.#queued ? this.#queue.filter(Boolean) : [];
      this.#head = 0;
      this.#queue.forEach((entry, index) => { entry!.slot = index; });
    }
  }
}

const processGovernor = new LlmConcurrencyGovernor();

export function llmGovernorSnapshot(): LlmGovernorSnapshot {
  return processGovernor.snapshot();
}

/** 所有 createLlmClient 产生的客户端共享同一个进程级上限。 */
export function governLlmClient(client: LlmClient, limit?: number): LlmClient {
  if (limit !== undefined) processGovernor.setLimit(limit);
  return {
    complete(req, onDelta) {
      const queuedAt = Date.now();
      return processGovernor.run(req.signal, async () => {
        const queueMs = Math.max(0, Date.now() - queuedAt);
        const result = await client.complete(req, onDelta);
        return result.timing ? { ...result, timing: { ...result.timing, queueMs } } : result;
      });
    },
    ...(client.createContextCache
      ? {
          createContextCache(req) {
            return processGovernor.run(req.signal, () => client.createContextCache!(req));
          },
        }
      : {}),
  };
}
