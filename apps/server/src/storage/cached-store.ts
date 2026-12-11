import type { KVStore } from "./types.ts";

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
 * - 通过逐 key/命名空间的版本号防止慢速并发读把旧数据写回缓存。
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
  private readonly keySeq = new Map<string, number>();
  private readonly listSeq = new Map<string, number>();
  private readonly inflightGets = new Map<string, { seq: number; promise: Promise<string | null> }>();
  private readonly inflightLists = new Map<string, { seq: number; promise: Promise<string[]> }>();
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

  private expiryFor(ns: string): number {
    const ttl = this.namespaceTtlMs[ns];
    return ttl && ttl > 0 ? Date.now() + ttl : Infinity;
  }

  private bumpKeySeq(key: string): number {
    const next = (this.keySeq.get(key) ?? 0) + 1;
    this.keySeq.set(key, next);
    this.inflightGets.delete(key);
    if (this.keySeq.size > this.maxEntries * 4) this.keySeq.clear();
    return next;
  }

  private bumpListSeq(ns: string): void {
    if (!ns) return;
    this.listSeq.set(ns, (this.listSeq.get(ns) ?? 0) + 1);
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
    const entry: ValueEntry = { value, bytes, expiresAt: this.expiryFor(ns) };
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

  async get(key: string): Promise<string | null> {
    const cached = this.readCachedValue(key);
    if (cached.hit) return cached.value;
    const seq = this.keySeq.get(key) ?? 0;
    const inflight = this.inflightGets.get(key);
    if (inflight && inflight.seq === seq) return inflight.promise;
    const promise = this.inner.get(key).then((value) => {
      if ((this.keySeq.get(key) ?? 0) === seq) {
        this.setCachedValue(key, value);
      }
      return value;
    }).finally(() => {
      if (this.inflightGets.get(key)?.promise === promise) {
        this.inflightGets.delete(key);
      }
    });
    this.inflightGets.set(key, { seq, promise });
    return promise;
  }

  async put(key: string, value: string): Promise<void> {
    const ns = namespaceOf(key);
    const seq = this.bumpKeySeq(key);
    this.removeCachedValue(key);
    this.bumpListSeq(ns);
    let ok = false;
    try {
      await this.inner.put(key, value);
      ok = true;
    } finally {
      this.bumpListSeq(ns);
      const current = this.keySeq.get(key) ?? 0;
      this.bumpKeySeq(key);
      if (ok && current === seq) {
        this.setCachedValue(key, value);
      } else {
        this.removeCachedValue(key);
      }
    }
  }

  async delete(key: string): Promise<void> {
    const ns = namespaceOf(key);
    const seq = this.bumpKeySeq(key);
    this.removeCachedValue(key);
    this.bumpListSeq(ns);
    let ok = false;
    try {
      await this.inner.delete(key);
      ok = true;
    } finally {
      this.bumpListSeq(ns);
      const current = this.keySeq.get(key) ?? 0;
      this.bumpKeySeq(key);
      if (ok && current === seq) {
        this.setCachedValue(key, null);
      } else {
        this.removeCachedValue(key);
      }
    }
  }

  async list(prefix: string): Promise<string[]> {
    const ns = namespaceOf(prefix);
    if (!ns) return this.inner.list(prefix);
    const sliceKeys = (all: string[]) =>
      prefix.length === ns.length + 1
        ? all.slice()
        : all.filter((k) => k.startsWith(prefix));
    const hit = this.lists.get(ns);
    if (hit) {
      if (hit.expiresAt === Infinity || Date.now() < hit.expiresAt) {
        return sliceKeys(hit.keys);
      }
      this.lists.delete(ns);
    }
    const seq = this.listSeq.get(ns) ?? 0;
    const inflight = this.inflightLists.get(ns);
    if (inflight && inflight.seq === seq) {
      return sliceKeys(await inflight.promise);
    }
    const promise = this.inner.list(`${ns}:`).then((all) => {
      if ((this.listSeq.get(ns) ?? 0) === seq) {
        this.lists.set(ns, { keys: all, expiresAt: this.expiryFor(ns) });
      }
      return all;
    }).finally(() => {
      if (this.inflightLists.get(ns)?.promise === promise) {
        this.inflightLists.delete(ns);
      }
    });
    this.inflightLists.set(ns, { seq, promise });
    return sliceKeys(await promise);
  }
}
