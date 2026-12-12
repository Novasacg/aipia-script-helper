import type { KVStore } from "../storage/types.ts";
import { putJson } from "../storage/types.ts";
import type { ScriptDoc, ScriptSource, ScriptSummary } from "../types.ts";
import { annotationInputFingerprint } from "./annotation-cache.ts";
import { PARSER_VERSION } from "./parser.ts";

/**
 * 剧本轻量摘要索引(`script-meta:{id}`,约 300 字节):
 * 供书架与后台列表直接读取,避免每次列表扫描读取数百 KB 的完整剧本正文并解析 JSON。
 */
export const SCRIPT_META_VERSION = 1;
export const scriptMetaKey = (id: string) => `script-meta:${id}`;

export interface ScriptMetaRecord {
  v: number;
  id: string;
  title: string;
  source: ScriptSource;
  fetchedAt: string;
  parserVersion: number;
  contentHash: string;
  paragraphCount: number;
  dialogueCount: number;
  roleNames: string[];
  maybeTruncated: boolean;
  annInputFingerprint: string;
}

export type ScriptSummaryBase = Omit<ScriptSummary, "hasAnnotations" | "tags" | "cover">;

const parsedMetaMemo = new WeakMap<KVStore, Map<string, { raw: string; meta: ScriptMetaRecord }>>();
const META_MEMO_MAX = 4_000;

export function evictScriptMeta(store: KVStore, id: string): void {
  parsedMetaMemo.get(store)?.delete(id);
}

export function scriptMetaToBase(meta: ScriptMetaRecord): ScriptSummaryBase {
  return {
    id: meta.id,
    title: meta.title,
    source: meta.source,
    fetchedAt: meta.fetchedAt,
    paragraphCount: meta.paragraphCount,
    dialogueCount: meta.dialogueCount,
    roleNames: meta.roleNames,
    maybeTruncated: meta.maybeTruncated,
  };
}

export async function buildScriptMeta(doc: ScriptDoc): Promise<ScriptMetaRecord> {
  return {
    v: SCRIPT_META_VERSION,
    id: doc.id,
    title: doc.title,
    source: doc.source,
    fetchedAt: doc.fetchedAt,
    parserVersion: doc.parserVersion,
    contentHash: doc.contentHash,
    paragraphCount: doc.paragraphs.length,
    dialogueCount: doc.paragraphs.filter((p) => p.type === "dialogue").length,
    roleNames: doc.roles.map((r) => r.name),
    maybeTruncated: doc.maybeTruncated,
    annInputFingerprint: await annotationInputFingerprint(doc),
  };
}

export async function saveScriptMeta(store: KVStore, doc: ScriptDoc): Promise<ScriptMetaRecord> {
  evictScriptMeta(store, doc.id);
  const meta = await buildScriptMeta(doc);
  await putJson(store, scriptMetaKey(doc.id), meta);
  return meta;
}

/** 写入最新摘要;写入失败时删除旧摘要,防止后续读取命中过期标题/角色/指纹。 */
export async function syncScriptMeta(store: KVStore, doc: ScriptDoc): Promise<void> {
  try {
    await saveScriptMeta(store, doc);
  } catch {
    await store.delete(scriptMetaKey(doc.id)).catch(() => {});
  }
}

function isCurrentScriptMeta(raw: unknown, id: string): raw is ScriptMetaRecord {
  if (!raw || typeof raw !== "object") return false;
  const m = raw as Partial<ScriptMetaRecord>;
  return (
    m.v === SCRIPT_META_VERSION &&
    m.id === id &&
    m.parserVersion === PARSER_VERSION &&
    typeof m.title === "string" &&
    typeof m.source === "string" &&
    typeof m.fetchedAt === "string" &&
    typeof m.contentHash === "string" &&
    typeof m.annInputFingerprint === "string" &&
    typeof m.paragraphCount === "number" &&
    typeof m.dialogueCount === "number" &&
    Array.isArray(m.roleNames) &&
    typeof m.maybeTruncated === "boolean"
  );
}

export async function loadScriptMeta(store: KVStore, id: string): Promise<ScriptMetaRecord | null> {
  const raw = await store.get(scriptMetaKey(id));
  if (!raw) return null;
  let byId = parsedMetaMemo.get(store);
  const hit = byId?.get(id);
  if (hit && hit.raw === raw) return hit.meta;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isCurrentScriptMeta(parsed, id)) return null;
  if (!byId) {
    byId = new Map();
    parsedMetaMemo.set(store, byId);
  }
  if (byId.size >= META_MEMO_MAX) {
    const oldest = byId.keys().next().value;
    if (oldest !== undefined) byId.delete(oldest);
  }
  byId.set(id, { raw, meta: parsed });
  return parsed;
}
