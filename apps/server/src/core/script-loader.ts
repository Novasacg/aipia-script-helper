import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc } from "../types.ts";
import { paragraphContentHash, parseArticle, PARSER_VERSION } from "./parser.ts";
import { invalidateLibraryReads } from "./script-events.ts";
import { evictScriptDoc, readCachedScriptDoc, rememberScriptEpoch, withScriptLifecycle, withScriptWrite } from "./script-lifecycle.ts";
import { scriptMetaKey, syncScriptMeta } from "./script-meta.ts";

export { readCachedScriptDoc } from "./script-lifecycle.ts";

/** v11 补行内提示，v11/v12 恢复被人数推断误标的台词。保留已有正文和段落 ID，
 * 只有台词的干音状态改变才更新内容哈希。 */
export async function reparseStoredArticle(record: ArticleRecord, previous: ScriptDoc | null): Promise<ScriptDoc> {
  const fresh = await parseArticle(record, record.articleHtml, record.knownRoles);
  if (PARSER_VERSION !== 13 || !previous || ![11, 12].includes(previous.parserVersion) || previous.id !== record.id ||
      !Array.isArray(previous.paragraphs) || !Array.isArray(previous.roles)) return fresh;
  const byId = new Map(fresh.paragraphs.map(p => [p.id, p]));
  const playable = new Set(fresh.roles.filter(role => !role.voiceEffect).map(role => role.name));
  const restored = new Set<string>();
  const paragraphs = previous.paragraphs.map(p => {
    const next = byId.get(p.id);
    if (!next || next.role !== p.role || next.type !== p.type) return p;
    if (p.type === "dialogue" && p.voiceEffect && p.role && playable.has(p.role) && !next.voiceEffect) {
      restored.add(p.role);
      p = { ...p };
      delete p.voiceEffect;
    }
    if (previous.parserVersion !== 11 || !next.inlineCues ||
        !(next.text.startsWith(p.text) || p.text.startsWith(next.text))) return p;
    const inlineCues = next.inlineCues.filter(cue => cue.end <= p.text.length);
    return inlineCues.length ? { ...p, inlineCues } : p;
  });
  const roles = previous.roles.map(role => {
    if (!restored.has(role.name)) return role;
    const { voiceEffect: _voiceEffect, ...playableRole } = role;
    return playableRole;
  });
  const contentHash = restored.size ? await paragraphContentHash(paragraphs) : previous.contentHash;
  return { ...previous, roles, paragraphs, contentHash, parserVersion: PARSER_VERSION };
}

/** 读取 ScriptDoc;parserVersion 落后时自动从原始层重解析。 */
export async function loadScript(store: KVStore, id: string, { migrate = true } = {}): Promise<ScriptDoc | null> {
  // 常见路径(已是当前解析器版本):无写入且读到一致快照,直接返回不抢生命周期锁。
  const fast = await readCachedScriptDoc(store, id);
  if (fast && fast.id === id && fast.parserVersion === PARSER_VERSION) return fast;
  // 剧本与原始层均不存在时直接返回 null，避免为 404 抢文件目录写锁并误逐出热缓存。
  if (!fast && (await store.get(`article:${id}`)) === null) return null;
  const lock = migrate ? withScriptWrite : withScriptLifecycle;
  return lock(store, id, async () => {
    const doc = await readCachedScriptDoc(store, id);
    if (doc && doc.id === id && doc.parserVersion === PARSER_VERSION) return doc;
    const record = await getJson<ArticleRecord>(store, `article:${id}`);
    // 需要重解析却没有原始层时,绝不返回过期 parserVersion 的 doc(段落 id/类型可能已变)。
    if (!record) return null;
    const fresh = await reparseStoredArticle(record, doc);
    rememberScriptEpoch(store, fresh);
    if (migrate) {
      await store.delete(scriptMetaKey(id)).catch(() => {});
      await putJson(store, `script:${id}`, fresh);
      evictScriptDoc(store, id);
      invalidateLibraryReads(store);
      await syncScriptMeta(store, fresh);
    }
    return fresh;
  });
}
