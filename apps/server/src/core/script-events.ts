import type { ScriptSummary } from "../types.ts";
import { onStoreKeyMutated, type KVStore } from "../storage/types.ts";

/**
 * 剧本落库事件(按 store 隔离):抓取、书签导入、文件上传成功写入 script:{id} 后通知。
 * 监听器在微任务里异步执行，抛错只记日志，绝不影响导入本身。
 */
type Listener = (id: string) => void;
const listeners = new WeakMap<KVStore, Set<Listener>>();

export function onScriptSaved(store: KVStore, listener: Listener): () => void {
  let set = listeners.get(store);
  if (!set) listeners.set(store, (set = new Set()));
  set.add(listener);
  return () => set.delete(listener);
}

export function notifyScriptSaved(store: KVStore, id: string): void {
  const set = listeners.get(store);
  if (!set?.size) return;
  queueMicrotask(() => {
    for (const listener of set) {
      try {
        listener(id);
      } catch (error) {
        console.error(`[script-events] 监听器出错(${id})`, error);
      }
    }
  });
}

export interface LibraryResponseCacheEntry {
  body: string;
  etag: string;
  bytes: number;
  expiresAt: number;
}

export interface LibraryResponseStoreCache {
  bytes: number;
  globalRev: number;
  slugRevs: Map<string, number>;
  entries: Map<string, LibraryResponseCacheEntry>;
}

// 仅合并仍在执行的只读列表请求；HTTP 响应快照另做有界缓存，避免 304 与重复拉取全量扫描/序列化。
export const libraryReads = new WeakMap<KVStore, Map<string, Promise<ScriptSummary[]>>>();
export const libraryResponseCaches = new WeakMap<KVStore, LibraryResponseStoreCache>();

export function getLibraryResponseCache(store: KVStore): LibraryResponseStoreCache {
  let cache = libraryResponseCaches.get(store);
  if (!cache) {
    cache = { bytes: 0, globalRev: 0, slugRevs: new Map(), entries: new Map() };
    libraryResponseCaches.set(store, cache);
  }
  return cache;
}

export function libraryRevisionOf(cache: LibraryResponseStoreCache, slug: string): string {
  return `${cache.globalRev}:${cache.slugRevs.get(slug) ?? 0}`;
}

const MAX_SLUG_REVS = 1000;

export function invalidateLibraryReads(store: KVStore, slug?: string): void {
  const cache = libraryResponseCaches.get(store);
  if (slug === undefined) {
    libraryReads.delete(store);
    if (cache) {
      cache.globalRev += 1;
      cache.slugRevs.clear();
      cache.entries.clear();
      cache.bytes = 0;
    }
    return;
  }
  libraryReads.get(store)?.delete(slug);
  if (cache) {
    if (!cache.slugRevs.has(slug) && cache.slugRevs.size >= MAX_SLUG_REVS) {
      cache.globalRev += 1;
      cache.slugRevs.clear();
    } else {
      cache.slugRevs.set(slug, (cache.slugRevs.get(slug) ?? 0) + 1);
    }
    const hit = cache.entries.get(slug);
    if (hit) {
      cache.entries.delete(slug);
      cache.bytes = Math.max(0, cache.bytes - hit.bytes);
    }
  }
}

const LIBRARY_AFFECTING_NS = new Set(["cover", "tags", "script", "script-meta", "ann", "ann-meta"]);

onStoreKeyMutated((store, key) => {
  if (!libraryResponseCaches.has(store)) return;
  if (key.startsWith("lib:")) {
    const second = key.indexOf(":", 4);
    invalidateLibraryReads(store, second > 4 ? key.slice(4, second) : undefined);
    return;
  }
  const sep = key.indexOf(":");
  if (sep > 0 && LIBRARY_AFFECTING_NS.has(key.slice(0, sep))) {
    invalidateLibraryReads(store);
  }
});

// 在删除锁内、推进代际后同步通知，旧任务不能跨过同 ID 的下一次入库。
const deletionListeners = new WeakMap<KVStore, Set<Listener>>();

export function onScriptDeleted(store: KVStore, listener: Listener): () => void {
  let set = deletionListeners.get(store);
  if (!set) deletionListeners.set(store, set = new Set());
  set.add(listener);
  return () => set.delete(listener);
}

export function notifyScriptDeleted(store: KVStore, id: string): void {
  for (const listener of deletionListeners.get(store) ?? []) listener(id);
}
