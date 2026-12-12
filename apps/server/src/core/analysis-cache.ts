import { sha256Hex } from "./hash.ts";
import { ANALYSIS_PIPELINE_VERSION, buildAnalysisContext } from "./analyzer.ts";
import { type CacheEntry, listScriptEntries, newestFirst, pipelineVersionOf, pruneOtherEntries } from "./latest-cache.ts";
import { PARSER_VERSION } from "./parser.ts";
import { ANALYSIS_PROMPT_VERSION, buildAnalysisInstruction } from "./prompt.ts";
import { getJson, putJson, type KVStore } from "../storage/types.ts";
import type { AnalysisDoc, ScriptDoc } from "../types.ts";
import { readCachedScriptDoc, scriptSnapshotEpoch, ScriptUnavailableError, type ScriptGenerationToken, withCurrentScriptGeneration, withScriptLifecycle, withScriptRead } from "./script-lifecycle.ts";

const ANALYSIS_NAMESPACE = "an";

export interface AnalysisCacheIdentity {
  epoch?: number;
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  /** 分析流水线版本(文档里存在 configFingerprint 末尾的 `|pipeline:N`) */
  pipelineVersion: number;
  /**
   * null:正式缓存(an:),任何模型生成的都算,换模型后旧分析照常可读,重新分析时覆盖。
   * 评估缓存(eval-an:)填具体指纹,只认同一模型。
   */
  configFingerprint: string | null;
  inputFingerprint: string;
  truncated: boolean;
  key: string;
  /** 同一模型的 v1 键(评估缓存用);正式缓存的旧代键靠扫描 */
  legacyKey: string | null;
}

/** v2 生成键：完整内容、提示词、模型流水线与实际输入共同参与 SHA-256。 */
export async function versionedAnalysisCacheKey(
  ns: string,
  id: string,
  contentHash: string,
  promptVersion: number,
  configFingerprint: string,
  inputFingerprint: string,
): Promise<string> {
  const identity = await sha256Hex(JSON.stringify([
    contentHash,
    promptVersion,
    configFingerprint,
    inputFingerprint,
  ]));
  return `${ns}:${id}:v2:${identity}`;
}

/** v1 兼容键：内容和生成身份都只保留了短哈希。 */
export async function legacyVersionedAnalysisCacheKey(
  ns: string,
  id: string,
  contentHash: string,
  promptVersion: number,
  configFingerprint: string,
  inputFingerprint = "",
): Promise<string> {
  const identity = await sha256Hex(JSON.stringify([promptVersion, configFingerprint, inputFingerprint]));
  return `${ns}:${id}:${contentHash.slice(0, 8)}:${identity.slice(0, 12)}`;
}

const analysisInputFpMemo = new WeakMap<ScriptDoc, Promise<string>>();
const analysisIdentityMemo = new WeakMap<ScriptDoc, Promise<AnalysisCacheIdentity>>();

function analysisInputFingerprint(doc: ScriptDoc): Promise<string> {
  let cached = analysisInputFpMemo.get(doc);
  if (!cached) {
    cached = sha256Hex(JSON.stringify([buildAnalysisContext(doc), buildAnalysisInstruction(doc)])).catch((err) => {
      if (analysisInputFpMemo.get(doc) === cached) analysisInputFpMemo.delete(doc);
      throw err;
    });
    analysisInputFpMemo.set(doc, cached);
  }
  return cached;
}

/** 按模型区分的身份:评估脚本比较不同模型时用(eval-an:),正式缓存用 analysisCacheIdentity。 */
export async function versionedAnalysisCacheIdentity(
  namespace: string,
  doc: ScriptDoc,
  configFingerprint: string,
): Promise<AnalysisCacheIdentity> {
  const inputFingerprint = await analysisInputFingerprint(doc);
  const legacyInputFingerprint = await sha256Hex(buildAnalysisContext(doc));
  const currentArgs = [
    namespace,
    doc.id,
    doc.contentHash,
    ANALYSIS_PROMPT_VERSION,
    configFingerprint,
    inputFingerprint,
  ] as const;
  const legacyArgs = [
    namespace,
    doc.id,
    doc.contentHash,
    ANALYSIS_PROMPT_VERSION,
    configFingerprint,
    legacyInputFingerprint,
  ] as const;
  return {
    scriptId: doc.id,
    epoch: scriptSnapshotEpoch(doc),
    contentHash: doc.contentHash,
    promptVersion: ANALYSIS_PROMPT_VERSION,
    pipelineVersion: ANALYSIS_PIPELINE_VERSION,
    configFingerprint,
    inputFingerprint,
    truncated: doc.maybeTruncated,
    key: await versionedAnalysisCacheKey(...currentArgs),
    legacyKey: await legacyVersionedAnalysisCacheKey(...legacyArgs),
  };
}

/** 正式缓存身份:不含模型,v3 键;内容、提示词、流水线版本或实际输入变了才失效。 */
export function analysisCacheIdentity(doc: ScriptDoc): Promise<AnalysisCacheIdentity> {
  let cached = analysisIdentityMemo.get(doc);
  if (!cached) {
    cached = (async () => {
      const inputFingerprint = await analysisInputFingerprint(doc);
      const digest = await sha256Hex(JSON.stringify([
        doc.contentHash,
        ANALYSIS_PROMPT_VERSION,
        ANALYSIS_PIPELINE_VERSION,
        inputFingerprint,
      ]));
      return {
        scriptId: doc.id,
        epoch: scriptSnapshotEpoch(doc),
        contentHash: doc.contentHash,
        promptVersion: ANALYSIS_PROMPT_VERSION,
        pipelineVersion: ANALYSIS_PIPELINE_VERSION,
        configFingerprint: null,
        inputFingerprint,
        truncated: doc.maybeTruncated,
        key: `${ANALYSIS_NAMESPACE}:${doc.id}:v3:${digest}`,
        legacyKey: null,
      };
    })().catch((err) => {
      if (analysisIdentityMemo.get(doc) === cached) analysisIdentityMemo.delete(doc);
      throw err;
    });
    analysisIdentityMemo.set(doc, cached);
  }
  return cached;
}

function sameGenerator(cachedFingerprint: string | undefined, expected: AnalysisCacheIdentity): boolean {
  return expected.configFingerprint === null
    ? pipelineVersionOf(cachedFingerprint) === expected.pipelineVersion
    : cachedFingerprint === expected.configFingerprint;
}

/**
 * 上一代正式分析(提示词 8 / 流水线 7,还带综合评分和 AI 痕迹)照常可用:现在还显示的简介、人物小传、演绎建议
 * 是按同一套要求写的,不必为了去掉那两项让每本都重新分析一遍。它们的输入指纹按旧指令算,对不上,只核对正文哈希。
 * 重新分析后会被新结果换掉。
 */
const CARRIED_OVER = { promptVersion: 8, pipelineVersion: 7 } as const;

function isCarriedOver(cached: AnalysisDoc, expected: AnalysisCacheIdentity): boolean {
  return expected.configFingerprint === null &&
    cached.promptVersion === CARRIED_OVER.promptVersion &&
    pipelineVersionOf(cached.configFingerprint) === CARRIED_OVER.pipelineVersion;
}

function validAnalysis(doc: AnalysisDoc): boolean {
  return typeof doc.overview === "string" && !!doc.overview.trim() &&
    Array.isArray(doc.characters) && doc.characters.every(person =>
      typeof person?.name === "string" && typeof person.profile === "string") &&
    Array.isArray(doc.performanceTips) && doc.performanceTips.every(tip => typeof tip === "string") &&
    (doc.truncated === undefined || typeof doc.truncated === "boolean");
}

export function isAnalysisCacheValid(
  cached: AnalysisDoc | null | undefined,
  expected: AnalysisCacheIdentity,
): cached is AnalysisDoc & { inputFingerprint: string } {
  if (
    !cached || !validAnalysis(cached) ||
    cached.scriptId !== expected.scriptId ||
    cached.contentHash !== expected.contentHash ||
    (cached.truncated ?? false) !== expected.truncated ||
    typeof cached.inputFingerprint !== "string"
  ) return false;
  if (isCarriedOver(cached, expected)) return true;
  return cached.promptVersion === expected.promptVersion &&
    sameGenerator(cached.configFingerprint, expected) &&
    cached.inputFingerprint === expected.inputFingerprint;
}

function isLegacyAnalysisCacheValid(
  cached: AnalysisDoc | null | undefined,
  expected: AnalysisCacheIdentity,
): cached is AnalysisDoc {
  return Boolean(
    cached && validAnalysis(cached) &&
      cached.scriptId === expected.scriptId &&
      cached.contentHash === expected.contentHash &&
      cached.promptVersion === expected.promptVersion &&
      sameGenerator(cached.configFingerprint, expected) &&
      (cached.truncated ?? false) === expected.truncated &&
      (cached.inputFingerprint === undefined || cached.inputFingerprint === expected.inputFingerprint),
  );
}

/** 同一剧本名下按旧规则(按模型分开)存的各份里,挑当前仍可用、最新的一份 */
async function bestLegacyAnalysis(
  store: KVStore,
  expected: AnalysisCacheIdentity,
): Promise<CacheEntry<AnalysisDoc> | null> {
  const ns = expected.key.slice(0, expected.key.indexOf(":"));
  const valid = (await listScriptEntries<AnalysisDoc>(store, ns, expected.scriptId))
    .filter((entry) => entry.key !== expected.key && isAnalysisCacheValid(entry.doc, expected))
    .sort(newestFirst);
  return valid[0] ?? null;
}

async function analysisStillCurrent(store: KVStore, expected: AnalysisCacheIdentity): Promise<boolean> {
  const doc = await readCachedScriptDoc(store, expected.scriptId);
  if (doc?.id !== expected.scriptId || doc.contentHash !== expected.contentHash ||
      scriptSnapshotEpoch(doc) !== (expected.epoch ?? 0) || doc.maybeTruncated !== expected.truncated) return false;
  const actual = expected.configFingerprint === null
    ? await analysisCacheIdentity(doc)
    : await versionedAnalysisCacheIdentity(expected.key.split(":")[0]!, doc, expected.configFingerprint);
  return actual.key === expected.key && actual.inputFingerprint === expected.inputFingerprint &&
    actual.pipelineVersion === expected.pipelineVersion && actual.promptVersion === expected.promptVersion;
}

/**
 * 精确读取当前键。正式缓存未命中时从旧代键(任意模型)里挑可用的一份;评估缓存回退同一模型的 v1 键。
 * 命中旧键时补齐输入指纹并 best-effort 复制到当前键。sourceKey 是实际读到的键。
 */
export async function loadAnalysisCacheState(
  store: KVStore,
  expected: AnalysisCacheIdentity,
  options: { migrate?: boolean; currentOnly?: boolean } = {},
): Promise<{ doc: AnalysisDoc | null; scriptCurrent: boolean; sourceKey: string | null }> {
  const result = await withScriptRead(store, expected.scriptId, async () => {
    if (!(await analysisStillCurrent(store, expected))) {
      return { doc: null, scriptCurrent: false, sourceKey: null, migrateDoc: null as (AnalysisDoc & { inputFingerprint: string }) | null };
    }
    const current = await getJson<AnalysisDoc>(store, expected.key);
    if (isAnalysisCacheValid(current, expected)) {
      return { doc: current, scriptCurrent: true, sourceKey: expected.key, migrateDoc: null };
    }

    if (options.currentOnly) return { doc: null, scriptCurrent: true, sourceKey: null, migrateDoc: null };
    let found: CacheEntry<AnalysisDoc> | null = null;
    if (expected.legacyKey !== null) {
      const legacy = await getJson<AnalysisDoc>(store, expected.legacyKey);
      if (isLegacyAnalysisCacheValid(legacy, expected)) found = { key: expected.legacyKey, doc: legacy };
    } else {
      found = await bestLegacyAnalysis(store, expected);
    }
    if (!found) return { doc: null, scriptCurrent: true, sourceKey: null, migrateDoc: null };
    const migrated: AnalysisDoc & { inputFingerprint: string } = {
      ...found.doc,
      inputFingerprint: expected.inputFingerprint,
    };
    return {
      doc: migrated,
      scriptCurrent: true,
      sourceKey: found.key,
      migrateDoc: options.migrate !== false ? migrated : null,
    };
  });
  // 迁移是 best-effort：仅在命中旧键时才短持独占锁回写新键，普通读取全程共享读锁。
  if (result.migrateDoc) {
    await withScriptLifecycle(store, expected.scriptId, async () => {
      if (await analysisStillCurrent(store, expected) && await store.get(expected.key) === null) {
        await putJson(store, expected.key, result.migrateDoc!);
      }
    }).catch(() => {});
  }
  return { doc: result.doc, scriptCurrent: result.scriptCurrent, sourceKey: result.sourceKey };
}

export async function loadAnalysisCache(
  store: KVStore,
  expected: AnalysisCacheIdentity,
  options: { migrate?: boolean } = {},
): Promise<AnalysisDoc | null> {
  return (await loadAnalysisCacheState(store, expected, options)).doc;
}

/** 新分析结果只能通过该边界写入，避免遗漏完整输入指纹。 */
export async function persistAnalysisCache(
  store: KVStore,
  expected: AnalysisCacheIdentity,
  result: AnalysisDoc,
  generation: ScriptGenerationToken = { store, id: expected.scriptId, epoch: expected.epoch ?? 0 },
  signal?: AbortSignal,
): Promise<AnalysisDoc & { inputFingerprint: string }> {
  if (
    generation.id !== expected.scriptId ||
    (result.inputFingerprint !== undefined && result.inputFingerprint !== expected.inputFingerprint) ||
    result.scriptId !== expected.scriptId ||
    result.contentHash !== expected.contentHash ||
    result.promptVersion !== expected.promptVersion ||
    !sameGenerator(result.configFingerprint, expected) ||
    (result.truncated ?? false) !== expected.truncated
  ) {
    throw new Error("分析结果与缓存身份不匹配");
  }
  return withCurrentScriptGeneration(store, generation, async () => {
    if (!await analysisStillCurrent(store, expected)) throw new ScriptUnavailableError();
    const persisted: AnalysisDoc & { inputFingerprint: string } = {
      ...result,
      inputFingerprint: expected.inputFingerprint,
    };
    signal?.throwIfAborted();
    await putJson(store, expected.key, persisted);
    // 正式缓存每本只留最新一份(旧模型、旧提示词的删掉);评估缓存按模型、按轮次并存,不动。
    if (expected.configFingerprint === null) {
      await pruneOtherEntries(store, ANALYSIS_NAMESPACE, expected.scriptId, expected.key);
    }
    return persisted;
  });
}

/**
 * 启动清理(幂等):当前可用的最新一份放到 v3 键,同一剧本名下其他的删掉;一份可用的都没有
 * (提示词升级后还没重新分析)时只留最新一份。剧本本体不在、或还没按新解析器重解析的不动。
 * 返回删了几份。
 */
export async function consolidateAnalyses(store: KVStore, id: string, keys?: readonly string[]): Promise<number> {
  return withScriptLifecycle(store, id, async () => {
    const script = await readCachedScriptDoc(store, id);
    if (script?.id !== id || script.parserVersion !== PARSER_VERSION) return 0;
    const entries = await listScriptEntries<AnalysisDoc>(store, ANALYSIS_NAMESPACE, id, keys);
    if (entries.length === 0) return 0;
    const expected = await analysisCacheIdentity(script);
    // 快照只给出候选键。锁内重读值，若其间刚生成了正式键，交给下次清理。
    if (keys && !keys.includes(expected.key) && await store.get(expected.key) !== null) return 0;
    const best = entries.filter((entry) => isAnalysisCacheValid(entry.doc, expected)).sort(newestFirst)[0];
    if (!best) return pruneOtherEntries(store, ANALYSIS_NAMESPACE, id, entries.slice().sort(newestFirst)[0].key, keys);
    if (best.key !== expected.key) await putJson(store, expected.key, best.doc);
    return pruneOtherEntries(store, ANALYSIS_NAMESPACE, id, expected.key, keys);
  });
}

/** v1/v2/v3 并存或多模型缓存并存时，后台按键前缀提取 scriptId 去重，避免全量读盘。 */
export async function countAnalyzedScripts(store: KVStore): Promise<number> {
  const scriptIds = new Set<string>();
  const prefix = `${ANALYSIS_NAMESPACE}:`;
  for (const key of await store.list(prefix)) {
    const sep = key.indexOf(":", prefix.length);
    if (sep > prefix.length) {
      scriptIds.add(key.slice(prefix.length, sep));
    } else {
      const doc = await getJson<AnalysisDoc>(store, key);
      if (doc?.scriptId) scriptIds.add(doc.scriptId);
    }
  }
  return scriptIds.size;
}

export interface AnalysisFlight<T, P = never> {
  controller: AbortController;
  promise: Promise<T>;
  subscribers: number;
  settled: boolean;
  latest?: P;
  listeners: Set<(progress: P) => void>;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("分析请求已取消", "AbortError");
}

type FlightSettlement<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected" };

/** 已取消的旧生成仍可能在退配额；等待它结算，但不让旧失败污染新请求。 */
function waitForFlightSettlement<T, P>(
  flight: AnalysisFlight<T, P>,
  subscriberSignal?: AbortSignal,
): Promise<FlightSettlement<T>> {
  subscriberSignal?.throwIfAborted();
  return new Promise<FlightSettlement<T>>((resolve, reject) => {
    let active = true;
    const cleanup = () => {
      if (!active) return false;
      active = false;
      subscriberSignal?.removeEventListener("abort", onAbort);
      return true;
    };
    const onAbort = () => {
      if (!cleanup()) return;
      reject(abortReason(subscriberSignal!));
    };
    subscriberSignal?.addEventListener("abort", onAbort, { once: true });
    if (subscriberSignal?.aborted) {
      onAbort();
      return;
    }
    void flight.promise.then(
      (value) => {
        if (cleanup()) resolve({ status: "fulfilled", value });
      },
      () => {
        if (cleanup()) resolve({ status: "rejected" });
      },
    );
  });
}

function createAnalysisFlight<T, P>(
  inflight: Map<string, AnalysisFlight<T, P>>,
  key: string,
  generate: (signal: AbortSignal, publish: (progress: P) => void) => Promise<T>,
): AnalysisFlight<T, P> {
  const controller = new AbortController();
  let start!: () => void;
  const promise = new Promise<T>((resolve, reject) => {
    start = () => {
      try {
        resolve(generate(controller.signal, (progress) => {
          flight.latest = progress;
          for (const listener of flight.listeners) listener(progress);
        }));
      } catch (error) {
        reject(error);
      }
    };
  });
  const flight: AnalysisFlight<T, P> = { controller, promise, subscribers: 0, settled: false, listeners: new Set() };
  // 先登记再调用 generate，避免 generate 同步重入时启动第二份任务。
  inflight.set(key, flight);
  start();
  void promise.then(
    () => {
      flight.settled = true;
      if (inflight.get(key) === flight) inflight.delete(key);
    },
    () => {
      flight.settled = true;
      if (inflight.get(key) === flight) inflight.delete(key);
    },
  );
  return flight;
}

/**
 * 同一缓存键只运行一次模型请求。每个订阅者可独立取消等待；仅最后一个活跃
 * 订阅者离开时才取消共享生成。共享任务成功或失败后都会释放，且失败始终有
 * rejection handler，避免所有订阅者已离开时产生 unhandled rejection。
 */
export async function runAnalysisSingleFlight<T, P = never>(
  inflight: Map<string, AnalysisFlight<T, P>>,
  key: string,
  generate: (signal: AbortSignal, publish: (progress: P) => void) => Promise<T>,
  subscriberSignal?: AbortSignal,
  onProgress?: (progress: P) => void,
): Promise<T> {
  let flight: AnalysisFlight<T, P> | undefined;
  for (;;) {
    subscriberSignal?.throwIfAborted();
    flight = inflight.get(key);
    if (!flight?.controller.signal.aborted) break;
    // 旧生成可能仍在退款或清理资源。不能提早删 map / 启动下一份生成，否则
    // 会出现同 key 双跑，limit=1 时新请求还会在旧退款前误报配额耗尽。
    const settlement = await waitForFlightSettlement(flight, subscriberSignal);
    if (settlement.status === "fulfilled") return settlement.value;
  }
  flight ??= createAnalysisFlight(inflight, key, generate);
  flight.subscribers += 1;

  return new Promise<T>((resolve, reject) => {
    let active = true;
    const leave = (reason?: unknown) => {
      if (!active) return;
      active = false;
      subscriberSignal?.removeEventListener("abort", onAbort);
      if (onProgress) flight.listeners.delete(onProgress);
      flight.subscribers -= 1;
      if (flight.subscribers === 0 && !flight.settled && !flight.controller.signal.aborted) {
        flight.controller.abort(reason ?? new DOMException("分析请求已取消", "AbortError"));
      }
    };
    const onAbort = () => {
      const reason = abortReason(subscriberSignal!);
      leave(reason);
      reject(reason);
    };

    subscriberSignal?.addEventListener("abort", onAbort, { once: true });
    // 覆盖检查与注册监听之间发生取消的边界情况。
    if (subscriberSignal?.aborted) {
      onAbort();
      return;
    }
    if (onProgress) {
      flight.listeners.add(onProgress);
      if (flight.latest !== undefined) onProgress(flight.latest);
    }

    void flight.promise.then(
      (result) => {
        if (!active) return;
        leave();
        resolve(result);
      },
      (error) => {
        if (!active) return;
        leave();
        reject(error);
      },
    );
  });
}
