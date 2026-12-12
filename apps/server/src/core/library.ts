import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { ReadingPos } from "../types.ts";
import { ScriptUnavailableError, requireScript, scriptSnapshotEpoch, withScriptRead } from "./script-lifecycle.ts";
import { AccountUnavailableError, withAccountSharedWrite } from "./account-lifecycle.ts";
import { ScopedSerialLock } from "./serial-lock.ts";
import { invalidateLibraryReads } from "./script-events.ts";
import { loadScript } from "./script-loader.ts";

const libraryEntryLocks = new ScopedSerialLock<KVStore, string>();
const entryLockKey = (slug: string, id: string) => `${slug}\0${id}`;

/**
 * 个人书架:决定每个用户在剧本列表里看到哪些剧本,并承载该用户的云端排序与继续阅读状态。
 *
 * 剧本本体(article/script/ann/analysis)仍是全局共享的缓存池——同一剧本只抓取/解析一次,
 * 标注与分析按 contentHash 全局复用以省钱;管理员后台审阅的也是这个全局池。
 * 书架只是叠在其上的一层"谁收藏了哪些 id + 最近读到哪"索引。
 *
 * key: `lib:{slug}:{id}` → { id, addedAt, lastReadAt?, readPos? }
 * slug 取自鉴权身份(普通用户的 slug,或 __shared__ 等特殊身份);
 * slug 与 id 都不含冒号,FsStore 按首个冒号分命名空间,故 key 结构稳定。
 */

export interface LibEntry {
  id: string;
  addedAt: string;
  /** 最近一次打开或更新阅读进度的时间(ISO 8601) */
  lastReadAt?: string;
  /** 云端阅读进度(视口顶部段落号与百分比) */
  readPos?: ReadingPos;
}

interface StoredLibEntry extends LibEntry {
  /** 近期客户端会话的最高进度序号(最多保留 8 个会话):防止同会话慢请求覆写新 keepalive 进度,且不受他端写入干扰 */
  progressSeqs?: Record<string, number>;
  /** 兼容旧单会话字段 */
  progressSession?: string;
  progressSeq?: number;
}

const MAX_TRACKED_PROGRESS_SESSIONS = 8;

function readProgressSeqs(existing: StoredLibEntry | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (existing?.progressSeqs && typeof existing.progressSeqs === "object") {
    for (const [k, v] of Object.entries(existing.progressSeqs)) {
      if (k && typeof v === "number" && Number.isSafeInteger(v) && v > 0) out[k] = v;
    }
  }
  if (
    typeof existing?.progressSession === "string" &&
    existing.progressSession &&
    typeof existing.progressSeq === "number" &&
    Number.isSafeInteger(existing.progressSeq) &&
    existing.progressSeq > 0
  ) {
    out[existing.progressSession] = Math.max(out[existing.progressSession] ?? 0, existing.progressSeq);
  }
  return out;
}

function withUpdatedProgressSeq(seqs: Record<string, number>, session: string, seq: number): Record<string, number> {
  const entries = Object.entries(seqs).filter(([k]) => k !== session);
  entries.push([session, seq]);
  return Object.fromEntries(entries.slice(-MAX_TRACKED_PROGRESS_SESSIONS));
}

export interface RestoreLibSnapshot {
  addedAt?: string;
  lastReadAt?: string;
  readPos?: ReadingPos;
}

export interface ProgressOrderMeta {
  session?: string;
  seq?: number;
}

export const libKey = (slug: string, id: string) => `lib:${slug}:${id}`;
const libPrefix = (slug: string) => `lib:${slug}:`;

export function sanitizeReadingPos(raw: unknown): ReadingPos | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { i, p } = raw as { i?: unknown; p?: unknown };
  if (
    typeof i !== "number" || !Number.isInteger(i) || i < 0 || i > 1_000_000 ||
    typeof p !== "number" || !Number.isInteger(p) || p < 0 || p > 100
  ) {
    return undefined;
  }
  return { i, p };
}

function sanitizeIsoTimestamp(raw: unknown, nowMs = Date.now()): string | undefined {
  if (typeof raw !== "string" || !raw || raw.length > 40) return undefined;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed) || parsed > nowMs + 5 * 60_000) return undefined;
  return new Date(parsed).toISOString();
}

function normalizeEntry(raw: LibEntry | null, fallbackId: string): LibEntry {
  const id = raw?.id || fallbackId;
  const addedAt = typeof raw?.addedAt === "string" ? raw.addedAt : "";
  const lastReadAt = typeof raw?.lastReadAt === "string" && raw.lastReadAt ? raw.lastReadAt : undefined;
  const readPos = sanitizeReadingPos(raw?.readPos);
  return {
    id,
    addedAt,
    ...(lastReadAt ? { lastReadAt } : {}),
    ...(readPos ? { readPos } : {}),
  };
}

/** 加入书架。幂等:已在架上则保留原 addedAt/lastReadAt/readPos,不刷新排序。 */
async function writeLibraryEntry(
  store: KVStore,
  slug: string,
  id: string,
  allowDisabled: boolean,
  snapshot?: RestoreLibSnapshot,
): Promise<boolean> {
  return withAccountSharedWrite(
    store,
    slug,
    () =>
      withScriptRead(store, id, () =>
        libraryEntryLocks.run(store, entryLockKey(slug, id), async () => {
          await requireScript(store, id);
          const key = libKey(slug, id);
          if (await store.get(key)) return false;
          const nowMs = Date.now();
          const addedAt = sanitizeIsoTimestamp(snapshot?.addedAt, nowMs) ?? new Date(nowMs).toISOString();
          const lastReadAt = sanitizeIsoTimestamp(snapshot?.lastReadAt, nowMs);
          const readPos = sanitizeReadingPos(snapshot?.readPos);
          await putJson(store, key, {
            id,
            addedAt,
            ...(lastReadAt ? { lastReadAt } : {}),
            ...(readPos ? { readPos } : {}),
          });
          invalidateLibraryReads(store, slug);
          return true;
        }),
      ),
    { allowDisabled },
  );
}

export async function addToLibrary(store: KVStore, slug: string, id: string): Promise<boolean> {
  return writeLibraryEntry(store, slug, id, false);
}

/** 撤销移出书架:放回原书架条目,保留移出前的 addedAt/lastReadAt/readPos(已在架上则不动)。 */
export async function restoreToLibrary(
  store: KVStore,
  slug: string,
  id: string,
  snapshot?: RestoreLibSnapshot,
): Promise<boolean> {
  return writeLibraryEntry(store, slug, id, false, snapshot);
}

export interface ScriptSnapshotExpectation {
  epoch: number;
  contentHash: string;
}

/**
 * 打开剧本时调用:若未在书架则收入书架,同时刷新云端 lastReadAt(保留既有 addedAt 与 readPos)。
 * 使用共享账号/剧本读锁 + 单条 (slug, id) 写锁,多人并发打开同一剧本不再互相阻塞。
 * 若传入 expected 快照,在锁内校验同 ID 剧本未被删除重建或换版。
 */
export async function touchLibraryRead(
  store: KVStore,
  slug: string,
  id: string,
  expected?: ScriptSnapshotExpectation,
): Promise<LibEntry> {
  return withAccountSharedWrite(store, slug, () =>
    withScriptRead(store, id, () =>
      libraryEntryLocks.run(store, entryLockKey(slug, id), async () => {
        const current = await requireScript(store, id);
        if (
          expected &&
          (scriptSnapshotEpoch(current) !== expected.epoch || current.contentHash !== expected.contentHash)
        ) {
          throw new ScriptUnavailableError();
        }
        const key = libKey(slug, id);
        const existing = await getJson<StoredLibEntry>(store, key);
        const now = new Date().toISOString();
        const readPos = sanitizeReadingPos(existing?.readPos);
        const seqs = readProgressSeqs(existing);
        const next: StoredLibEntry = {
          id,
          addedAt: typeof existing?.addedAt === "string" && existing.addedAt ? existing.addedAt : now,
          lastReadAt: now,
          ...(readPos ? { readPos } : {}),
          ...(Object.keys(seqs).length ? { progressSeqs: seqs } : {}),
        };
        await putJson(store, key, next);
        invalidateLibraryReads(store, slug);
        return normalizeEntry(next, id);
      }),
    ),
  );
}

/** 只读读取单条书架记录(用于 HEAD 等无副作用路径)。 */
export async function readLibraryEntry(store: KVStore, slug: string, id: string): Promise<LibEntry | null> {
  const existing = await getJson<StoredLibEntry>(store, libKey(slug, id));
  return existing ? normalizeEntry(existing, id) : null;
}

/**
 * 保存云端阅读进度并刷新 lastReadAt。
 * 若该剧本已从当前用户书架移出,直接返回 null,避免旧标签页延迟上报把已删除的剧本复活回书架。
 * 同一会话的重复序号(<= prevSeq)严格幂等,既避免重试覆盖另一标签页的新进度,也省去多余落盘。
 */
export async function updateLibraryProgress(
  store: KVStore,
  slug: string,
  id: string,
  pos: ReadingPos,
  meta?: ProgressOrderMeta,
): Promise<LibEntry | null> {
  const clean = sanitizeReadingPos(pos);
  if (!clean) throw new RangeError("无效的阅读进度");
  return withAccountSharedWrite(store, slug, () =>
    withScriptRead(store, id, () =>
      libraryEntryLocks.run(store, entryLockKey(slug, id), async () => {
        await requireScript(store, id);
        const key = libKey(slug, id);
        const existing = await getJson<StoredLibEntry>(store, key);
        if (!existing) return null;
        const existingSeqs = readProgressSeqs(existing);
        const hasOrder = typeof meta?.session === "string" && meta.session.length > 0 &&
          typeof meta.seq === "number" && Number.isSafeInteger(meta.seq) && meta.seq > 0;
        if (hasOrder) {
          const prevSeq = existingSeqs[meta.session!];
          if (typeof prevSeq === "number" && meta.seq! <= prevSeq) {
            return normalizeEntry(existing, id);
          }
        }
        const nextSeqs = hasOrder ? withUpdatedProgressSeq(existingSeqs, meta.session!, meta.seq!) : existingSeqs;
        const now = new Date().toISOString();
        const next: StoredLibEntry = {
          id,
          addedAt: typeof existing.addedAt === "string" && existing.addedAt ? existing.addedAt : now,
          lastReadAt: now,
          readPos: clean,
          ...(Object.keys(nextSeqs).length ? { progressSeqs: nextSeqs } : {}),
        };
        await putJson(store, key, next);
        invalidateLibraryReads(store, slug);
        return normalizeEntry(next, id);
      }),
    ),
  );
}

/** 移出书架。只删这一层索引(含该用户对这本的阅读进度),绝不触碰剧本本体(本体留给管理员后台清理)。 */
export async function removeFromLibrary(store: KVStore, slug: string, id: string): Promise<void> {
  await withAccountSharedWrite(store, slug, () =>
    libraryEntryLocks.run(store, entryLockKey(slug, id), () => store.delete(libKey(slug, id))),
  );
  invalidateLibraryReads(store, slug);
}

/** 剧本本体被彻底删除时,清掉所有用户书架里指向它的悬挂索引。 */
export async function removeIdFromAllLibraries(store: KVStore, id: string): Promise<void> {
  const suffix = `:${id}`;
  for (const key of await store.list("lib:")) {
    if (key.endsWith(suffix)) {
      await store.delete(key);
      invalidateLibraryReads(store, key.slice(4, -suffix.length));
    }
  }
}

const activityIso = (e: LibEntry) => (e.lastReadAt && e.lastReadAt > e.addedAt ? e.lastReadAt : e.addedAt);

const LIBRARY_READ_CONCURRENCY = 24;

/** 某用户书架里的条目,按最近活跃时间(max(lastReadAt, addedAt))降序:刚读过或刚加入的都在最前。 */
export async function listLibrary(store: KVStore, slug: string): Promise<LibEntry[]> {
  const prefix = libPrefix(slug);
  const keys = await store.list(prefix);
  if (!keys.length) return [];
  const entries: LibEntry[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < keys.length) {
      const idx = cursor++;
      const key = keys[idx]!;
      const entry = await getJson<LibEntry>(store, key);
      if (entry) entries.push(normalizeEntry(entry, key.slice(prefix.length)));
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIBRARY_READ_CONCURRENCY, keys.length) }, worker));
  entries.sort((a, b) => {
    const ka = activityIso(a);
    const kb = activityIso(b);
    if (ka !== kb) return ka < kb ? 1 : -1;
    const readDiff = (b.lastReadAt ? 1 : 0) - (a.lastReadAt ? 1 : 0);
    if (readDiff !== 0) return readDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return entries;
}

/**
 * 一次性迁移:把所有已缓存剧本复制进每个现有用户的书架。
 * 用于「列表隔离」上线时让老用户保留原本能看到的全部剧本。
 * 幂等(已在架上的跳过),可安全重复执行。仅复制给正式 `user:` 账号;
 * 共享口令/匿名身份不在其列,但管理员后台仍能看到全部缓存,剧本不会丢。
 */
export async function copyAllScriptsToAllUsers(
  store: KVStore,
): Promise<{ users: number; scripts: number; added: number }> {
  const ids: string[] = [];
  for (const key of await store.list("script:")) {
    const id = key.slice("script:".length);
    // 与loadScript 的可见性保持一致:过期解析必须能从 article 重建才能进入书架。
    if (await loadScript(store, id)) ids.push(id);
  }
  const slugs = (await store.list("user:")).map((k) => k.slice("user:".length));
  let added = 0;
  for (const slug of slugs) {
    for (const id of ids) {
      try {
        if (await writeLibraryEntry(store, slug, id, true)) added++;
      } catch (error) {
        // 迁移期间账号/剧本被删除时跳过，不制造悬挂索引。
        if (!(error instanceof AccountUnavailableError) && !(error instanceof ScriptUnavailableError)) throw error;
      }
    }
  }
  return { users: slugs.length, scripts: ids.length, added };
}
