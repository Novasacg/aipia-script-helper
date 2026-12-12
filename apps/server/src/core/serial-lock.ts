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
