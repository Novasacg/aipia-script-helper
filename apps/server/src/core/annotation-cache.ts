import { getJson, putJson, type KVStore } from "../storage/types.ts";
import type { AnnotationDoc, ScriptDoc } from "../types.ts";
import { invalidateLibraryReads } from "./script-events.ts";
import { sha256Hex } from "./hash.ts";
import { ANNOTATION_PIPELINE_VERSION } from "./annotator.ts";
import { PARSER_VERSION } from "./parser.ts";
import { type CacheEntry, listScriptEntries, newestFirst, pipelineVersionOf, pruneOtherEntries } from "./latest-cache.ts";
import { buildScriptContext, PROMPT_VERSION } from "./prompt.ts";
import { getScriptReadIndex, readCachedScriptDoc, requireScript, scriptSnapshotEpoch, ScriptUnavailableError, type ScriptGenerationToken, withCurrentScriptGeneration, withScriptLifecycle, withScriptRead } from "./script-lifecycle.ts";

export type AnnotationCacheOutcome = "checkpoint" | "failed" | "completed";
export type AnnotationCacheDecision = "preserve" | "save-partial" | "commit-final";

export interface AnnotationCacheIdentity {
  /** 仅内存复核，不参与持久化键。 */
  epoch?: number;
  dialogueIds?: ReadonlySet<string>;
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  /** 标注流水线版本(文档里存在 configFingerprint 末尾的 `|pipeline:N`) */
  pipelineVersion: number;
  inputFingerprint: string;
}

const NAMESPACE = "ann";
const ANN_META_VERSION = 1;
export const annMetaKey = (id: string) => `ann-meta:${id}`;

interface AnnotationMetaRecord {
  v: number;
  key: string;
  contentHash: string;
  promptVersion: number;
  pipelineVersion: number;
  inputFingerprint: string;
}

/** v1 兼容键：只含 contentHash 前缀，因此同一剧本只能容纳一个模型配置。 */
export const legacyAnnotationKey = (id: string, contentHash: string): string =>
  `ann:${id}:${contentHash.slice(0, 8)}`;

const INPUT_FP_CACHE_MAX = 1000;
const ANN_META_MEMO_MAX = 4_000;
const inputFingerprintMemo = new Map<string, string>();
const annIdentityMemo = new WeakMap<ScriptDoc, Promise<AnnotationCacheIdentity>>();
const ANN_VALID_MAX_BYTES = 16 * 1024 * 1024;
interface AnnotationMemoEntry {
  raw: string;
  identityKey: string;
  valid: boolean;
  checkedIds: boolean;
  doc: AnnotationDoc | null;
  bytes: number;
}
interface AnnotationMemo {
  bytes: number;
  entries: Map<string, AnnotationMemoEntry>;
}
const annValidMemo = new WeakMap<KVStore, AnnotationMemo>();
const annMetaMemo = new WeakMap<KVStore, Map<string, { raw: string; meta: AnnotationMetaRecord }>>();

function evictValidation(memo: AnnotationMemo, key: string): void {
  const hit = memo.entries.get(key);
  if (hit) memo.bytes -= hit.bytes;
  memo.entries.delete(key);
}

/** 标注写入、迁移或清理时一并释放这本的旧文档引用。 */
export function evictAnnotationMemo(store: KVStore, id: string): void {
  annMetaMemo.get(store)?.delete(id);
  const memo = annValidMemo.get(store);
  if (!memo) return;
  for (const key of memo.entries.keys()) {
    if (key.startsWith("ann:" + id + ":")) evictValidation(memo, key);
  }
}

function isAnnotationMetaRecord(raw: unknown): raw is AnnotationMetaRecord {
  if (!raw || typeof raw !== "object") return false;
  const m = raw as Partial<AnnotationMetaRecord>;
  return (
    m.v === ANN_META_VERSION &&
    typeof m.key === "string" &&
    m.key.length > 0 &&
    typeof m.contentHash === "string" &&
    typeof m.promptVersion === "number" &&
    typeof m.pipelineVersion === "number" &&
    typeof m.inputFingerprint === "string"
  );
}

async function loadAnnotationMeta(store: KVStore, id: string): Promise<AnnotationMetaRecord | null> {
  const raw = await store.get(annMetaKey(id));
  if (!raw) return null;
  let byId = annMetaMemo.get(store);
  const hit = byId?.get(id);
  if (hit && hit.raw === raw) return hit.meta;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isAnnotationMetaRecord(parsed)) return null;
  if (!byId) {
    byId = new Map();
    annMetaMemo.set(store, byId);
  }
  if (byId.size >= ANN_META_MEMO_MAX) {
    const oldest = byId.keys().next().value;
    if (oldest !== undefined) byId.delete(oldest);
  }
  byId.set(id, { raw, meta: parsed });
  return parsed;
}

async function writeAnnotationMeta(
  store: KVStore,
  id: string,
  key: string,
  doc: Pick<AnnotationDoc, "contentHash" | "promptVersion" | "configFingerprint" | "inputFingerprint">,
): Promise<void> {
  const pipelineVersion = pipelineVersionOf(doc.configFingerprint);
  if (pipelineVersion === null || !doc.inputFingerprint) return;
  const existing = await loadAnnotationMeta(store, id);
  if (
    existing &&
    existing.key === key &&
    existing.contentHash === doc.contentHash &&
    existing.promptVersion === doc.promptVersion &&
    existing.pipelineVersion === pipelineVersion &&
    existing.inputFingerprint === doc.inputFingerprint
  ) {
    return;
  }
  await putJson(store, annMetaKey(id), {
    v: ANN_META_VERSION,
    key,
    contentHash: doc.contentHash,
    promptVersion: doc.promptVersion,
    pipelineVersion,
    inputFingerprint: doc.inputFingerprint,
  } satisfies AnnotationMetaRecord);
}

function annotationMetaMatches(meta: AnnotationMetaRecord, expected: AnnotationCacheIdentity): boolean {
  return (
    meta.contentHash === expected.contentHash &&
    compatiblePromptVersion(meta.promptVersion, expected.promptVersion) &&
    meta.pipelineVersion === expected.pipelineVersion &&
    meta.inputFingerprint === expected.inputFingerprint
  );
}

function inputMemoKey(doc: ScriptDoc): string {
  return JSON.stringify([doc.id, doc.contentHash, doc.title, doc.description, doc.roles.filter(r => !r.voiceEffect).map(r => r.name)]);
}

export async function annotationInputFingerprint(doc: ScriptDoc): Promise<string> {
  const key = inputMemoKey(doc);
  const hit = inputFingerprintMemo.get(key);
  if (hit) return hit;
  const fp = await sha256Hex(buildScriptContext(doc));
  if (inputFingerprintMemo.size >= INPUT_FP_CACHE_MAX) {
    const oldest = inputFingerprintMemo.keys().next().value;
    if (oldest !== undefined) inputFingerprintMemo.delete(oldest);
  }
  inputFingerprintMemo.set(key, fp);
  return fp;
}

/**
 * 生成身份不含模型:换标注模型后旧标注照常可读,重新标注时原地覆盖。
 * 新生成的结果按当前版本写入；兼容的旧提示词结果在读取时复用。
 */
export function annotationCacheIdentity(doc: ScriptDoc): Promise<AnnotationCacheIdentity> {
  let cached = annIdentityMemo.get(doc);
  if (!cached) {
    cached = (async () => ({
      scriptId: doc.id,
      epoch: scriptSnapshotEpoch(doc),
      dialogueIds: getScriptReadIndex(doc).dialogueIds,
      contentHash: doc.contentHash,
      promptVersion: PROMPT_VERSION,
      pipelineVersion: ANNOTATION_PIPELINE_VERSION,
      inputFingerprint: await annotationInputFingerprint(doc),
    }))().catch((err) => {
      if (annIdentityMemo.get(doc) === cached) annIdentityMemo.delete(doc);
      throw err;
    });
    annIdentityMemo.set(doc, cached);
  }
  return cached;
}

/** v4 键:不含模型;v3/v2 键按模型分开存,只在读取未命中时扫描、迁移。 */
export async function annotationCacheKey(id: string, identity: AnnotationCacheIdentity): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([
    identity.contentHash,
    identity.promptVersion,
    identity.pipelineVersion,
    identity.inputFingerprint,
  ]));
  return `ann:${id}:v4:${digest}`;
}

/** 旧缓存无 complete 字段时视为已完成（历史语义）。 */
export function isAnnotationDocComplete(doc: Pick<AnnotationDoc, "complete"> | null | undefined): boolean {
  return Boolean(doc) && doc!.complete !== false;
}

// v18 精简说戏文案，阅读器仍能展示 v17 条目，续标也共用相同的段落 ID。
function compatiblePromptVersion(stored: number, expected: number): boolean {
  return stored === expected || (stored === 17 && expected === 18);
}

function validItems(doc: AnnotationDoc, ids?: ReadonlySet<string>): boolean {
  const { items, skipped, complete } = doc;
  if (!items || typeof items !== "object" || Array.isArray(items) ||
    (Object.getPrototypeOf(items) !== Object.prototype && Object.getPrototypeOf(items) !== null) ||
    (complete !== undefined && typeof complete !== "boolean") ||
    !Array.isArray(skipped) || !skipped.every(id => typeof id === "string")) return false;
  const keys = Object.keys(items);
  if (!keys.length || (complete === true && (skipped.length || (ids && keys.length !== ids.size)))) return false;
  return keys.every(id => {
    const item = items[id];
    return (!ids || ids.has(id)) && !!item && typeof item.performance === "string" && !!item.performance.trim() &&
      typeof item.scene === "string" && typeof item.subtext === "string" &&
      (item.voice === undefined || typeof item.voice === "string") &&
      (item.phrasing === undefined || typeof item.phrasing === "string");
  });
}

/** 复用任意模型生成的兼容标注。正文、流水线和全文输入仍须匹配。 */
export function isAnnotationCacheValid(
  doc: AnnotationDoc | null | undefined,
  expected: AnnotationCacheIdentity,
): doc is AnnotationDoc {
  return Boolean(
    doc &&
      doc.scriptId === expected.scriptId &&
      doc.contentHash === expected.contentHash &&
      compatiblePromptVersion(doc.promptVersion, expected.promptVersion) &&
      pipelineVersionOf(doc.configFingerprint) === expected.pipelineVersion &&
      doc.inputFingerprint === expected.inputFingerprint && validItems(doc, expected.dialogueIds),
  );
}

/** 优先保留整本结果，其次选择新提示词，同版本再按生成时间排序。 */
function preferAnnotation(a: CacheEntry<AnnotationDoc>, b: CacheEntry<AnnotationDoc>): number {
  return Number(isAnnotationDocComplete(b.doc)) - Number(isAnnotationDocComplete(a.doc)) ||
    b.doc.promptVersion - a.doc.promptVersion || newestFirst(a, b);
}

/** 同一剧本名下按旧规则(按模型分开)存的各份里,挑当前仍可用的最好一份 */
async function bestLegacyAnnotation(
  store: KVStore,
  id: string,
  identity: AnnotationCacheIdentity,
  skipKey: string,
): Promise<AnnotationDoc | null> {
  const keys = (await store.list(`${NAMESPACE}:${id}:`)).filter((k) => k !== skipKey);
  if (!keys.length) return null;
  const valid = (await listScriptEntries<AnnotationDoc>(store, NAMESPACE, id, keys))
    .filter((entry) => isAnnotationCacheValid(entry.doc, identity))
    .sort(preferAnnotation);
  return valid[0]?.doc ?? null;
}

async function currentScriptMatches(
  store: KVStore,
  expected: AnnotationCacheIdentity,
): Promise<boolean> {
  let current: ScriptDoc;
  try {
    current = await requireScript(store, expected.scriptId);
  } catch (error) {
    if (error instanceof ScriptUnavailableError) return false;
    throw error;
  }
  return Boolean(
    scriptSnapshotEpoch(current) === (expected.epoch ?? 0) &&
      current.contentHash === expected.contentHash &&
      await annotationInputFingerprint(current) === expected.inputFingerprint,
  );
}

/** 精确读取 v4;未命中时从旧代键(任意模型)里挑可用的一份,best-effort 复制到 v4。 */
export async function loadAnnotationCache(
  store: KVStore,
  id: string,
  identity: AnnotationCacheIdentity,
  { currentOnly = false } = {},
): Promise<{ key: string; doc: AnnotationDoc | null; scriptCurrent: boolean }> {
  const key = await annotationCacheKey(id, identity);
  const identityKey = `${identity.contentHash}|${identity.promptVersion}|${identity.pipelineVersion}|${identity.inputFingerprint}`;
  const result = await withScriptRead(store, id, async () => {
    if (id !== identity.scriptId || !(await currentScriptMatches(store, identity))) {
      return { key, doc: null as AnnotationDoc | null, scriptCurrent: false, migrate: null as { doc: AnnotationDoc; expectedRaw: string | null } | null };
    }
    const checked = await validateStoredAnnotation(store, key, identity, identityKey);
    const validCurrent = checked.valid ? checked.doc : null;
    if (currentOnly || isAnnotationDocComplete(validCurrent)) {
      return { key, doc: validCurrent, scriptCurrent: true, migrate: null };
    }
    const legacy = await bestLegacyAnnotation(store, id, identity, key);
    if (!legacy || (validCurrent && preferAnnotation({ key, doc: validCurrent }, { key, doc: legacy }) <= 0)) {
      return { key, doc: validCurrent, scriptCurrent: true, migrate: null };
    }
    Object.setPrototypeOf(legacy.items, null);
    return { key, doc: legacy, scriptCurrent: true, migrate: { doc: legacy, expectedRaw: checked.raw } };
  });
  // 迁移只是读取旁路的优化；仅在需要写入新键时短暂获取独占锁，常规读取全程共享读锁。
  if (result.migrate) {
    const { doc: legacy, expectedRaw } = result.migrate;
    await withScriptLifecycle(store, id, async () => {
      if (!(await currentScriptMatches(store, identity))) return;
      if ((await store.get(key)) === expectedRaw) {
        evictAnnotationMemo(store, id);
        await putJson(store, key, legacy);
        await syncAnnotationMeta(store, id, key, legacy);
      }
    }).catch(() => {});
  }
  return { key: result.key, doc: result.doc, scriptCurrent: result.scriptCurrent };
}

async function syncAnnotationMeta(store: KVStore, id: string, key: string, doc: AnnotationDoc): Promise<void> {
  try {
    await writeAnnotationMeta(store, id, key, doc);
  } catch {
    await store.delete(annMetaKey(id)).catch(() => {});
  }
}

async function validateStoredAnnotation(
  store: KVStore,
  key: string,
  identity: AnnotationCacheIdentity,
  identityKey: string,
): Promise<{ valid: boolean; doc: AnnotationDoc | null; raw: string | null }> {
  const raw = await store.get(key);
  if (!raw) return { valid: false, doc: null, raw: null };
  const needIds = Boolean(identity.dialogueIds);
  let memo = annValidMemo.get(store);
  const hit = memo?.entries.get(key);
  if (hit && hit.raw === raw && hit.identityKey === identityKey) {
    if (!hit.valid) {
      memo!.entries.delete(key);
      memo!.entries.set(key, hit);
      return { valid: false, doc: null, raw };
    }
    if (!needIds || hit.checkedIds) {
      if (hit.doc || !needIds) {
        memo!.entries.delete(key);
        memo!.entries.set(key, hit);
        return { valid: true, doc: hit.doc, raw };
      }
    } else if (hit.doc) {
      const valid = validItems(hit.doc, identity.dialogueIds);
      hit.valid = valid;
      hit.checkedIds = true;
      if (!valid) hit.doc = null;
      memo!.entries.delete(key);
      memo!.entries.set(key, hit);
      return { valid, doc: hit.doc, raw };
    }
  }
  let parsed: AnnotationDoc | null = null;
  try {
    parsed = JSON.parse(raw) as AnnotationDoc;
  } catch {
    parsed = null;
  }
  const valid = isAnnotationCacheValid(parsed, identity);
  if (valid && parsed?.items) Object.setPrototypeOf(parsed.items, null);
  const validDoc = valid ? parsed : null;
  if (!memo) {
    memo = { entries: new Map(), bytes: 0 };
    annValidMemo.set(store, memo);
  }
  evictValidation(memo, key);
  const bytes = (key.length + identityKey.length) * 2 + raw.length * (validDoc ? 4 : 2);
  if (bytes <= ANN_VALID_MAX_BYTES) {
    while (memo.entries.size >= INPUT_FP_CACHE_MAX || memo.bytes + bytes > ANN_VALID_MAX_BYTES) {
      const oldest = memo.entries.keys().next().value;
      if (oldest === undefined) break;
      evictValidation(memo, oldest);
    }
    memo.entries.set(key, { raw, identityKey, valid, checkedIds: needIds, doc: validDoc, bytes });
    memo.bytes += bytes;
  }
  return { valid, doc: validDoc, raw };
}

async function backfillAnnotationMeta(
  store: KVStore,
  id: string,
  key: string,
  doc: AnnotationDoc | null,
  expectedRaw: string | null,
): Promise<void> {
  if (!doc || expectedRaw === null) return;
  await withScriptLifecycle(store, id, async () => {
    if ((await store.get(key)) === expectedRaw) await writeAnnotationMeta(store, id, key, doc);
  }).catch(() => {});
}

async function hasCurrentAnnotationCacheForIdentity(
  store: KVStore,
  identity: AnnotationCacheIdentity,
  prefetchedKeys?: readonly string[],
): Promise<boolean> {
  if (prefetchedKeys && prefetchedKeys.length === 0) return false;
  const meta = await loadAnnotationMeta(store, identity.scriptId);
  if (meta && annotationMetaMatches(meta, identity)) {
    const keys = prefetchedKeys ?? await store.list(`${NAMESPACE}:${identity.scriptId}:`);
    if (keys.includes(meta.key)) return true;
  }
  const key = await annotationCacheKey(identity.scriptId, identity);
  const identityKey = `${identity.contentHash}|${identity.promptVersion}|${identity.pipelineVersion}|${identity.inputFingerprint}`;
  if (prefetchedKeys) {
    if (prefetchedKeys.includes(key)) {
      const checked = await validateStoredAnnotation(store, key, identity, identityKey);
      if (checked.valid) {
        await backfillAnnotationMeta(store, identity.scriptId, key, checked.doc, checked.raw);
        return true;
      }
    }
    for (const candidate of prefetchedKeys) {
      if (candidate === key) continue;
      const checked = await validateStoredAnnotation(store, candidate, identity, identityKey);
      if (checked.valid) {
        await backfillAnnotationMeta(store, identity.scriptId, candidate, checked.doc, checked.raw);
        return true;
      }
    }
    return false;
  }
  const primary = await validateStoredAnnotation(store, key, identity, identityKey);
  if (primary.valid) {
    await backfillAnnotationMeta(store, identity.scriptId, key, primary.doc, primary.raw);
    return true;
  }
  const legacy = await bestLegacyAnnotation(store, identity.scriptId, identity, key);
  return legacy !== null;
}

/** 列表「已标注」徽章(免读剧本正文):直接用 script-meta 提供的 contentHash 与输入指纹校验。 */
export async function hasCurrentAnnotationCacheForMeta(
  store: KVStore,
  meta: { id: string; contentHash: string; annInputFingerprint: string },
  prefetchedKeys?: readonly string[],
): Promise<boolean> {
  if (prefetchedKeys && prefetchedKeys.length === 0) return false;
  return hasCurrentAnnotationCacheForIdentity(
    store,
    {
      scriptId: meta.id,
      contentHash: meta.contentHash,
      promptVersion: PROMPT_VERSION,
      pipelineVersion: ANNOTATION_PIPELINE_VERSION,
      inputFingerprint: meta.annInputFingerprint,
    },
    prefetchedKeys,
  );
}

/** 列表「已标注」徽章:当前内容下确有可用标注(任何模型生成的)。只读，不做迁移写入。 */
export async function hasCurrentAnnotationCache(
  store: KVStore,
  script: ScriptDoc,
  prefetchedKeys?: readonly string[],
): Promise<boolean> {
  if (prefetchedKeys && prefetchedKeys.length === 0) return false;
  return hasCurrentAnnotationCacheForIdentity(store, await annotationCacheIdentity(script), prefetchedKeys);
}

/** v1/v2/v3/v4 或多模型缓存并存时，后台按键前缀提取 scriptId 去重统计，避免全量读盘。 */
export async function countAnnotatedScripts(store: KVStore): Promise<number> {
  const scriptIds = new Set<string>();
  const prefix = `${NAMESPACE}:`;
  for (const key of await store.list(prefix)) {
    const sep = key.indexOf(":", prefix.length);
    if (sep > prefix.length) {
      scriptIds.add(key.slice(prefix.length, sep));
    } else {
      const doc = await getJson<AnnotationDoc>(store, key);
      if (doc?.scriptId) scriptIds.add(doc.scriptId);
    }
  }
  return scriptIds.size;
}

/**
 * 启动清理(幂等):当前可用的那份放到 v4 键,同一剧本名下其他的删掉;一份可用的都没有
 * (提示词升级后还没重标)时只留最新一份。剧本本体不在、或还没按新解析器重解析的不动。
 * 返回删了几份。
 */
export async function consolidateAnnotations(store: KVStore, id: string, keys?: readonly string[]): Promise<number> {
  return withScriptLifecycle(store, id, async () => {
    const script = await readCachedScriptDoc(store, id);
    if (script?.id !== id || script.parserVersion !== PARSER_VERSION) return 0;
    const entries = await listScriptEntries<AnnotationDoc>(store, NAMESPACE, id, keys);
    if (entries.length === 0) return 0;
    const identity = await annotationCacheIdentity(script);
    const key = await annotationCacheKey(id, identity);
    // 快照只给出候选键。锁内重读值，若其间刚生成了正式键，交给下次清理。
    if (keys && !keys.includes(key) && await store.get(key) !== null) return 0;
    const best = entries.filter((entry) => isAnnotationCacheValid(entry.doc, identity)).sort(preferAnnotation)[0];
    evictAnnotationMemo(store, id);
    if (!best) return pruneOtherEntries(store, NAMESPACE, id, entries.slice().sort(newestFirst)[0].key, keys);
    if (best.key !== key) await putJson(store, key, best.doc);
    await syncAnnotationMeta(store, id, key, best.doc);
    return pruneOtherEntries(store, NAMESPACE, id, key, keys);
  });
}

/**
 * 标注缓存写入决策。
 * - force 是原子替换：失败、断连、未标完都不碰旧 canonical。
 * - incomplete 不得覆盖 complete。
 * - completed 与断连竞态时不提交 final。
 */
export function annotationCacheDecision(input: {
  force: boolean;
  aborted: boolean;
  outcome: AnnotationCacheOutcome;
  docComplete: boolean;
  existingComplete: boolean;
  existing?: boolean;
}): AnnotationCacheDecision {
  if (input.outcome === "completed") {
    if (input.aborted) return "preserve";
    if (!input.docComplete && (input.existingComplete || (input.force && input.existing))) return "preserve";
    return "commit-final";
  }
  if (input.force || input.existingComplete) return "preserve";
  return "save-partial";
}

export const decideAnnotationCacheAction = annotationCacheDecision;

/** 退款与可续标进度必须互斥。 */
export function interruptionSettlement(input: {
  charged: boolean;
  newItemCount: number;
}): "save-partial" | "refund" | "none" {
  if (input.newItemCount > 0) return "save-partial";
  return input.charged ? "refund" : "none";
}

export async function persistAnnotationCache(
  store: KVStore,
  cacheKey: string,
  doc: AnnotationDoc,
  input: {
    force: boolean; aborted: boolean; outcome: AnnotationCacheOutcome;
    generation?: ScriptGenerationToken;
    signal?: AbortSignal;
    beginCommit?: () => boolean;
    hadExisting?: boolean;
  },
): Promise<AnnotationCacheDecision> {
  const generation = input.generation ?? { store, id: doc.scriptId, epoch: 0 };
  if (generation.id !== doc.scriptId) throw new ScriptUnavailableError();
  return withCurrentScriptGeneration(store, generation, async () => {
    const current = await requireScript(store, doc.scriptId);
    const inputFingerprint = await annotationInputFingerprint(current);
    const expectedIdentity: AnnotationCacheIdentity = {
      scriptId: current.id,
      contentHash: doc.contentHash,
      promptVersion: doc.promptVersion,
      pipelineVersion: pipelineVersionOf(doc.configFingerprint) ?? Number.NaN,
      inputFingerprint,
    };
    if (
      current.contentHash !== doc.contentHash ||
      (doc.inputFingerprint !== undefined && doc.inputFingerprint !== inputFingerprint) ||
      cacheKey !== await annotationCacheKey(doc.scriptId, expectedIdentity)
    ) throw new ScriptUnavailableError();

    const stored = await getJson<AnnotationDoc>(store, cacheKey);
    const existing = isAnnotationCacheValid(stored, expectedIdentity) ? stored : null;
    const decision = annotationCacheDecision({
      force: input.force,
      aborted: input.aborted,
      outcome: input.outcome,
      docComplete: isAnnotationDocComplete(doc),
      existingComplete: isAnnotationDocComplete(existing),
      existing: !!stored || input.hadExisting,
    });
    if (decision !== "preserve") {
      const savedDoc = { ...doc, inputFingerprint };
      input.signal?.throwIfAborted();
      if (input.beginCommit && !input.beginCommit()) throw new DOMException("标注已取消", "AbortError");
      await putJson(store, cacheKey, savedDoc);
      evictAnnotationMemo(store, doc.scriptId);
      // 只有首次出现有效标注或正式提交时才失效书架列表快照，避免长本检查点反复清空全站书架缓存。
      if (!existing || decision === "commit-final") invalidateLibraryReads(store);
      await syncAnnotationMeta(store, doc.scriptId, cacheKey, savedDoc);
    }
    // 每本只留最新一份:标完才删别的(旧模型、旧提示词的),续标进度不删,中途放弃时旧标注还在。
    if (decision === "commit-final") await pruneOtherEntries(store, NAMESPACE, doc.scriptId, cacheKey);
    return decision;
  });
}
