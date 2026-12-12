import { notifyStoreKeyMutated, type KVStore } from "./types.ts";
import { containsKey, keysWithPrefix } from "./sorted-keys.ts";

export interface CachedStoreOptions {
  /** 缓存值总字符数预算(粗略按 UTF-16 2 字节折算),默认 64 MB */
  maxBytes?: number;
  /** 最多缓存多少个 key,默认 12000 */
  maxEntries?: number;
  /** 单条超过该字节数的值不进缓存,默认 2 MB */
  maxEntryBytes?: number;
  /** 小对象热区预算(如 lib/tags/cover/script-meta/session),与大正文隔离避免被驱逐,默认 16 MB */
  smallMaxBytes?: number;
  /** 进入小对象热区的单条字节上限,默认 8 KB */
  smallEntryBytes?: number;
  /** 按命名空间设置过期时间(毫秒);适用于会被外部定时任务写入的命名空间(如 tags) */
  namespaceTtlMs?: Record<string, number>;
}

interface ValueEntry {
  value: string | null;
  bytes: number;
  expiresAt: number;
}

interface ListEntry {
  keys: string[];
  expiresAt: number;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 12_000;
const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const DEFAULT_SMALL_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_SMALL_ENTRY_BYTES = 8 * 1024;
const NEGATIVE_SCRIPT_TTL_MS = 5_000;

function namespaceOf(keyOrPrefix: string): string {
  const idx = keyOrPrefix.indexOf(":");
  return idx > 0 ? keyOrPrefix.slice(0, idx) : "";
}

function approxBytes(value: string | null): number {
  return value === null ? 64 : value.length * 2 + 64;
}

/**
 * 平台无关的写穿(write-through) 分层 LRU 缓存包装器:
 * - 小对象(书架/标签/封面/摘要/会话)与大对象(剧本正文/标注)分桶淘汰,大正文不会挤掉书架热元数据。
 * - 并发读同一 key / 命名空间列表时合并为一次底层 IO(single-flight),写删立即失效。
 * - 只允许仍在登记的读写回填。每个 Promise / 写标记唯一，旧操作不会因计数表回收而重新生效。
 */
export class CachedStore implements KVStore {
  private readonly inner: KVStore;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private readonly smallEntryBytes: number;
  private readonly smallMaxBytes: number;
  private readonly largeMaxBytes: number;
  private readonly smallMaxEntries: number;
  private readonly largeMaxEntries: number;
  private readonly namespaceTtlMs: Record<string, number>;

  private readonly smallValues = new Map<string, ValueEntry>();
  private readonly largeValues = new Map<string, ValueEntry>();
  private readonly lists = new Map<string, ListEntry>();
  private readonly writes = new Map<string, symbol>();
  private readonly inflightGets = new Map<string, Promise<string | null>>();
  private readonly inflightLists = new Map<string, Promise<string[]>>();
  private smallBytes = 0;
  private largeBytes = 0;

  constructor(inner: KVStore, options: CachedStoreOptions = {}) {
    this.inner = inner;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.smallEntryBytes = options.smallEntryBytes ?? DEFAULT_SMALL_ENTRY_BYTES;
    this.smallMaxBytes = Math.min(options.smallMaxBytes ?? DEFAULT_SMALL_MAX_BYTES, Math.floor(this.maxBytes / 2));
    this.largeMaxBytes = Math.max(0, this.maxBytes - this.smallMaxBytes);
    this.smallMaxEntries = Math.max(1, Math.floor(this.maxEntries * 0.75));
    this.largeMaxEntries = Math.max(1, this.maxEntries - this.smallMaxEntries);
    this.namespaceTtlMs = options.namespaceTtlMs ?? {};
  }

  private expiryFor(ns: string, value?: string | null): number {
    const ttl = this.namespaceTtlMs[ns];
    const configured = ttl && ttl > 0 ? Date.now() + ttl : Infinity;
    if (value === null && (ns === "script" || ns === "article")) {
      return Math.min(configured, Date.now() + NEGATIVE_SCRIPT_TTL_MS);
    }
    return configured;
  }

  /** 返回某命名空间当前已缓存条目中最早的过期时间，供上层派生响应缓存收紧 TTL、避免叠加陈旧窗口。 */
  earliestNamespaceExpiry(ns: string): number {
    const prefix = `${ns}:`;
    const now = Date.now();
    let earliest = Infinity;
    for (const [key, entry] of this.smallValues) {
      if (key.startsWith(prefix) && entry.expiresAt > now && entry.expiresAt < earliest) {
        earliest = entry.expiresAt;
      }
    }
    for (const [key, entry] of this.largeValues) {
      if (key.startsWith(prefix) && entry.expiresAt > now && entry.expiresAt < earliest) {
        earliest = entry.expiresAt;
      }
    }
    return earliest;
  }

  private invalidateList(ns: string, putKey?: string): void {
    if (!ns) return;
    const cached = this.lists.get(ns);
    if (putKey && cached && cached.expiresAt > Date.now() && containsKey(cached.keys, putKey)) return;
    this.lists.delete(ns);
    this.inflightLists.delete(ns);
  }

  private removeCachedValue(key: string): void {
    const small = this.smallValues.get(key);
    if (small) {
      this.smallValues.delete(key);
      this.smallBytes = Math.max(0, this.smallBytes - small.bytes);
      return;
    }
    const large = this.largeValues.get(key);
    if (large) {
      this.largeValues.delete(key);
      this.largeBytes = Math.max(0, this.largeBytes - large.bytes);
    }
  }

  private setCachedValue(key: string, value: string | null): void {
    this.removeCachedValue(key);
    const bytes = approxBytes(value);
    if (bytes > this.maxEntryBytes) return;
    const ns = namespaceOf(key);
    const entry: ValueEntry = { value, bytes, expiresAt: this.expiryFor(ns, value) };
    if (bytes <= this.smallEntryBytes && bytes <= this.smallMaxBytes) {
      this.smallValues.set(key, entry);
      this.smallBytes += bytes;
      while (this.smallValues.size > this.smallMaxEntries || this.smallBytes > this.smallMaxBytes) {
        const oldest = this.smallValues.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        this.removeCachedValue(oldest);
      }
      return;
    }
    if (bytes > this.largeMaxBytes) return;
    this.largeValues.set(key, entry);
    this.largeBytes += bytes;
    while (this.largeValues.size > this.largeMaxEntries || this.largeBytes > this.largeMaxBytes) {
      const oldest = this.largeValues.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      this.removeCachedValue(oldest);
    }
  }

  private readCachedValue(key: string): { hit: true; value: string | null } | { hit: false } {
    for (const bucket of [this.smallValues, this.largeValues]) {
      const hit = bucket.get(key);
      if (!hit) continue;
      if (hit.expiresAt === Infinity || Date.now() < hit.expiresAt) {
        bucket.delete(key);
        bucket.set(key, hit);
        return { hit: true, value: hit.value };
      }
      this.removeCachedValue(key);
      return { hit: false };
    }
    return { hit: false };
  }

  withScriptLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (!this.inner.withScriptLock) return operation();
    return this.inner.withScriptLock(id, () => {
      // 等锁期间 CLI 或另一个服务可能已经落盘。取消旧回填资格，锁内读改写必须回源。
      for (const ns of ["script", "article", "tags", "clutter"]) {
        const key = ns + ":" + id;
        this.inflightGets.delete(key);
        this.removeCachedValue(key);
      }
      return operation();
    });
  }

  async get(key: string): Promise<string | null> {
    const cached = this.readCachedValue(key);
    if (cached.hit) return cached.value;
    const inflight = this.inflightGets.get(key);
    if (inflight) return inflight;
    const promise = this.inner.get(key).then((value) => {
      if (this.inflightGets.get(key) === promise) {
        this.setCachedValue(key, value);
      }
      return value;
    }).finally(() => {
      if (this.inflightGets.get(key) === promise) {
        this.inflightGets.delete(key);
      }
    });
    this.inflightGets.set(key, promise);
    return promise;
  }

  put(key: string, value: string): Promise<void> {
    return this.write(key, value);
  }

  delete(key: string): Promise<void> {
    return this.write(key, null);
  }

  private async write(key: string, value: string | null): Promise<void> {
    const ns = namespaceOf(key);
    const marker = Symbol();
    this.writes.set(key, marker);
    const invalidate = () => {
      this.inflightGets.delete(key);
      this.removeCachedValue(key);
      this.invalidateList(ns, value === null ? undefined : key);
    };
    invalidate();
    let ok = false;
    try {
      if (value === null) await this.inner.delete(key);
      else await this.inner.put(key, value);
      ok = true;
    } finally {
      invalidate();
      // 同键写交叠且完成顺序不确定时，下次读回源确认。
      const current = this.writes.get(key);
      this.writes.delete(key);
      if (ok && current === marker) this.setCachedValue(key, value);
      if (ok) notifyStoreKeyMutated(this, key);
    }
  }

  async list(prefix: string): Promise<string[]> {
    const ns = namespaceOf(prefix);
    if (!ns) return this.inner.list(prefix);
    const sliceKeys = (all: string[]) =>
      prefix.length === ns.length + 1
        ? all.slice()
        : keysWithPrefix(all, prefix);
    const hit = this.lists.get(ns);
    if (hit) {
      if (hit.expiresAt === Infinity || Date.now() < hit.expiresAt) {
        return sliceKeys(hit.keys);
      }
      this.lists.delete(ns);
    }
    const inflight = this.inflightLists.get(ns);
    if (inflight) {
      return sliceKeys(await inflight);
    }
    const promise = this.inner.list(`${ns}:`).then((all) => {
      if (this.inflightLists.get(ns) === promise) {
        this.lists.set(ns, { keys: all, expiresAt: this.expiryFor(ns) });
      }
      return all;
    }).finally(() => {
      if (this.inflightLists.get(ns) === promise) {
        this.inflightLists.delete(ns);
      }
    });
    this.inflightLists.set(ns, promise);
    return sliceKeys(await promise);
  }
}
