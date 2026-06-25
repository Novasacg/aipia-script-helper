import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";

interface QuotaRecord {
  used: number;
}

/** 配额种类:标注 / 分析 / 文件导入 各自独立计数 */
export type QuotaKind = "annotate" | "analyze" | "upload";

export const todayStr = () => new Date().toISOString().slice(0, 10);

const quotaKey = (userSlug: string, kind: QuotaKind, date: string) =>
  `quota:${userSlug}:${kind}:${date}`;

export interface QuotaResult {
  ok: boolean;
  used: number;
  limit: number;
}

export async function getUsedToday(
  store: KVStore,
  userSlug: string,
  kind: QuotaKind,
): Promise<number> {
  const record = await getJson<QuotaRecord>(store, quotaKey(userSlug, kind, todayStr()));
  return record?.used ?? 0;
}

/** 按"用户×种类×天"计;limit<=0 表示不限。文件存储非原子,小圈子规模可接受。 */
export async function consumeQuota(
  store: KVStore,
  userSlug: string,
  kind: QuotaKind,
  limit: number,
): Promise<QuotaResult> {
  if (limit <= 0) return { ok: true, used: 0, limit: 0 };
  const key = quotaKey(userSlug, kind, todayStr());
  const record = (await getJson<QuotaRecord>(store, key)) ?? { used: 0 };
  if (record.used >= limit) return { ok: false, used: record.used, limit };
  record.used += 1;
  await putJson(store, key, record);
  return { ok: true, used: record.used, limit };
}

/** 任务失败时退还当日配额 */
export async function refundQuota(
  store: KVStore,
  userSlug: string,
  kind: QuotaKind,
): Promise<void> {
  const key = quotaKey(userSlug, kind, todayStr());
  const record = await getJson<QuotaRecord>(store, key);
  if (!record) return;
  record.used = Math.max(0, record.used - 1);
  await putJson(store, key, record);
}
