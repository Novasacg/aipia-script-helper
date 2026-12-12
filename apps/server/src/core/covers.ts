import { getJson, putJson, type KVStore } from "../storage/types.ts";

import { libKey } from "./library.ts";
import { invalidateLibraryReads } from "./script-events.ts";
import { requireScript, withCurrentScriptGeneration, withScriptLifecycle, type ScriptGenerationToken } from "./script-lifecycle.ts";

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
export async function writeCover(store: KVStore, id: string, url: string | null) {
  await putJson(store, coverKey(id), { url, updatedAt: new Date().toISOString() });
  invalidateLibraryReads(store);
}

/** 浏览器详情与独立补图共用。null 封面记录表示已确认无图。 */
export function saveCover(
  store: KVStore, id: string, url: string | null, identity: { slug: string; isAdmin: boolean },
  generation?: ScriptGenerationToken,
) {
  const save = async () => {
    await requireScript(store, id);
    if (!identity.isAdmin) {
      if (!await store.get(libKey(identity.slug, id))) return null;
      const existing = await loadCover(store, id);
      if (existing) return { ok: true, cover: existing.url, kept: true };
    }
    await writeCover(store, id, url);
    return { ok: true, cover: url };
  };
  return generation ? withCurrentScriptGeneration(store, generation, save) : withScriptLifecycle(store, id, save);
}
