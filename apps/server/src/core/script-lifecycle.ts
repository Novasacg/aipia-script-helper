import { type KVStore } from "../storage/types.ts";
import type { ScriptDoc } from "../types.ts";
import { ScopedSerialLock } from "./serial-lock.ts";

const lifecycleLocks = new ScopedSerialLock<KVStore, string>();
const lifecycleEpochs = new WeakMap<KVStore, Map<string, number>>();
// 兼容只传文档快照的内部调用方。代际不写入 ScriptDoc JSON，也不进入缓存键。
const snapshotEpochs = new WeakMap<ScriptDoc, number>();

export function rememberScriptEpoch(store: KVStore, doc: ScriptDoc, epoch = currentEpoch(store, doc.id)): void {
  if (epoch) snapshotEpochs.set(doc, epoch);
}

export function scriptSnapshotEpoch(doc: ScriptDoc): number {
  return snapshotEpochs.get(doc) ?? 0;
}

const SCRIPT_DOC_MEMO_MAX = 500;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
interface ScriptMemo {
  bytes: number;
  entries: Map<string, { raw: string; doc: ScriptDoc; bytes: number }>;
}
const parsedScriptDocMemo = new WeakMap<KVStore, ScriptMemo>();

export function evictScriptDoc(store: KVStore, id: string): void {
  const memo = parsedScriptDocMemo.get(store);
  const entry = memo?.entries.get(id);
  if (memo && entry) {
    memo.entries.delete(id);
    memo.bytes -= entry.bytes;
  }
}

export async function readCachedScriptDoc(store: KVStore, id: string): Promise<ScriptDoc | null> {
  const epoch = currentEpoch(store, id);
  const raw = await store.get(`script:${id}`);
  let memo = parsedScriptDocMemo.get(store);
  const hit = memo?.entries.get(id);
  if (memo && hit && hit.raw === raw && scriptSnapshotEpoch(hit.doc) === epoch) {
    memo.entries.delete(id);
    memo.entries.set(id, hit);
    return hit.doc;
  }
  evictScriptDoc(store, id);
  if (!raw) return null;
  let doc: ScriptDoc | null;
  try {
    doc = JSON.parse(raw) as ScriptDoc;
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object") return null;
  rememberScriptEpoch(store, doc, epoch);
  // 原始 UTF-16 字符串、解析后的文字和对象开销按保守权重计费。
  const bytes = raw.length * 4 + (doc.paragraphs?.length ?? 0) * 128 + (doc.roles?.length ?? 0) * 96;
  if (bytes > MAX_ENTRY_BYTES || epoch !== currentEpoch(store, id)) return doc;
  if (!memo) {
    memo = { bytes: 0, entries: new Map() };
    parsedScriptDocMemo.set(store, memo);
  }
  while (memo.entries.size >= SCRIPT_DOC_MEMO_MAX || memo.bytes + bytes > MAX_BYTES) {
    const oldest = memo.entries.keys().next().value;
    if (oldest === undefined) break;
    evictScriptDoc(store, oldest);
  }
  memo.entries.set(id, { raw, doc, bytes });
  memo.bytes += bytes;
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

/** 同步复核，供注册任务前使用。持久化仍须在生命周期锁内调用。 */
export function isCurrentScriptGeneration(store: KVStore, token: ScriptGenerationToken): boolean {
  return token.store === store && currentEpoch(store, token.id) === token.epoch;
}

function requireCurrentGeneration(store: KVStore, token: ScriptGenerationToken): void {
  if (!isCurrentScriptGeneration(store, token)) {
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

/** 锁序固定为账号(若有) → 剧本生命周期 → 存储锁。只围住最终复核及写入。 */
export function withScriptWrite<T>(
  store: KVStore, id: string, operation: () => Promise<T>, generation?: ScriptGenerationToken,
): Promise<T> {
  return withScriptLifecycle(store, id, () => {
    if (generation) {
      if (generation.id !== id) throw new ScriptUnavailableError();
      requireCurrentGeneration(store, generation);
    }
    return store.withScriptLock ? store.withScriptLock(id, operation) : operation();
  });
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
  return withScriptWrite(store, id, async () => {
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
