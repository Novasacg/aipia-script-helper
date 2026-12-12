import type { KVStore } from "../storage/types.ts";
import { consolidateAnalyses } from "./analysis-cache.ts";
import { consolidateAnnotations } from "./annotation-cache.ts";
import { consolidateReviews, REVIEW_NAMESPACE } from "./script-review.ts";

const NAMESPACES = ["ann", "an", REVIEW_NAMESPACE] as const;
/** 已下线的「AI 写作判断」留下的缓存:启动时整个清掉 */
const RETIRED_NAMESPACES = ["an-aistyle"] as const;

/**
 * 启动清理(幂等):标注、剧本分析、剧本评估每本只留一份(见 latest-cache.ts);已下线功能的缓存直接删。
 * 以前缓存键含模型,每换一次模型就多存一份、旧的再也读不到;这里把可用的那份挪到新键,其余删掉。
 */
export async function consolidateGeneratedCaches(store: KVStore): Promise<{ scripts: number; removed: number; failed: number }> {
  type Group = Partial<Record<(typeof NAMESPACES)[number], string[]>>;
  const groups = new Map<string, Group>();
  for (const ns of NAMESPACES) {
    for (const key of await store.list(ns + ":")) {
      const end = key.indexOf(":", ns.length + 1);
      if (end <= ns.length + 1) continue;
      const id = key.slice(ns.length + 1, end);
      const group = groups.get(id) ?? {};
      (group[ns] ??= []).push(key);
      groups.set(id, group);
    }
  }
  let scripts = 0;
  let removed = 0;
  let failed = 0;
  for (const ns of RETIRED_NAMESPACES) {
    for (const key of await store.list(`${ns}:`)) {
      await store.delete(key);
      removed += 1;
    }
  }
  for (const [id, group] of groups) {
    try {
      let count = 0;
      if (group.ann) count += await consolidateAnnotations(store, id, group.ann);
      if (group.an) count += await consolidateAnalyses(store, id, group.an);
      if (group[REVIEW_NAMESPACE]) count += await consolidateReviews(store, id, group[REVIEW_NAMESPACE]);
      if (count) {
        scripts += 1;
        removed += count;
      }
    } catch (error) {
      failed += 1;
      console.error("[cache] 清理旧缓存失败", { scriptId: id }, error);
    }
  }
  return { scripts, removed, failed };
}
