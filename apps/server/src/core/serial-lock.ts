/** 同一进程内按 key 串行执行异步操作。 */
export interface SerialLockOptions {
  /** 只取消排队等待；进入 operation 后由调用方把同一 signal 传给实际工作。 */
  signal?: AbortSignal;
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("操作已取消");
  error.name = "AbortError";
  return error;
}

function waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    previous.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }).catch(reject);
  });
}

export class SerialLock<Key> {
  readonly #tails = new Map<Key, Promise<void>>();

  async run<T>(
    key: Key,
    operation: () => Promise<T>,
    options: SerialLockOptions = {},
  ): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#tails.set(key, current);

    let acquired = false;
    let detached = false;
    const releaseAndCleanup = () => {
      release();
      if (this.#tails.get(key) === current) this.#tails.delete(key);
    };
    try {
      await waitForTurn(previous, options.signal);
      acquired = true;
      return await operation();
    } catch (error) {
      if (!acquired && options.signal?.aborted) {
        // 立即让已取消的调用方返回；占位尾节点仍须等前序结束后再释放，
        // 否则后来的同 key 任务会越过仍在运行的前序。
        detached = true;
        void previous.then(releaseAndCleanup);
      }
      throw error;
    } finally {
      if (!detached) releaseAndCleanup();
    }
  }

  has(key: Key): boolean {
    return this.#tails.has(key);
  }

  get idle(): boolean {
    return this.#tails.size === 0;
  }
}

/**
 * 按对象作用域隔离的串行锁。WeakMap 不延长 store 等短生命周期对象的存活时间，
 * 最后一个等待者结束后也会立即移除空锁。
 */
export class ScopedSerialLock<Scope extends object, Key> {
  readonly #locks = new WeakMap<Scope, SerialLock<Key>>();

  async run<T>(
    scope: Scope,
    key: Key,
    operation: () => Promise<T>,
    options: SerialLockOptions = {},
  ): Promise<T> {
    let lock = this.#locks.get(scope);
    if (!lock) {
      lock = new SerialLock<Key>();
      this.#locks.set(scope, lock);
    }
    try {
      return await lock.run(key, operation, options);
    } finally {
      if (lock.idle && this.#locks.get(scope) === lock) this.#locks.delete(scope);
    }
  }

  has(scope: Scope, key: Key): boolean {
    return this.#locks.get(scope)?.has(key) ?? false;
  }
}

interface RwWaiter {
  mode: "read" | "write";
  cancelled: boolean;
  grant: () => void;
}

interface RwSlot {
  activeReaders: number;
  activeWriter: boolean;
  queue: RwWaiter[];
}

/** 读写锁：允许多个共享读并发进入，写操作独占并按先来先服务排队，防止写饥饿。 */
export class ReadWriteLock<Key> {
  readonly #slots = new Map<Key, RwSlot>();

  private slotFor(key: Key): RwSlot {
    let slot = this.#slots.get(key);
    if (!slot) {
      slot = { activeReaders: 0, activeWriter: false, queue: [] };
      this.#slots.set(key, slot);
    }
    return slot;
  }

  private drain(key: Key, slot: RwSlot): void {
    while (slot.queue.length > 0 && slot.queue[0]!.cancelled) slot.queue.shift();
    if (slot.activeWriter) return;
    if (slot.queue.length === 0) {
      if (slot.activeReaders === 0 && this.#slots.get(key) === slot) this.#slots.delete(key);
      return;
    }
    if (slot.queue[0]!.mode === "write") {
      if (slot.activeReaders === 0) {
        const next = slot.queue.shift()!;
        slot.activeWriter = true;
        next.grant();
      }
      return;
    }
    while (slot.queue.length > 0 && slot.queue[0]!.mode === "read") {
      const next = slot.queue.shift()!;
      if (next.cancelled) continue;
      slot.activeReaders += 1;
      next.grant();
    }
  }

  private acquire(key: Key, mode: "read" | "write", signal?: AbortSignal): Promise<RwSlot> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const slot = this.slotFor(key);
    if (mode === "read" && !slot.activeWriter && slot.queue.length === 0) {
      slot.activeReaders += 1;
      return Promise.resolve(slot);
    }
    if (mode === "write" && !slot.activeWriter && slot.activeReaders === 0 && slot.queue.length === 0) {
      slot.activeWriter = true;
      return Promise.resolve(slot);
    }
    return new Promise<RwSlot>((resolve, reject) => {
      const waiter: RwWaiter = {
        mode,
        cancelled: false,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(slot);
        },
      };
      const onAbort = () => {
        waiter.cancelled = true;
        this.drain(key, slot);
        reject(abortError(signal!));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      slot.queue.push(waiter);
    });
  }

  async runRead<T>(key: Key, operation: () => Promise<T>, options: SerialLockOptions = {}): Promise<T> {
    const slot = await this.acquire(key, "read", options.signal);
    try {
      return await operation();
    } finally {
      slot.activeReaders -= 1;
      this.drain(key, slot);
    }
  }

  async runWrite<T>(key: Key, operation: () => Promise<T>, options: SerialLockOptions = {}): Promise<T> {
    const slot = await this.acquire(key, "write", options.signal);
    try {
      return await operation();
    } finally {
      slot.activeWriter = false;
      this.drain(key, slot);
    }
  }

  has(key: Key): boolean {
    return this.#slots.has(key);
  }

  get idle(): boolean {
    return this.#slots.size === 0;
  }
}

export class ScopedReadWriteLock<Scope extends object, Key> {
  readonly #locks = new WeakMap<Scope, ReadWriteLock<Key>>();

  private lockFor(scope: Scope): ReadWriteLock<Key> {
    let lock = this.#locks.get(scope);
    if (!lock) {
      lock = new ReadWriteLock<Key>();
      this.#locks.set(scope, lock);
    }
    return lock;
  }

  async runRead<T>(scope: Scope, key: Key, operation: () => Promise<T>, options: SerialLockOptions = {}): Promise<T> {
    const lock = this.lockFor(scope);
    try {
      return await lock.runRead(key, operation, options);
    } finally {
      if (lock.idle && this.#locks.get(scope) === lock) this.#locks.delete(scope);
    }
  }

  async runWrite<T>(scope: Scope, key: Key, operation: () => Promise<T>, options: SerialLockOptions = {}): Promise<T> {
    const lock = this.lockFor(scope);
    try {
      return await lock.runWrite(key, operation, options);
    } finally {
      if (lock.idle && this.#locks.get(scope) === lock) this.#locks.delete(scope);
    }
  }

  has(scope: Scope, key: Key): boolean {
    return this.#locks.get(scope)?.has(key) ?? false;
  }
}
