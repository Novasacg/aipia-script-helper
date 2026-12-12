import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import { withAccountWrite } from "./account-lifecycle.ts";
import { requireScript } from "./script-lifecycle.ts";
import { invalidateLibraryReads } from "./script-events.ts";
import { tagKey, loadTags, saveManualTagsLocked, tagSummary, type TagDoc, type TagValue, withTagLock } from "./tags.ts";

/**
 * 普通用户的标签修正建议:`tagsug:{scriptId}:{sugId}`,sugId = 用户 slug,
 * 所以「每人每本只有一条待审」天然成立，重复提交直接覆盖。
 */
export const DAILY_SUGGESTION_LIMIT = 20;

export type SuggestionStatus = "pending" | "accepted" | "rejected";

export interface TagSuggestion extends TagValue {
  scriptId: string;
  sugId: string;
  slug: string;
  userName: string;
  note: string;
  status: SuggestionStatus;
  createdAt: string;
  updatedAt: string;
  /** 提交时该剧本标签的 updatedAt;审核时据此判断是否被人工改过 */
  baseUpdatedAt: string | null;
  reviewedAt?: string;
  reviewedBy?: string;
}

export const suggestionKey = (scriptId: string, sugId: string) => `tagsug:${scriptId}:${sugId}`;

export async function submitSuggestion(
  store: KVStore,
  scriptId: string,
  user: { slug: string; name: string; credentialVersion?: number },
  value: TagValue,
  note: string,
): Promise<{ suggestion: TagSuggestion; replaced: boolean }> {
  return withAccountWrite(store, user.slug, () => withTagLock(store, scriptId, async () => {
    await requireScript(store, scriptId);
    const key = suggestionKey(scriptId, user.slug);
    const prev = await getJson<TagSuggestion>(store, key);
    const tags = await loadTags(store, scriptId);
    const now = new Date(Math.max(Date.now(), (Date.parse(prev?.updatedAt ?? "") || 0) + 1)).toISOString();
    const suggestion: TagSuggestion = {
      ...value,
      scriptId,
      sugId: user.slug,
      slug: user.slug,
      userName: user.name,
      note: Array.from(note.trim()).slice(0, 200).join(""),
      status: "pending",
      createdAt: prev?.status === "pending" ? prev.createdAt : now,
      updatedAt: now,
      baseUpdatedAt: tags?.updatedAt ?? null,
    };
    await putJson(store, key, suggestion);
    return { suggestion, replaced: prev?.status === "pending" };
  }), { expectedCredentialVersion: user.credentialVersion });
}

/** 调用方持有账号生命周期锁，审核可能同时完成，必须在标签锁内重新读取。 */
export async function deleteUserSuggestions(store: KVStore, slug: string): Promise<void> {
  for (const key of await store.list("tagsug:")) {
    const entry = await getJson<TagSuggestion>(store, key);
    if (entry?.slug !== slug) continue;
    await withTagLock(store, entry.scriptId, async () => {
      const current = await getJson<TagSuggestion>(store, key);
      if (current?.slug !== slug) return;
      if (current.status === "pending") await store.delete(key);
      else await putJson(store, key, { ...current, userName: "已注销用户", note: "" });
    });
  }
}

export async function getSuggestion(store: KVStore, scriptId: string, sugId: string): Promise<TagSuggestion | null> {
  return getJson<TagSuggestion>(store, suggestionKey(scriptId, sugId));
}

/** 限制每一批后台建议与摘要读取的并发数，返回顺序与输入一致。 */
export async function mapSuggestionItems<T>(keys: string[], read: (key: string) => Promise<T>): Promise<T[]> {
  const result: T[] = Array.from({ length: keys.length });
  let next = 0;
  async function worker() {
    while (next < keys.length) {
      const i = next++;
      result[i] = await read(keys[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(12, keys.length) }, worker));
  return result;
}

export async function listSuggestions(store: KVStore, status: SuggestionStatus | "all" = "pending"): Promise<TagSuggestion[]> {
  const all = await mapSuggestionItems(await store.list("tagsug:"), key => getJson<TagSuggestion>(store, key).catch(() => null));
  return all.filter((s): s is TagSuggestion => !!s && (status === "all" || s.status === status))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.scriptId.localeCompare(b.scriptId) || a.sugId.localeCompare(b.sugId));
}

export class SuggestionChangedError extends Error {
  constructor() { super("建议已更新或已完成审核，请刷新后确认"); }
}

export class TagsChangedError extends Error {
  readonly current: TagDoc;
  constructor(current: TagDoc) {
    super("提交建议后标签已被人工修改");
    this.current = current;
  }
}

/** 只有「建议提交之后有人工改过标签」才算冲突;AI 回填不算。force 跳过检查。 */
function manuallyChangedSince(tags: TagDoc | null, s: TagSuggestion): boolean {
  if (!tags || tags.source !== "manual") return false;
  return s.baseUpdatedAt === undefined ? tags.updatedAt > s.updatedAt : tags.updatedAt !== s.baseUpdatedAt;
}

export async function reviewSuggestion(
  store: KVStore,
  scriptId: string,
  sugId: string,
  decision: "accept" | "reject",
  reviewer: string,
  force = false,
  expectedUpdatedAt?: string,
): Promise<{ suggestion: TagSuggestion; tags: ReturnType<typeof tagSummary> } | null> {
  return withTagLock(store, scriptId, async () => {
    const s = await getSuggestion(store, scriptId, sugId);
    if (!s) return null;
    if (expectedUpdatedAt !== undefined && s.updatedAt !== expectedUpdatedAt) throw new SuggestionChangedError();
    const status = decision === "accept" ? "accepted" : "rejected";
    if (s.status !== "pending" && s.status !== status) throw new SuggestionChangedError();
    const current = await loadTags(store, scriptId);
    if (s.status === status) return { suggestion: s, tags: tagSummary(current) };
    let tags = current;
    if (decision === "accept") {
      if (!force && manuallyChangedSince(current, s)) throw new TagsChangedError(current!);
      tags = await saveManualTagsLocked(store, scriptId, { era: s.era, subEra: s.subEra, genres: s.genres }, `${reviewer}(采纳标签建议)`);
    }
    const reviewed: TagSuggestion = {
      ...s, status, reviewedAt: new Date().toISOString(), reviewedBy: reviewer,
    };
    try {
      await putJson(store, suggestionKey(scriptId, sugId), reviewed);
    } catch (error) {
      if (decision === "accept") {
        if (current) await putJson(store, tagKey(scriptId), current);
        else await store.delete(tagKey(scriptId));
        invalidateLibraryReads(store);
      }
      throw error;
    }
    return { suggestion: reviewed, tags: tagSummary(tags) };
  });
}
