import type { KVStore } from "../storage/types.ts";
import type { ScriptGenerationToken } from "./script-lifecycle.ts";
import { ScopedSerialLock } from "./serial-lock.ts";

const generationLocks = new ScopedSerialLock<KVStore, string>();

/** 同一剧本、同一删除代际最多运行一个上传生成；不占用剧本生命周期锁。 */
export function withUploadGenerationLock<T>(
  store: KVStore,
  token: ScriptGenerationToken,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return generationLocks.run(store, `${token.id}:${token.epoch}`, operation, { signal });
}
