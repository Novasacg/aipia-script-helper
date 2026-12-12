import type { ScriptGenerationToken } from "./script-lifecycle.ts";
import type { AnnotationItem } from "../types.ts";

/**
 * 标注后台任务:生成不再绑在某个 HTTP 连接上。
 * 刷新/关页面只是退订,任务照常跑完并落缓存;只有显式取消才中止。
 * 同一缓存键同时只有一个任务,后来的请求(另一个标签页、另一个用户)直接旁观,不重复扣配额。
 *
 * 注册表在进程内存里:多实例部署需要换成共享存储;服务重启时任务丢失,
 * 已 checkpoint 的进度仍可「继续标注」。
 */

export interface AnnotationJobProgress {
  done: number;
  total: number;
  chunk?: number;
  chunks?: number;
}

export interface AnnotationJobSnapshot {
  jobId?: string;
  hintApplied?: boolean;
  startedAt: string;
  force: boolean;
  progress: AnnotationJobProgress | null;
  items: Record<string, AnnotationItem>;
}

type Listener = (event: string, data: unknown) => Promise<void> | void;

const MAX_PENDING = 64;
interface Subscriber {
  listener: Listener;
  pending: Array<{ event: string; data: unknown }>;
  writing?: Promise<void>;
  unsubscribe: () => void;
}

/** 这些事件之后任务就结束了,订阅方据此关流 */
export const TERMINAL_EVENTS = new Set(["done", "error", "cancelled"]);

export class AnnotationJob {
  readonly id = crypto.randomUUID();
  readonly generation?: ScriptGenerationToken;
  readonly hintHash: string;
  readonly key: string;
  readonly scriptId: string;
  readonly ownerSlug: string;
  readonly force: boolean;
  readonly startedAt = new Date().toISOString();
  readonly #controller = new AbortController();
  readonly #subscribers = new Set<Subscriber>();
  #progress: AnnotationJobProgress | null = null;
  readonly #items: Record<string, AnnotationItem> = Object.create(null);
  readonly #finishListeners = new Set<() => void>();
  #committing = false;
  #finished = false;
  #resolveFinished!: () => void;
  readonly finished = new Promise<void>((resolve) => {
    this.#resolveFinished = resolve;
  });

  constructor(input: {
    key: string; scriptId: string; ownerSlug: string; force: boolean;
    generation?: ScriptGenerationToken; hintHash?: string;
  }) {
    this.generation = input.generation;
    this.hintHash = input.hintHash ?? "";
    this.key = input.key;
    this.scriptId = input.scriptId;
    this.ownerSlug = input.ownerSlug;
    this.force = input.force;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get cancelled(): boolean {
    return this.#controller.signal.aborted;
  }

  get isFinished(): boolean {
    return this.#finished;
  }

  canCancel(identity: { slug: string; isAdmin: boolean }): boolean {
    return identity.isAdmin || identity.slug === this.ownerSlug;
  }

  cancel(expectedJobId?: string): boolean {
    if (expectedJobId !== undefined && expectedJobId !== this.id) return false;
    if (this.#finished || this.#committing || this.cancelled) return false;
    this.#controller.abort();
    return true;
  }

  /** 只能在正式写入前、所有异步复核完成后同步调用。 */
  beginCommit(): boolean {
    if (this.#finished || this.#committing || this.cancelled) return false;
    this.#committing = true;
    return true;
  }

  snapshot(hintHash?: string): AnnotationJobSnapshot {
    return {
      jobId: this.id,
      ...(hintHash === undefined ? {} : { hintApplied: this.hintHash === hintHash }),
      startedAt: this.startedAt,
      force: this.force,
      progress: this.#progress ? { ...this.#progress } : null,
      items: Object.assign(Object.create(null), this.#items),
    };
  }

  /** 某句已生成的条目(示范朗读用它,不等 checkpoint 落盘);还没标到返回 null */
  item(id: string): AnnotationItem | null {
    return Object.hasOwn(this.#items, id) ? this.#items[id]! : null;
  }

  /** 已有条目(续标时的旧进度)计入快照,刷新后接回能看到完整画面 */
  seedItems(items: Record<string, AnnotationItem>): void {
    Object.assign(this.#items, items);
  }

  /**
   * 广播事件。每个订阅者各自排队写出,慢连接不拖住生成;订阅方写失败只影响它自己。
   * 任务只在显式取消时才停,所以这里永远不 await 订阅方。
   */
  emit(event: string, data: unknown): void {
    if (this.#finished) return;
    if (event === "item") {
      const ev = data as { id?: string; item?: AnnotationItem; done?: number; total?: number };
      if (ev.id && ev.item) this.#items[ev.id] = ev.item;
      if (typeof ev.done === "number" && typeof ev.total === "number") {
        this.#progress = { ...this.#progress, done: ev.done, total: ev.total };
      }
    } else if (event === "progress") {
      const ev = data as AnnotationJobProgress;
      this.#progress = { done: ev.done, total: ev.total, chunk: ev.chunk, chunks: ev.chunks };
    }
    for (const subscriber of this.#subscribers) {
      const queue = subscriber.pending;
      if (queue[0]?.event === "snapshot" && !TERMINAL_EVENTS.has(event)) continue;
      if (event === "progress" && queue.at(-1)?.event === "progress") queue.pop();
      // 落后超过一窗时改发一次最新快照，出队时再构建，避免重复复制整本。
      if (queue.length >= MAX_PENDING && !TERMINAL_EVENTS.has(event)) {
        queue.length = 0;
        queue.push({ event: "snapshot", data: undefined });
      } else {
        queue.push({ event, data });
      }
      this.#pump(subscriber);
    }
    if (TERMINAL_EVENTS.has(event)) this.#finish();
  }

  #pump(subscriber: Subscriber): void {
    if (subscriber.writing) return;
    subscriber.writing = Promise.resolve().then(async () => {
      try {
        while (subscriber.pending.length) {
          const { event, data } = subscriber.pending.shift()!;
          await subscriber.listener(event, event === "snapshot" ? this.snapshot() : data);
        }
      } catch {
        subscriber.unsubscribe();
      } finally {
        subscriber.writing = undefined;
      }
    });
  }

  onFinished(listener: () => void): () => void {
    if (this.#finished) listener();
    else this.#finishListeners.add(listener);
    return () => this.#finishListeners.delete(listener);
  }

  get listenerCounts() {
    return { events: this.#subscribers.size, finished: this.#finishListeners.size };
  }

  subscribe(listener: Listener): { unsubscribe: () => void; drained: () => Promise<void> } {
    const unsubscribe = () => {
      this.#subscribers.delete(subscriber);
      subscriber.pending.length = 0;
    };
    const subscriber: Subscriber = { listener, pending: [], unsubscribe };
    this.#subscribers.add(subscriber);
    return { unsubscribe, drained: () => subscriber.writing ?? Promise.resolve() };
  }

  #finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#resolveFinished();
    for (const listener of this.#finishListeners) listener();
    this.#finishListeners.clear();
  }

  /** 运行器异常退出却没发终态事件时兜底收尾,避免订阅方永远挂着 */
  ensureFinished(fallback: { event: string; data: unknown }): void {
    if (!this.#finished) this.emit(fallback.event, fallback.data);
  }
}

export class AnnotationJobRegistry {
  readonly #jobs = new Map<string, AnnotationJob>();

  cancelScript(scriptId: string): void {
    for (const [key, job] of this.#jobs) {
      if (job.scriptId !== scriptId) continue;
      this.#jobs.delete(key);
      job.cancel();
    }
  }

  get(key: string, generation?: ScriptGenerationToken): AnnotationJob | null {
    const job = this.#jobs.get(key);
    if (generation && job?.generation && (job.generation.store !== generation.store ||
      job.generation.epoch !== generation.epoch || job.scriptId !== generation.id)) return null;
    return job && !job.isFinished ? job : null;
  }

  /** 登记并启动任务;结束后自动注销 */
  start(job: AnnotationJob, run: (job: AnnotationJob) => Promise<void>): AnnotationJob {
    this.#jobs.set(job.key, job);
    job.onFinished(() => {
      if (this.#jobs.get(job.key) === job) this.#jobs.delete(job.key);
    });
    // 让调用方先完成订阅,再开始产生事件
    queueMicrotask(() => {
      run(job)
        .catch((error) => {
          const errorId = crypto.randomUUID().slice(0, 8);
          console.error("[annotate] runner failed", { errorId, type: error instanceof Error ? error.name : "unknown" });
          job.ensureFinished({ event: "error", data: { message: "标注意外中断，请重试", errorId } });
        })
        .finally(() => {
          job.ensureFinished({ event: "error", data: { message: "标注意外结束,请重试" } });
        });
    });
    return job;
  }

  get size(): number {
    return [...this.#jobs.values()].filter((job) => !job.isFinished).length;
  }
}
