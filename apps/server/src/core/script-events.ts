import type { ScriptSummary } from "../types.ts";
import type { KVStore } from "../storage/types.ts";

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

// 仅合并仍在执行的只读列表请求。书架私有字段按人失效，共享摘要变更影响所有读者。
export const libraryReads = new WeakMap<KVStore, Map<string, Promise<ScriptSummary[]>>>();

export function invalidateLibraryReads(store: KVStore, slug?: string): void {
  if (slug === undefined) libraryReads.delete(store);
  else libraryReads.get(store)?.delete(slug);
}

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
