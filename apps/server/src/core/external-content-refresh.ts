import type { KVStore } from "../storage/types.ts";
import type { ScriptGenerationToken } from "./script-lifecycle.ts";
import { ScopedSerialLock } from "./serial-lock.ts";

const refreshLocks = new ScopedSerialLock<KVStore, string>();

/**
 * 公开站点抓取与书签导入共用的刷新顺序：同剧本、同删除代际串行，
 * 不同剧本或新代际互不阻塞；长任务期间不占用剧本生命周期锁。
 */
export function withExternalContentRefreshLock<T>(
  store: KVStore,
  token: ScriptGenerationToken,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return refreshLocks.run(store, `${token.id}:${token.epoch}`, operation, { signal });
}
