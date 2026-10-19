import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import { loadTags, saveManualTags, tagSummary, type TagDoc, type TagValue, withTagLock } from "./tags.ts";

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
  user: { slug: string; name: string },
  value: TagValue,
  note: string,
): Promise<{ suggestion: TagSuggestion; replaced: boolean }> {
  return withTagLock(store, scriptId, async () => {
    const key = suggestionKey(scriptId, user.slug);
    const prev = await getJson<TagSuggestion>(store, key);
    const tags = await loadTags(store, scriptId);
    const now = new Date().toISOString();
    const suggestion: TagSuggestion = {
      ...value,
      scriptId,
      sugId: user.slug,
      slug: user.slug,
      userName: user.name,
      note: [...note.trim()].slice(0, 200).join(""),
      status: "pending",
      createdAt: prev?.status === "pending" ? prev.createdAt : now,
      updatedAt: now,
      baseUpdatedAt: tags?.updatedAt ?? null,
    };
    await putJson(store, key, suggestion);
    return { suggestion, replaced: prev?.status === "pending" };
  });
}

export async function getSuggestion(store: KVStore, scriptId: string, sugId: string): Promise<TagSuggestion | null> {
  return getJson<TagSuggestion>(store, suggestionKey(scriptId, sugId));
}

export async function listSuggestions(store: KVStore, status: SuggestionStatus | "all" = "pending"): Promise<TagSuggestion[]> {
  const out: TagSuggestion[] = [];
  for (const key of await store.list("tagsug:")) {
    const s = await getJson<TagSuggestion>(store, key).catch(() => null);
    if (s && (status === "all" || s.status === status)) out.push(s);
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return out;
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
  return tags.updatedAt > s.updatedAt;
}

export async function reviewSuggestion(
  store: KVStore,
  scriptId: string,
  sugId: string,
  decision: "accept" | "reject",
  reviewer: string,
  force = false,
): Promise<{ suggestion: TagSuggestion; tags: ReturnType<typeof tagSummary> } | null> {
  const s = await getSuggestion(store, scriptId, sugId);
  if (!s) return null;
  if (decision === "accept") {
    const current = await loadTags(store, scriptId);
    if (!force && manuallyChangedSince(current, s)) throw new TagsChangedError(current!);
    await saveManualTags(store, scriptId, { era: s.era, subEra: s.subEra, genres: s.genres }, `${reviewer}(采纳 ${s.userName} 的建议)`);
  }
  const reviewed: TagSuggestion = {
    ...s,
    status: decision === "accept" ? "accepted" : "rejected",
    reviewedAt: new Date().toISOString(),
    reviewedBy: reviewer,
  };
  await putJson(store, suggestionKey(scriptId, sugId), reviewed);
  return { suggestion: reviewed, tags: tagSummary(await loadTags(store, scriptId)) };
}
