import { getJson, putJson, type KVStore } from "../storage/types.ts";
import type { AnnotationDoc, ScriptDoc } from "../types.ts";
import { sha256Hex } from "./hash.ts";
import { buildScriptContext, PROMPT_VERSION } from "./prompt.ts";
import { requireScript, ScriptUnavailableError, withScriptLifecycle } from "./script-lifecycle.ts";

export type AnnotationCacheOutcome = "checkpoint" | "failed" | "completed";
export type AnnotationCacheDecision = "preserve" | "save-partial" | "commit-final";

export interface AnnotationCacheIdentity {
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  configFingerprint: string;
  inputFingerprint: string;
}

/** v1 兼容键：只含 contentHash 前缀，因此同一剧本只能容纳一个模型配置。 */
export const legacyAnnotationKey = (id: string, contentHash: string): string =>
  `ann:${id}:${contentHash.slice(0, 8)}`;

/**
 * v3 生成键：完整内容、提示词、模型流水线与实际输入共同参与 SHA-256。
 * 不再让旧配置的 complete 文档阻挡新配置保存 partial。
 */
export async function annotationInputFingerprint(doc: ScriptDoc): Promise<string> {
  return sha256Hex(buildScriptContext(doc));
}

export async function annotationCacheIdentity(
  doc: ScriptDoc,
  configFingerprint: string,
): Promise<AnnotationCacheIdentity> {
  return {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: PROMPT_VERSION,
    configFingerprint,
    inputFingerprint: await annotationInputFingerprint(doc),
  };
}

/** 新代键使用 v3 前缀，避免与未包含完整输入指纹的旧 v2 混淆。 */
export async function annotationCacheKey(id: string, identity: AnnotationCacheIdentity): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([
    identity.contentHash,
    identity.promptVersion,
    identity.configFingerprint,
    identity.inputFingerprint,
  ]));
  return `ann:${id}:v3:${digest}`;
}

/** v2 兼容键：已有完整生成身份，但尚未纳入实际标注输入。 */
export async function legacyV2AnnotationKey(
  id: string,
  identity: Pick<AnnotationCacheIdentity, "contentHash" | "promptVersion" | "configFingerprint">,
): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([
    identity.contentHash,
    identity.promptVersion,
    identity.configFingerprint,
  ]));
  return `ann:${id}:v2:${digest}`;
}

/** 旧缓存无 complete 字段时视为已完成（历史语义）。 */
export function isAnnotationDocComplete(doc: Pick<AnnotationDoc, "complete"> | null | undefined): boolean {
  return Boolean(doc) && doc!.complete !== false;
}

export function isAnnotationCacheValid(
  doc: AnnotationDoc | null | undefined,
  expected: AnnotationCacheIdentity,
): doc is AnnotationDoc {
  return Boolean(
    doc &&
      doc.scriptId === expected.scriptId &&
      doc.contentHash === expected.contentHash &&
      doc.promptVersion === expected.promptVersion &&
      doc.configFingerprint === expected.configFingerprint &&
      doc.inputFingerprint === expected.inputFingerprint,
  );
}

function hasSafeLegacyInput(
  doc: AnnotationDoc,
  expected: AnnotationCacheIdentity,
): boolean {
  if (
    doc.scriptId !== expected.scriptId ||
    doc.contentHash !== expected.contentHash ||
    doc.promptVersion !== expected.promptVersion ||
    doc.configFingerprint !== expected.configFingerprint
  ) return false;
  // 旧文档只有完成时间，无法证明生成期间标题/简介未刷新；缺指纹必须 miss。
  return doc.inputFingerprint === expected.inputFingerprint;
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

/** 精确读取 v3；安全命中旧 v2/v1 时补齐指纹并 best-effort 复制。 */
export async function loadAnnotationCache(
  store: KVStore,
  id: string,
  identity: AnnotationCacheIdentity,
): Promise<{ key: string; doc: AnnotationDoc | null; scriptCurrent: boolean }> {
  const key = await annotationCacheKey(id, identity);
  return withScriptLifecycle(store, id, async () => {
    if (id !== identity.scriptId || !(await currentScriptMatches(store, identity))) {
      return { key, doc: null, scriptCurrent: false };
    }
    const current = await getJson<AnnotationDoc>(store, key);
    if (isAnnotationCacheValid(current, identity)) return { key, doc: current, scriptCurrent: true };

    const candidates = [
      await legacyV2AnnotationKey(id, identity),
      legacyAnnotationKey(id, identity.contentHash),
    ];
    for (const legacyKey of candidates) {
      const legacy = await getJson<AnnotationDoc>(store, legacyKey);
      if (!legacy || !hasSafeLegacyInput(legacy, identity)) continue;
      const migrated: AnnotationDoc & { inputFingerprint: string } = {
        ...legacy,
        inputFingerprint: identity.inputFingerprint,
      };
      // 迁移只是读取旁路的优化；新键暂时不可写时仍返回已验证旧缓存。
      await putJson(store, key, migrated).catch(() => {});
      return { key, doc: migrated, scriptCurrent: true };
    }
    return { key, doc: null, scriptCurrent: true };
  });
}

/**
 * 列表「已标注」徽章:当前内容 + 当前标注配置指纹下确有缓存(v3,或可安全迁移的 v2/v1)。
 * 换了标注模型后旧配置的缓存打不开，徽章也不再显示。只读，不做迁移写入。
 */
export async function hasCurrentAnnotationCache(
  store: KVStore,
  script: ScriptDoc,
  configFingerprint: string,
): Promise<boolean> {
  const identity = await annotationCacheIdentity(script, configFingerprint);
  const keys = [
    await annotationCacheKey(script.id, identity),
    await legacyV2AnnotationKey(script.id, identity),
    legacyAnnotationKey(script.id, script.contentHash),
  ];
  for (const key of keys) {
    const doc = await getJson<AnnotationDoc>(store, key);
    if (doc && hasSafeLegacyInput(doc, identity)) return true;
  }
  return false;
}

/** 不绑定模型配置:当前剧本内容是否有过任何标注(无配置指纹时的兜底)。 */
export async function hasAnnotationArtifacts(store: KVStore, script: ScriptDoc): Promise<boolean> {
  const inputFingerprint = await annotationInputFingerprint(script);
  for (const key of await store.list(`ann:${script.id}:`)) {
    const doc = await getJson<AnnotationDoc>(store, key);
    if (!doc || doc.contentHash !== script.contentHash) continue;
    if (doc.inputFingerprint === inputFingerprint) return true;
  }
  return false;
}

/** v1/v2/v3 或多模型缓存并存时，后台仍按“已标注剧本数”去重统计。 */
export async function countAnnotatedScripts(store: KVStore): Promise<number> {
  const scriptIds = new Set<string>();
  for (const key of await store.list("ann:")) {
    const doc = await getJson<AnnotationDoc>(store, key);
    if (doc?.scriptId) scriptIds.add(doc.scriptId);
  }
  return scriptIds.size;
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
      configFingerprint: doc.configFingerprint,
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
    return decision;
  });
}
