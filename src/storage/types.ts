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
