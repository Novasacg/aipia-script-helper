import { type KVStore } from "../storage/types.ts";
import type { ScriptDoc } from "../types.ts";
import { ScopedSerialLock } from "./serial-lock.ts";

const lifecycleLocks = new ScopedSerialLock<KVStore, string>();
const lifecycleEpochs = new WeakMap<KVStore, Map<string, number>>();
const SCRIPT_DOC_MEMO_MAX = 500;
const parsedScriptDocMemo = new WeakMap<KVStore, Map<string, { raw: string; doc: ScriptDoc }>>();

/** 按底层存储返回的同一字符串引用做 O(1) 复用,避免打开剧本时并发路由重复 JSON.parse 正文。 */
export async function readCachedScriptDoc(store: KVStore, id: string): Promise<ScriptDoc | null> {
  const raw = await store.get(`script:${id}`);
  if (!raw) return null;
  let byId = parsedScriptDocMemo.get(store);
  const hit = byId?.get(id);
  if (hit && hit.raw === raw) return hit.doc;
  let doc: ScriptDoc | null;
  try {
    doc = JSON.parse(raw) as ScriptDoc;
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") return null;
  if (!byId) {
    byId = new Map();
    parsedScriptDocMemo.set(store, byId);
  }
  if (byId.size >= SCRIPT_DOC_MEMO_MAX) {
    const oldest = byId.keys().next().value;
    if (oldest !== undefined) byId.delete(oldest);
  }
  byId.set(id, { raw, doc });
  return doc;
}

export class ScriptUnavailableError extends Error {
  constructor() {
    super("剧本已被删除或内容已更新");
  }
}

export interface ScriptGenerationToken {
  readonly store: KVStore;
  readonly id: string;
  readonly epoch: number;
}

function epochMap(store: KVStore): Map<string, number> {
  let epochs = lifecycleEpochs.get(store);
  if (!epochs) {
    epochs = new Map<string, number>();
    lifecycleEpochs.set(store, epochs);
  }
  return epochs;
}

function currentEpoch(store: KVStore, id: string): number {
  return lifecycleEpochs.get(store)?.get(id) ?? 0;
}

function requireCurrentGeneration(store: KVStore, token: ScriptGenerationToken): void {
  if (token.store !== store || currentEpoch(store, token.id) !== token.epoch) {
    throw new ScriptUnavailableError();
  }
}

/** 同一剧本的入库、重解析、缓存提交与硬删除共用一把轻量级生命周期锁。 */
export function withScriptLifecycle<T>(
  store: KVStore,
  id: string,
  operation: () => Promise<T>,
): Promise<T> {
  return lifecycleLocks.run(store, id, operation);
}

/** 捕获长任务开始时的删除代际；只短暂持有剧本生命周期锁。 */
export function captureScriptGeneration(
  store: KVStore,
  id: string,
): Promise<ScriptGenerationToken> {
  return withScriptLifecycle(store, id, async () => ({
    store,
    id,
    epoch: currentEpoch(store, id),
  }));
}

/** 在同一短锁内复核代际并执行提交，防止管理员删除后旧任务晚写复活。 */
export function withCurrentScriptGeneration<T>(
  store: KVStore,
  token: ScriptGenerationToken,
  operation: () => Promise<T>,
): Promise<T> {
  return withScriptLifecycle(store, token.id, async () => {
    requireCurrentGeneration(store, token);
    return operation();
  });
}

export function assertScriptGenerationCurrent(
  store: KVStore,
  token: ScriptGenerationToken,
): Promise<void> {
  return withCurrentScriptGeneration(store, token, async () => {});
}

/** 硬删除先推进代际；即使后续某个 delete 失败，旧长任务也永远不能回写。 */
export function withInvalidatedScriptLifecycle<T>(
  store: KVStore,
  id: string,
  operation: () => Promise<T>,
): Promise<T> {
  return withScriptLifecycle(store, id, async () => {
    const epochs = epochMap(store);
    epochs.set(id, currentEpoch(store, id) + 1);
    return operation();
  });
}

export async function isCurrentScript(
  store: KVStore,
  id: string,
  contentHash: string,
): Promise<boolean> {
  const current = await readCachedScriptDoc(store, id);
  return current?.id === id && current.contentHash === contentHash;
}

export async function requireScript(store: KVStore, id: string): Promise<ScriptDoc> {
  const current = await readCachedScriptDoc(store, id);
  if (!current || current.id !== id) throw new ScriptUnavailableError();
  return current;
}

export async function requireCurrentScript(
  store: KVStore,
  id: string,
  contentHash: string,
): Promise<void> {
  if (!(await isCurrentScript(store, id, contentHash))) throw new ScriptUnavailableError();
}
