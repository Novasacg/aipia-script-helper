import { sha256Hex } from "./hash.ts";
import { buildAnalysisContext } from "./analyzer.ts";
import { ANALYSIS_PROMPT_VERSION, buildAnalysisInstruction } from "./prompt.ts";
import { getJson, putJson, type KVStore } from "../storage/types.ts";
import type { AnalysisDoc, ScriptDoc } from "../types.ts";
import { isCurrentScript, requireCurrentScript, withScriptLifecycle } from "./script-lifecycle.ts";

const ANALYSIS_NAMESPACE = "an";

export interface AnalysisCacheIdentity {
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  configFingerprint: string;
  inputFingerprint: string;
  truncated: boolean;
  key: string;
  legacyKey: string;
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

export async function versionedAnalysisCacheIdentity(
  namespace: string,
  doc: ScriptDoc,
  configFingerprint: string,
): Promise<AnalysisCacheIdentity> {
  const context = buildAnalysisContext(doc);
  const inputFingerprint = await sha256Hex(JSON.stringify([
    context,
    buildAnalysisInstruction(doc),
  ]));
  const legacyInputFingerprint = await sha256Hex(context);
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
    contentHash: doc.contentHash,
    promptVersion: ANALYSIS_PROMPT_VERSION,
    configFingerprint,
    inputFingerprint,
    truncated: doc.maybeTruncated,
    key: await versionedAnalysisCacheKey(...currentArgs),
    legacyKey: await legacyVersionedAnalysisCacheKey(...legacyArgs),
  };
}

export async function analysisCacheIdentity(
  doc: ScriptDoc,
  configFingerprint: string,
): Promise<AnalysisCacheIdentity> {
  return versionedAnalysisCacheIdentity(ANALYSIS_NAMESPACE, doc, configFingerprint);
}

export async function analysisCacheKey(doc: ScriptDoc, configFingerprint: string): Promise<string> {
  return (await analysisCacheIdentity(doc, configFingerprint)).key;
}

export function isAnalysisCacheValid(
  cached: AnalysisDoc | null | undefined,
  expected: AnalysisCacheIdentity,
): cached is AnalysisDoc & { inputFingerprint: string } {
  return Boolean(
    cached &&
      cached.scriptId === expected.scriptId &&
      cached.contentHash === expected.contentHash &&
      cached.promptVersion === expected.promptVersion &&
      cached.configFingerprint === expected.configFingerprint &&
      cached.inputFingerprint === expected.inputFingerprint &&
      (cached.truncated ?? false) === expected.truncated,
  );
}

function isLegacyAnalysisCacheValid(
  cached: AnalysisDoc | null | undefined,
  expected: AnalysisCacheIdentity,
): cached is AnalysisDoc {
  return Boolean(
    cached &&
      cached.scriptId === expected.scriptId &&
      cached.contentHash === expected.contentHash &&
      cached.promptVersion === expected.promptVersion &&
      cached.configFingerprint === expected.configFingerprint &&
      (cached.truncated ?? false) === expected.truncated &&
      (cached.inputFingerprint === undefined || cached.inputFingerprint === expected.inputFingerprint),
  );
}

/** 精确读取 v2；命中同一身份的 v1 时补齐输入指纹并复制，保留原件用于回滚。 */
export async function loadAnalysisCacheState(
  store: KVStore,
  expected: AnalysisCacheIdentity,
  options: { migrate?: boolean } = {},
): Promise<{ doc: AnalysisDoc | null; scriptCurrent: boolean }> {
  return withScriptLifecycle(store, expected.scriptId, async () => {
    if (!(await isCurrentScript(store, expected.scriptId, expected.contentHash))) {
      return { doc: null, scriptCurrent: false };
    }
    const current = await getJson<AnalysisDoc>(store, expected.key);
    if (isAnalysisCacheValid(current, expected)) return { doc: current, scriptCurrent: true };

    const legacy = await getJson<AnalysisDoc>(store, expected.legacyKey);
    if (!isLegacyAnalysisCacheValid(legacy, expected)) return { doc: null, scriptCurrent: true };
    const migrated: AnalysisDoc & { inputFingerprint: string } = {
      ...legacy,
      inputFingerprint: expected.inputFingerprint,
    };
    // 迁移是 best-effort：新键暂时不可写时，仍应返回已校验的旧缓存。
    if (options.migrate !== false) await putJson(store, expected.key, migrated).catch(() => {});
    return { doc: migrated, scriptCurrent: true };
  });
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
): Promise<AnalysisDoc & { inputFingerprint: string }> {
  if (
    result.scriptId !== expected.scriptId ||
    result.contentHash !== expected.contentHash ||
    result.promptVersion !== expected.promptVersion ||
    result.configFingerprint !== expected.configFingerprint ||
    (result.truncated ?? false) !== expected.truncated
  ) {
    throw new Error("分析结果与缓存身份不匹配");
  }
  return withScriptLifecycle(store, expected.scriptId, async () => {
    await requireCurrentScript(store, expected.scriptId, expected.contentHash);
    const persisted: AnalysisDoc & { inputFingerprint: string } = {
      ...result,
      inputFingerprint: expected.inputFingerprint,
    };
    await putJson(store, expected.key, persisted);
    return persisted;
  });
}

/** v1/v2 并存或多模型缓存并存时，后台仍按“已分析剧本数”去重。 */
export async function countAnalyzedScripts(store: KVStore): Promise<number> {
  const scriptIds = new Set<string>();
  for (const key of await store.list(`${ANALYSIS_NAMESPACE}:`)) {
    const doc = await getJson<AnalysisDoc>(store, key);
    if (doc?.scriptId) scriptIds.add(doc.scriptId);
  }
  return scriptIds.size;
}

export interface AnalysisFlight<T> {
  controller: AbortController;
  promise: Promise<T>;
  subscribers: number;
  settled: boolean;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("分析请求已取消", "AbortError");
}

type FlightSettlement<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected" };

/** 已取消的旧生成仍可能在退配额；等待它结算，但不让旧失败污染新请求。 */
function waitForFlightSettlement<T>(
  flight: AnalysisFlight<T>,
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

function createAnalysisFlight<T>(
  inflight: Map<string, AnalysisFlight<T>>,
  key: string,
  generate: (signal: AbortSignal) => Promise<T>,
): AnalysisFlight<T> {
  const controller = new AbortController();
  let start!: () => void;
  const promise = new Promise<T>((resolve, reject) => {
    start = () => {
      try {
        resolve(generate(controller.signal));
      } catch (error) {
        reject(error);
      }
    };
  });
  const flight: AnalysisFlight<T> = { controller, promise, subscribers: 0, settled: false };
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
export async function runAnalysisSingleFlight<T>(
  inflight: Map<string, AnalysisFlight<T>>,
  key: string,
  generate: (signal: AbortSignal) => Promise<T>,
  subscriberSignal?: AbortSignal,
): Promise<T> {
  let flight: AnalysisFlight<T> | undefined;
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
