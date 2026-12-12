import type { KVStore } from "../storage/types.ts";
import type { Identity } from "./users.ts";
import { readJsonRecord, putJson } from "../storage/types.ts";
import { ScopedSerialLock } from "./serial-lock.ts";
import { AccountUnavailableError, withAccountWrite } from "./account-lifecycle.ts";

interface QuotaRecord {
  used: number;
}

function readQuota(store: KVStore, key: string) {
  return readJsonRecord<QuotaRecord>(store, key, (r) => Number.isSafeInteger(r.used) && r.used >= 0);
}

export function resolveEffectiveQuota(
  user: Pick<Identity, "isAdmin"> & Partial<Pick<Identity, "dailyLimit" | "analysisLimit" | "uploadLimit">>,
  global: { annotate: number; analyze: number; upload: number; tts: number },
) {
  if (user.isAdmin) return { annotate: 0, analyze: 0, upload: 0, tts: 0 };
  return {
    annotate: user.dailyLimit ?? global.annotate,
    analyze: user.analysisLimit ?? global.analyze,
    upload: user.uploadLimit ?? global.upload,
    tts: global.tts,
  };
}

/** 配额种类:标注 / 分析 / 文件导入 / 标签建议 / 示范朗读 各自独立计数 */
export type QuotaKind = "annotate" | "analyze" | "upload" | "tagsug" | "tts";

/**
 * 配额按北京时间(UTC+8,无夏令时)的自然日算,零点重置。
 * 用固定偏移而不是进程时区:换部署平台或服务器时区不对也不受影响。
 */
const QUOTA_DAY_OFFSET_MS = 8 * 3600 * 1000;
export const todayStr = (now: number = Date.now()) => new Date(now + QUOTA_DAY_OFFSET_MS).toISOString().slice(0, 10);

const quotaKey = (userSlug: string, kind: QuotaKind, date: string) =>
  `quota:${userSlug}:${kind}:${date}`;

/** KVStore 无事务/CAS；单进程内按 store+配额键串行读改写。 */
const quotaLocks = new ScopedSerialLock<KVStore, string>();

export interface QuotaResult {
  ok: boolean;
  /** 本次调用是否真实写入了一次配额；只有 true 才能在失败时退款。 */
  charged: boolean;
  used: number;
  limit: number;
  /** 实际扣减/查询所用的日期键;退款必须带回同一天,避免跨日界退到次日。 */
  day: string;
}

export async function getUsedToday(
  store: KVStore,
  userSlug: string,
  kind: QuotaKind,
  day: string = todayStr(),
): Promise<number> {
  const record = await readQuota(store, quotaKey(userSlug, kind, day));
  return record?.used ?? 0;
}

/** 按"用户×种类×天"计;limit<=0 表示不限。 */
export async function consumeQuota(
  store: KVStore,
  userSlug: string,
  kind: QuotaKind,
  limit: number,
): Promise<QuotaResult> {
  const day = todayStr();
  if (limit <= 0) return { ok: true, charged: false, used: 0, limit: 0, day };
  const key = quotaKey(userSlug, kind, day);
  return withAccountWrite(store, userSlug, () =>
    quotaLocks.run(store, key, async () => {
      const record = (await readQuota(store, key)) ?? { used: 0 };
      if (record.used >= limit) return { ok: false, charged: false, used: record.used, limit, day };
      record.used += 1;
      await putJson(store, key, record);
      return { ok: true, charged: true, used: record.used, limit, day };
    })
  );
}

/**
 * 任务失败时退还配额。
 * @param day 必须与 consumeQuota 返回的 day 一致;缺省才回落 todayStr()。
 */
export async function refundQuota(
  store: KVStore,
  userSlug: string,
  kind: QuotaKind,
  day: string = todayStr(),
): Promise<boolean> {
  const key = quotaKey(userSlug, kind, day);
  try {
    return await withAccountWrite(store, userSlug, () =>
      quotaLocks.run(store, key, async () => {
        const record = await readQuota(store, key);
        if (!record?.used) return false;
        record.used--;
        await putJson(store, key, record);
        return true;
      }), { allowDisabled: true }
    );
  } catch (error) {
    if (!(error instanceof AccountUnavailableError)) throw error;
    return false;
  }
}
