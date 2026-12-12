import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { once } from "node:events";
import { mkdir, open, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { assertBlobKey, type BlobStore } from "./types.ts";

const CONTENT_TYPES: Record<string, string> = {
  mp3: "audio/mpeg",
  json: "application/json",
  srt: "application/x-subrip",
};
let tmpSeq = 0;

function contentTypeOf(key: string): string {
  const ext = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/**
 * 文件存在 `{rootDir}/{key}`;类型按扩展名认(本地不另存元数据)。
 * 同目录临时文件 + rename,崩溃不会留下半截文件。
 */
export class FsBlobStore implements BlobStore {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
  }

  private fileFor(key: string): string {
    return join(this.rootDir, ...assertBlobKey(key));
  }

  async put(key: string, bytes: Uint8Array, _contentType: string): Promise<void> {
    const file = this.fileFor(key);
    const dir = dirname(file);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.tmp.${process.pid}.${Date.now()}.${++tmpSeq}`);
    try {
      await writeFile(tmp, bytes);
      await rename(tmp, file);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async putStream(key: string, chunks: AsyncIterable<Uint8Array>, _contentType: string): Promise<void> {
    const file = this.fileFor(key);
    const dir = dirname(file);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.tmp.${process.pid}.${Date.now()}.${++tmpSeq}`);
    // 先独占创建临时文件，再按需消费异步迭代器。即便首块就失败，也须关完文件才清理。
    const handle = await open(tmp, "wx");
    try {
      try {
        await handle.writeFile(chunks);
      } finally {
        await handle.close();
      }
      await rename(tmp, file);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async getStream(key: string) {
    const source = createReadStream(this.fileFor(key));
    try {
      await once(source, "open");
      const stream = Readable.toWeb(source, { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>;
      return { stream, contentType: contentTypeOf(key) };
    } catch (error) {
      source.destroy();
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async get(key: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string } | null> {
    try {
      const data = await readFile(this.fileFor(key));
      const bytes = data.buffer instanceof ArrayBuffer
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      return { bytes, contentType: contentTypeOf(key) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.fileFor(key), { force: true });
  }

  async list(prefix: string): Promise<string[]> {
    // 从 prefix 里最后一个完整目录开始找,不扫整个根目录
    const slash = prefix.lastIndexOf("/");
    const base = slash >= 0 ? prefix.slice(0, slash) : "";
    const start = base ? join(this.rootDir, ...assertBlobKey(base)) : this.rootDir;
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue; // 临时文件、macOS AppleDouble
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          const key = relative(this.rootDir, full).split(sep).join("/");
          if (key.startsWith(prefix)) out.push(key);
        }
      }
    };
    await walk(start);
    return out.sort();
  }
}
