import { getJson, putJson, type KVStore } from "../storage/types.ts";
import type { AnnotationDoc, ScriptDoc } from "../types.ts";
import { sha256Hex } from "./hash.ts";
import { ANNOTATION_PIPELINE_VERSION } from "./annotator.ts";
import { PARSER_VERSION } from "./parser.ts";
import { type CacheEntry, listScriptEntries, newestFirst, pipelineVersionOf, pruneOtherEntries } from "./latest-cache.ts";
import { buildScriptContext, PROMPT_VERSION } from "./prompt.ts";
import { requireScript, ScriptUnavailableError, withScriptLifecycle } from "./script-lifecycle.ts";

export type AnnotationCacheOutcome = "checkpoint" | "failed" | "completed";
export type AnnotationCacheDecision = "preserve" | "save-partial" | "commit-final";

export interface AnnotationCacheIdentity {
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  /** 标注流水线版本(文档里存在 configFingerprint 末尾的 `|pipeline:N`) */
  pipelineVersion: number;
  inputFingerprint: string;
}

const NAMESPACE = "ann";

/** v1 兼容键：只含 contentHash 前缀，因此同一剧本只能容纳一个模型配置。 */
export const legacyAnnotationKey = (id: string, contentHash: string): string =>
  `ann:${id}:${contentHash.slice(0, 8)}`;

const INPUT_FP_CACHE_MAX = 1000;
const inputFingerprintMemo = new Map<string, string>();
const annValidMemo = new WeakMap<KVStore, Map<string, { raw: string; identityKey: string; valid: boolean }>>();

function inputMemoKey(doc: ScriptDoc): string {
  return `${doc.id}\0${doc.contentHash}\0${doc.title}\0${doc.description}\0${doc.roles.map((r) => r.name).join("\u0001")}`;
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
export async function annotationCacheIdentity(doc: ScriptDoc): Promise<AnnotationCacheIdentity> {
  return {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: PROMPT_VERSION,
    pipelineVersion: ANNOTATION_PIPELINE_VERSION,
    inputFingerprint: await annotationInputFingerprint(doc),
  };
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
      doc.inputFingerprint === expected.inputFingerprint,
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
  const valid = (await listScriptEntries<AnnotationDoc>(store, NAMESPACE, id))
    .filter((entry) => entry.key !== skipKey && isAnnotationCacheValid(entry.doc, identity))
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
  return withScriptLifecycle(store, id, async () => {
    if (id !== identity.scriptId || !(await currentScriptMatches(store, identity))) {
      return { key, doc: null, scriptCurrent: false };
    }
    const current = await getJson<AnnotationDoc>(store, key);
    const validCurrent = isAnnotationCacheValid(current, identity) ? current : null;
    if (currentOnly || isAnnotationDocComplete(validCurrent)) return { key, doc: validCurrent, scriptCurrent: true };
    const legacy = await bestLegacyAnnotation(store, id, identity, key);
    if (!legacy || (validCurrent && preferAnnotation({ key, doc: validCurrent }, { key, doc: legacy }) <= 0)) {
      return { key, doc: validCurrent, scriptCurrent: true };
    }
    // 迁移只是读取旁路的优化；新键暂时不可写时仍返回已验证旧缓存。旧代键由启动清理删除。
    await putJson(store, key, legacy).catch(() => {});
    return { key, doc: legacy, scriptCurrent: true };
  });
}

async function isStoredAnnotationValid(
  store: KVStore,
  key: string,
  identity: AnnotationCacheIdentity,
  identityKey: string,
): Promise<boolean> {
  const raw = await store.get(key);
  if (!raw) return false;
  let byKey = annValidMemo.get(store);
  const hit = byKey?.get(key);
  if (hit && hit.raw === raw && hit.identityKey === identityKey) return hit.valid;
  let parsed: AnnotationDoc | null = null;
  try {
    parsed = JSON.parse(raw) as AnnotationDoc;
  } catch {
    parsed = null;
  }
  const valid = isAnnotationCacheValid(parsed, identity);
  if (!byKey) {
    byKey = new Map();
    annValidMemo.set(store, byKey);
  }
  if (byKey.size >= INPUT_FP_CACHE_MAX) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) byKey.delete(oldest);
  }
  byKey.set(key, { raw, identityKey, valid });
  return valid;
}

/** 列表「已标注」徽章:当前内容下确有可用标注(任何模型生成的)。只读，不做迁移写入。 */
export async function hasCurrentAnnotationCache(
  store: KVStore,
  script: ScriptDoc,
  prefetchedKeys?: readonly string[],
): Promise<boolean> {
  if (prefetchedKeys && prefetchedKeys.length === 0) return false;
  const identity = await annotationCacheIdentity(script);
  const key = await annotationCacheKey(script.id, identity);
  const identityKey = `${identity.contentHash}|${identity.promptVersion}|${identity.pipelineVersion}|${identity.inputFingerprint}`;
  if (prefetchedKeys) {
    if (prefetchedKeys.includes(key) && await isStoredAnnotationValid(store, key, identity, identityKey)) return true;
    for (const candidate of prefetchedKeys) {
      if (candidate === key) continue;
      if (await isStoredAnnotationValid(store, candidate, identity, identityKey)) return true;
    }
    return false;
  }
  if (await isStoredAnnotationValid(store, key, identity, identityKey)) return true;
  return (await bestLegacyAnnotation(store, script.id, identity, key)) !== null;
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
export async function consolidateAnnotations(store: KVStore, id: string): Promise<number> {
  return withScriptLifecycle(store, id, async () => {
    const script = await getJson<ScriptDoc>(store, `script:${id}`);
    if (script?.id !== id || script.parserVersion !== PARSER_VERSION) return 0;
    const entries = await listScriptEntries<AnnotationDoc>(store, NAMESPACE, id);
    if (entries.length === 0) return 0;
    const identity = await annotationCacheIdentity(script);
    const key = await annotationCacheKey(id, identity);
    const best = entries.filter((entry) => isAnnotationCacheValid(entry.doc, identity)).sort(preferAnnotation)[0];
    if (!best) return pruneOtherEntries(store, NAMESPACE, id, entries.slice().sort(newestFirst)[0].key);
    if (best.key !== key) await putJson(store, key, best.doc);
    return pruneOtherEntries(store, NAMESPACE, id, key);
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
}): AnnotationCacheDecision {
  if (input.outcome === "completed") {
    if (input.aborted) return "preserve";
    if (!input.docComplete && input.existingComplete) return "preserve";
    return "commit-final";
  }
  if (input.force || input.existingComplete) return "preserve";
  return "save-partial";
}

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
  input: { force: boolean; aborted: boolean; outcome: AnnotationCacheOutcome },
): Promise<AnnotationCacheDecision> {
  return withScriptLifecycle(store, doc.scriptId, async () => {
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

    const existing = await getJson<AnnotationDoc>(store, cacheKey);
    const decision = annotationCacheDecision({
      force: input.force,
      aborted: input.aborted,
      outcome: input.outcome,
      docComplete: isAnnotationDocComplete(doc),
      existingComplete: isAnnotationDocComplete(existing),
    });
    if (decision !== "preserve") {
      await putJson(store, cacheKey, { ...doc, inputFingerprint });
    }
    // 每本只留最新一份:标完才删别的(旧模型、旧提示词的),续标进度不删,中途放弃时旧标注还在。
    if (decision === "commit-final") await pruneOtherEntries(store, NAMESPACE, doc.scriptId, cacheKey);
    return decision;
  });
}
