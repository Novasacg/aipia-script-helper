import type { KVStore } from "./types.ts";

export interface CachedStoreOptions {
  /** 缓存值总字符数预算(粗略按 UTF-16 2 字节折算),默认 32 MB */
  maxBytes?: number;
  /** 最多缓存多少个 key,默认 4000 */
  maxEntries?: number;
  /** 单条超过该字节数的值不进缓存,默认 2 MB */
  maxEntryBytes?: number;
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

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 4_000;
const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

function namespaceOf(keyOrPrefix: string): string {
  const idx = keyOrPrefix.indexOf(":");
  return idx > 0 ? keyOrPrefix.slice(0, idx) : "";
}

function approxBytes(value: string | null): number {
  return value === null ? 64 : value.length * 2 + 64;
}

/**
 * 平台无关的写穿(write-through) LRU 缓存包装器:
 * - get(key) 命中内存 Map 时零磁盘 IO,返回同一字符串引用供上层做 O(1) 引用比对。
 * - list(prefix) 按命名空间缓存已排序键列表,任何同命名空间 put/delete 立即失效。
 * - 通过逐 key/命名空间的版本号防止慢速并发读把旧数据写回缓存。
 */
export class CachedStore implements KVStore {
  private readonly inner: KVStore;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private readonly namespaceTtlMs: Record<string, number>;

  private readonly values = new Map<string, ValueEntry>();
  private readonly lists = new Map<string, ListEntry>();
  private readonly keySeq = new Map<string, number>();
  private readonly listSeq = new Map<string, number>();
  private totalBytes = 0;

  constructor(inner: KVStore, options: CachedStoreOptions = {}) {
    this.inner = inner;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.namespaceTtlMs = options.namespaceTtlMs ?? {};
  }

  private expiryFor(ns: string): number {
    const ttl = this.namespaceTtlMs[ns];
    return ttl && ttl > 0 ? Date.now() + ttl : Infinity;
  }

  private bumpKeySeq(key: string): number {
    const next = (this.keySeq.get(key) ?? 0) + 1;
    this.keySeq.set(key, next);
    if (this.keySeq.size > this.maxEntries * 4) this.keySeq.clear();
    return next;
  }

  private bumpListSeq(ns: string): void {
    if (!ns) return;
    this.listSeq.set(ns, (this.listSeq.get(ns) ?? 0) + 1);
    this.lists.delete(ns);
  }

  private removeCachedValue(key: string): void {
    const existing = this.values.get(key);
    if (!existing) return;
    this.values.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }

  private setCachedValue(key: string, value: string | null): void {
    this.removeCachedValue(key);
    const bytes = approxBytes(value);
    if (bytes > this.maxEntryBytes) return;
    const ns = namespaceOf(key);
    this.values.set(key, { value, bytes, expiresAt: this.expiryFor(ns) });
    this.totalBytes += bytes;
    while (this.values.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.values.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      this.removeCachedValue(oldest);
    }
  }

  async get(key: string): Promise<string | null> {
    const hit = this.values.get(key);
    if (hit) {
      if (hit.expiresAt === Infinity || Date.now() < hit.expiresAt) {
        // 刷新 LRU 顺序
        this.values.delete(key);
        this.values.set(key, hit);
        return hit.value;
      }
      this.removeCachedValue(key);
    }
    const seq = this.keySeq.get(key) ?? 0;
    const value = await this.inner.get(key);
    if ((this.keySeq.get(key) ?? 0) === seq) {
      this.setCachedValue(key, value);
    }
    return value;
  }

  async put(key: string, value: string): Promise<void> {
    const ns = namespaceOf(key);
    const seq = this.bumpKeySeq(key);
    this.removeCachedValue(key);
    this.bumpListSeq(ns);
    await this.inner.put(key, value);
    this.bumpListSeq(ns);
    if ((this.keySeq.get(key) ?? 0) === seq) {
      this.setCachedValue(key, value);
    } else {
      this.removeCachedValue(key);
    }
  }

  async delete(key: string): Promise<void> {
    const ns = namespaceOf(key);
    const seq = this.bumpKeySeq(key);
    this.removeCachedValue(key);
    this.bumpListSeq(ns);
    await this.inner.delete(key);
    this.bumpListSeq(ns);
    if ((this.keySeq.get(key) ?? 0) === seq) {
      this.setCachedValue(key, null);
    } else {
      this.removeCachedValue(key);
    }
  }

  async list(prefix: string): Promise<string[]> {
    const ns = namespaceOf(prefix);
    if (!ns) return this.inner.list(prefix);
    const hit = this.lists.get(ns);
    if (hit) {
      if (hit.expiresAt === Infinity || Date.now() < hit.expiresAt) {
        return prefix.length === ns.length + 1
          ? hit.keys.slice()
          : hit.keys.filter((k) => k.startsWith(prefix));
      }
      this.lists.delete(ns);
    }
    const seq = this.listSeq.get(ns) ?? 0;
    const all = await this.inner.list(`${ns}:`);
    if ((this.listSeq.get(ns) ?? 0) === seq) {
      this.lists.set(ns, { keys: all, expiresAt: this.expiryFor(ns) });
    }
    return prefix.length === ns.length + 1
      ? all.slice()
      : all.filter((k) => k.startsWith(prefix));
  }
}
