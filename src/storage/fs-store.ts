import { mkdir, readFile, writeFile, unlink, readdir, rename } from "node:fs/promises";
import { join, dirname } from "node:path";
import type { KVStore } from "./types.ts";

const NAMESPACE_RE = /^[a-z][a-z0-9-]*$/;
let tmpSeq = 0;

function splitKey(key: string): { ns: string; name: string } {
  const idx = key.indexOf(":");
  if (idx <= 0 || idx === key.length - 1) throw new Error(`invalid store key: ${key}`);
  const ns = key.slice(0, idx);
  const name = key.slice(idx + 1);
  if (!NAMESPACE_RE.test(ns)) throw new Error(`invalid store namespace: ${ns}`);
  return { ns, name };
}

/**
 * 文件名用 encodeURIComponent 编码(可逆、永不含 / 或 ..),防路径穿越。
 */
export class FsStore implements KVStore {
  private rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
  }

  private fileFor(key: string): string {
    const { ns, name } = splitKey(key);
    return join(this.rootDir, ns, `${encodeURIComponent(name)}.json`);
  }

  async get(key: string): Promise<string | null> {
    try {
      return await readFile(this.fileFor(key), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async put(key: string, value: string): Promise<void> {
    const file = this.fileFor(key);
    const dir = dirname(file);
    await mkdir(dir, { recursive: true });
    // 同目录 tmp + rename:崩溃/杀进程不会留下半截 JSON(同文件系统上 rename 原子)。
    // 进程内自增序号:同毫秒并发写同一 key 时 tmp 名也不撞(否则一方 rename 报 ENOENT 或内容交错)。
    const tmp = join(dir, `.${encodeURIComponent(key)}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`);
    try {
      await writeFile(tmp, value, "utf8");
      await rename(tmp, file);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.fileFor(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const idx = prefix.indexOf(":");
    if (idx <= 0) throw new Error(`list prefix must include namespace: ${prefix}`);
    const ns = prefix.slice(0, idx);
    if (!NAMESPACE_RE.test(ns)) throw new Error(`invalid store namespace: ${ns}`);
    let files: string[];
    try {
      files = await readdir(join(this.rootDir, ns));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    return files
      .filter((f) => f.endsWith(".json") && !f.startsWith("._")) // 忽略 macOS tar 的 AppleDouble 伴生文件
      .map((f) => `${ns}:${decodeURIComponent(f.slice(0, -".json".length))}`)
      .filter((k) => k.startsWith(prefix))
      .sort();
  }
}
