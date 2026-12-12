/**
 * 存储抽象:本地用 FsStore(JSON 文件),将来部署 Cloudflare Workers 可换 KV 实现。
 * key 形如 `namespace:name`,如 `article:226466`、`ann:226466:ab12cd34`。
 */
export interface KVStore {
  get(key: string): Promise<string | null>;
  /** 在进程内剧本锁之后取得，同步独立 CLI 和服务端的最终提交。 */
  withScriptLock?<T>(id: string, operation: () => Promise<T>): Promise<T>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** 返回以 prefix 开头的所有 key(已排序) */
  list(prefix: string): Promise<string[]>;
  /** 可选缓存层钩子：返回某命名空间内已缓存条目最早过期时间戳（毫秒），无 TTL 时返回 Infinity。 */
  earliestNamespaceExpiry?(ns: string): number;
}

export async function getJson<T>(store: KVStore, key: string): Promise<T | null> {
  const raw = await store.get(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 对需读改写的数据区分缺失与损坏，避免用默认值覆盖坏文件。诊断不包含原文。 */
export async function readJsonRecord<T extends object>(
  store: KVStore, key: string, valid: (record: T) => boolean,
): Promise<T | null> {
  const raw = await store.get(key);
  if (raw === null) return null;
  try {
    const record = JSON.parse(raw);
    if (record && typeof record === "object" && !Array.isArray(record) && valid(record)) return record;
  } catch {
    // 下面统一诊断，JSON.parse 的错误信息可能包含密钥。
  }
  const message = `[storage] ${key} 数据损坏，已阻止覆盖`;
  console.warn(message);
  throw new Error(message);
}

type KeyMutationHook = (store: KVStore, key: string) => void;
const keyMutationHooks = new Set<KeyMutationHook>();

export function onStoreKeyMutated(hook: KeyMutationHook): () => void {
  keyMutationHooks.add(hook);
  return () => keyMutationHooks.delete(hook);
}

export function notifyStoreKeyMutated(store: KVStore, key: string): void {
  for (const hook of keyMutationHooks) hook(store, key);
}

export async function putJson(store: KVStore, key: string, value: unknown): Promise<void> {
  await store.put(key, JSON.stringify(value));
  notifyStoreKeyMutated(store, key);
}

/**
 * 二进制文件存储(制作台的音频版本、导出成品):本地用 FsBlobStore(`.data/_blobs/`),将来换对象存储(COS / R2)只换实现。
 * key 是 `/` 分隔的路径,每段只许字母数字和 `._-`,如 `studio/226466/takes/ab12cd34ef56ab78.mp3`。
 */
export interface BlobStore {
  putStream?(key: string, chunks: AsyncIterable<Uint8Array>, contentType: string): Promise<void>;
  getStream?(key: string): Promise<{ stream: ReadableStream<Uint8Array>; contentType: string } | null>;
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string } | null>;
  delete(key: string): Promise<void>;
  /** 返回以 prefix 开头的所有 key(已排序) */
  list(prefix: string): Promise<string[]>;
}

const BLOB_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** blob key 每段都合法才收:防路径穿越,实现之间行为一致 */
export function assertBlobKey(key: string): string[] {
  const segments = key.split("/");
  if (!segments.length || !segments.every((s) => BLOB_SEGMENT_RE.test(s) && s !== "." && s !== "..")) {
    throw new Error(`invalid blob key: ${key}`);
  }
  return segments;
}
