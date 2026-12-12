import { getJson, type KVStore } from "../storage/types.ts";

/**
 * 标注 / 剧本分析 / AI 写作判断的「每本只留最新一份」:缓存键不含模型,换模型后旧结果照常可读,
 * 重新生成时覆盖;写入正式键后删掉同一剧本名下其他代键(旧版按模型分开存的、提示词过期的)。
 */

/** 配置指纹末尾的流水线版本(`…|pipeline:5`);解析不出返回 null */
export function pipelineVersionOf(configFingerprint: unknown): number | null {
  if (typeof configFingerprint !== "string") return null;
  const match = /\|pipeline:(\d+)$/.exec(configFingerprint);
  return match ? Number(match[1]) : null;
}

export interface CacheEntry<T> {
  key: string;
  doc: T;
}

/** 某剧本在该命名空间下的全部文档(任意代键、任意模型);坏 JSON 跳过 */
export async function listScriptEntries<T>(store: KVStore, ns: string, id: string, keys?: readonly string[]): Promise<CacheEntry<T>[]> {
  const entries: CacheEntry<T>[] = [];
  const prefix = `${ns}:${id}:`;
  for (const key of keys ?? await store.list(prefix)) {
    if (!key.startsWith(prefix)) continue;
    const doc = await getJson<T>(store, key);
    if (doc) entries.push({ key, doc });
  }
  return entries;
}

/** 生成时间新的在前;没有时间的排最后 */
export function newestFirst<T extends { generatedAt?: string }>(a: CacheEntry<T>, b: CacheEntry<T>): number {
  return String(b.doc.generatedAt ?? "").localeCompare(String(a.doc.generatedAt ?? ""));
}

/** 只留 keepKey 这一份:删掉同一剧本在该命名空间下的其他键,返回删了几份 */
export async function pruneOtherEntries(store: KVStore, ns: string, id: string, keepKey: string, prefetched?: readonly string[]): Promise<number> {
  let removed = 0;
  let keys: readonly string[];
  try {
    keys = prefetched ?? await store.list(`${ns}:${id}:`);
  } catch {
    console.warn(`[cache] 无法列举旧缓存 ${ns}:${id}，已保留新结果`);
    return 0;
  }
  for (const key of keys) {
    if (key === keepKey || !key.startsWith(`${ns}:${id}:`)) continue;
    try {
      await store.delete(key);
      removed += 1;
    } catch {
      console.warn(`[cache] 清理旧缓存失败 ${key}，已保留新结果`);
    }
  }
  return removed;
}
