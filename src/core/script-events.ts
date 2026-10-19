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
