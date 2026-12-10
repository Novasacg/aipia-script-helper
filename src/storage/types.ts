/**
 * 存储抽象:本地用 FsStore(JSON 文件),将来部署 Cloudflare Workers 可换 KV 实现。
 * key 形如 `namespace:name`,如 `article:226466`、`ann:226466:ab12cd34`。
 */
export interface KVStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** 返回以 prefix 开头的所有 key(已排序) */
  list(prefix: string): Promise<string[]>;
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

export async function putJson(store: KVStore, key: string, value: unknown): Promise<void> {
  await store.put(key, JSON.stringify(value));
}

/**
 * 二进制文件存储(制作台的音频版本、导出成品):本地用 FsBlobStore(`.data/_blobs/`),将来换对象存储(COS / R2)只换实现。
 * key 是 `/` 分隔的路径,每段只许字母数字和 `._-`,如 `studio/226466/takes/ab12cd34ef56ab78.mp3`。
 */
export interface BlobStore {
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
