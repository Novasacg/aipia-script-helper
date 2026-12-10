import { getJson, putJson, type KVStore } from "../storage/types.ts";

export const coverKey = (id: string) => `cover:${id}`;

const coverPattern = /^https:\/\/static\.aipiaxi\.com\/[A-Za-z0-9_./-]+\.(?:jpe?g|png|webp|gif)$/i;

/** 空串表示确认无图，undefined 表示输入无效。仅移除上游缩略参数或片段。 */
export function parseCoverUrl(value: unknown): string | null | undefined {
  if (value === "") return null;
  if (typeof value !== "string") return undefined;
  const base = value.split(/[?#]/, 1)[0]!;
  return base.length <= 300 && coverPattern.test(base) ? base : undefined;
}

export function loadCover(store: KVStore, id: string) {
  return getJson<{ url: string | null; updatedAt: string }>(store, coverKey(id));
}

/** 调用方持有该本的生命周期锁。 */
export function writeCover(store: KVStore, id: string, url: string | null) {
  return putJson(store, coverKey(id), { url, updatedAt: new Date().toISOString() });
}
