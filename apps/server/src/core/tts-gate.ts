import type { AppConfig } from "../config.ts";
import { voiceListKeyHash, fetchTtsConcurrencyLimit, TtsBusyError, TtsUpstreamError, type SpeechTake } from "./tts.ts";

/**
 * Breeze 按套餐限制同时合成的路数(免费 2、Starter 4、Creator 8…),超了回 429 GENERATION_CONCURRENCY_EXCEEDED。
 * 连读一开始就是当前句 + 预取两句、每句两遍,一个人就 6 路;线上一周 38 次 429,其中 5 次是要播的那遍,
 * 玩家看到「语音服务繁忙」、连读停住。所以在进程内排队,按用途分五档:
 * - play:正要播的那句的第一遍,先拿空位;
 * - prefetch:连读预取的第一遍,其次;
 * - spare:普通备选只拿富余位置，不排队，以免选择时拖慢首版收尾；
 * - refine:读法晚到的导演补录，首版已交付，可以等空位，但始终给点播留一路；
 * - batch:制作台全本合成,最后,玩家点播永远先拿空位;没人听时才轮到它,所以能等很久。
 * 一路从发请求占到音频流读完——流式合成出流期间 Breeze 一直算一路。
 * 排队状态在进程内存,多实例部署需改共享计数。
 */
export type TtsPriority = "play" | "prefetch" | "spare" | "refine" | "batch";
type QueuedPriority = Exclude<TtsPriority, "spare">;
const ORDER: readonly QueuedPriority[] = ["play", "prefetch", "refine", "batch"];

/** 排队超过这么久就报忙(前端连读会隔一会儿自动再要一次) */
export const TTS_QUEUE_TIMEOUT_MS: Record<TtsPriority, number> = { play: 20_000, prefetch: 30_000, spare: 0, refine: 30_000, batch: 10 * 60_000 };
/** 一路最多占这么久就强制放掉:合成超时 60 秒,流异常没收尾时不至于永久占位 */
export const MAX_HOLD_MS = 75_000;
/** Breeze 回 429 时(路数被别处占着,或上一路还没算放掉)占着位置等一下再试,最多几次、每次最多等多久 */
const BUSY_RETRIES = 2;
const BUSY_RETRY_MIN_MS = 500;
const BUSY_RETRY_MAX_MS = 3_000;

type Release = () => void;
interface Waiter { controller?: AbortController; grant(release: Release): void }

/** 计时器别拖住进程退出(Node);别的平台没有 unref 就算了 */
function unref(timer: ReturnType<typeof setTimeout>): void {
  (timer as { unref?: () => void }).unref?.();
}

export class TtsGate {
  private active = 0;
  private batches = 0;
  private spares = 0;
  private limit = 1;
  private readonly queues: Record<QueuedPriority, Waiter[]> = { play: [], prefetch: [], refine: [], batch: [] };

  /** 正在占用的路数 */
  get inFlight(): number {
    return this.active;
  }

  /** 等一个空位;limit 是这一刻的套餐路数。timeoutMs 内没轮到报 TtsBusyError;支持 signal 提前放弃排队 */
  acquire(
    limit: number,
    priority: TtsPriority,
    timeoutMs = TTS_QUEUE_TIMEOUT_MS[priority],
    signal?: AbortSignal,
    controller?: AbortController,
  ): Promise<Release> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("朗读排队已取消", "AbortError"));
    }
    this.limit = Math.max(1, Math.floor(limit));
    if (priority === "refine" && this.limit === 1) return Promise.reject(new TtsBusyError("单路不补录"));
    if (priority === "spare") {
      // 并发上限可能刚调高，先让已在等待的请求拿空位。判断和取槽同步完成，多遍并发也不会争用最后一路。
      this.pump();
      if (this.active >= this.limit - 1) return Promise.reject(new TtsBusyError("预留下一句的合成位置，跳过备用遍"));
      return Promise.resolve(this.take(priority, controller));
    }
    return new Promise((resolve, reject) => {
      const queue = this.queues[priority];
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = {
        controller,
        grant: (release) => {
          if (settled) {
            release();
            return;
          }
          settled = true;
          cleanup();
          resolve(release);
        },
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
        reject(signal?.reason ?? new DOMException("朗读排队已取消", "AbortError"));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
        reject(new TtsBusyError());
      }, timeoutMs);
      unref(timer);
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(waiter);
      this.pump();
    });
  }

  private take(priority: TtsPriority, controller?: AbortController): Release {
    if (priority === "batch") this.batches++;
    if (priority === "spare" || priority === "refine") this.spares++;
    this.active++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      this.active--;
      if (priority === "batch") this.batches--;
      if (priority === "spare" || priority === "refine") this.spares--;
      this.pump();
    };
    const timer = setTimeout(() => {
      controller?.abort(new DOMException("语音合成超时", "TimeoutError"));
      release();
    }, MAX_HOLD_MS);
    unref(timer);
    return release;
  }

  private pump(): void {
    while (this.active < this.limit) {
      // 有备用遍时批量任务也不动下一句的预留位。没有备用遍时仍允许批量占满前台以外的路数。
      const canBatch = this.spares ? this.active < this.limit - 1 : this.batches < Math.max(1, this.limit - 1);
      const priority = ORDER.find(p => this.queues[p].length && (p !== "batch" || canBatch) &&
        (p !== "refine" || this.active < this.limit - 1));
      if (!priority) return;
      const waiter = this.queues[priority].shift()!;
      waiter.grant(this.take(priority, waiter.controller));
    }
  }
}

/** 把一路的占位挂在音频流上:流读完、出错或被取消时放掉 */
export function holdUntilDone(take: SpeechTake, release: Release): SpeechTake {
  const reader = take.body.getReader();
  return {
    contentType: take.contentType,
    features: () => take.features(),
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          release();
          controller.error(error);
        }
      },
      cancel(reason) {
        release();
        return reader.cancel(reason);
      },
    }),
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/**
 * 排队拿到空位再发合成;返回的音频流读完才放掉空位。
 * Breeze 仍回 429 时按 Retry-After(夹在 0.5–3 秒)占着位置再试,挑稳用的那几遍不重试。
 */
export async function openGatedSpeech(
  gate: TtsGate,
  limit: number,
  priority: TtsPriority,
  open: (signal: AbortSignal) => Promise<SpeechTake>,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = sleep,
  signal?: AbortSignal,
): Promise<SpeechTake> {
  const controller = new AbortController();
  const release = await gate.acquire(limit, priority, TTS_QUEUE_TIMEOUT_MS[priority], signal, controller);
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        combined.throwIfAborted();
        const take = await open(controller.signal);
        controller.signal.throwIfAborted();
        return holdUntilDone(take, release);
      } catch (error) {
        const busy = error instanceof TtsUpstreamError && error.status === 429;
        if (!busy || priority === "spare" || priority === "refine" || attempt >= BUSY_RETRIES || combined.aborted) throw error;
        const hinted = Math.min(BUSY_RETRY_MAX_MS, Math.max(BUSY_RETRY_MIN_MS, error.retryAfterMs ?? 1_000));
        await wait(hinted + Math.random() * 300, combined);
        combined.throwIfAborted();
      }
    }
  } catch (error) {
    release();
    throw error;
  }
}

/** 读不到套餐时按最低档(免费 2 路)来 */
export const FALLBACK_TTS_CONCURRENCY = 2;
const LIMIT_TTL_MS = 60 * 60_000;
const LIMIT_RETRY_MS = 5 * 60_000;
const knownLimits = new Map<string, { limit: number; until: number }>();
const pendingLimits = new Map<string, Promise<number>>();
const sweep = setInterval(() => {
  for (const [key, entry] of knownLimits) if (entry.until <= Date.now()) knownLimits.delete(key);
}, LIMIT_RETRY_MS);
unref(sweep);

/** 制作台及后台任务等套餐探测完成，再按真实限额调度。 */
export function ttsConcurrency(config: AppConfig, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<number> {
  return resolveConcurrency(config, fetchImpl, now, "wait");
}

/** 首次点播和预取不等待探测。先按最低档播放，后续请求直接使用缓存的真实限额。 */
export function ttsPlaybackConcurrency(config: AppConfig, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<number> {
  return resolveConcurrency(config, fetchImpl, now, "playback");
}

/** 显式配置优先，否则同一 Key 共用一次探测。结果缓存一小时，失败按最低档运行五分钟再查。 */
async function resolveConcurrency(config: AppConfig, fetchImpl: typeof fetch, now: number, mode: "wait" | "playback"): Promise<number> {
  if (config.ttsConcurrency > 0) return config.ttsConcurrency;
  const apiKey = config.breezeApiKey;
  const hash = await voiceListKeyHash(apiKey);
  const known = knownLimits.get(hash);
  if (known && known.until > now) return known.limit;
  let lookup = pendingLimits.get(hash);
  if (!lookup) {
    lookup = fetchTtsConcurrencyLimit(apiKey, fetchImpl).then((limit) => {
      if (limit === null) console.warn(`[tts] 查不到 Breeze 套餐的并发路数,先按 ${FALLBACK_TTS_CONCURRENCY} 路(可在 .env 设 TTS_CONCURRENCY)`);
      const lanes = limit ?? FALLBACK_TTS_CONCURRENCY;
      knownLimits.set(hash, { limit: lanes, until: now + (limit === null ? LIMIT_RETRY_MS : LIMIT_TTL_MS) });
      return lanes;
    }).finally(() => pendingLimits.delete(hash));
    pendingLimits.set(hash, lookup);
  }
  return mode === "playback" ? FALLBACK_TTS_CONCURRENCY : lookup;
}
