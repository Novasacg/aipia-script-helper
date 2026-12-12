import type { KVStore } from "../src/storage/types.ts";

/** 独立测试存储。与 FsStore 一样返回排序的键和原始字符串。 */
export class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();
  async get(key: string) { return this.data.get(key) ?? null; }
  async put(key: string, value: string) { this.data.set(key, value); }
  async delete(key: string) { this.data.delete(key); }
  async list(prefix: string) {
    return [...this.data.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}
