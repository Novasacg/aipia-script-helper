import type { KVStore } from "../storage/types.ts";
import { containsKey, keysWithPrefix } from "../storage/sorted-keys.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc, ScriptSource, ScriptSummary } from "../types.ts";
import { withExternalContentRefreshLock } from "./external-content-refresh.ts";
import { articleUrl } from "./fetcher.ts";
import { loadTags, tagKey, tagSummary } from "./tags.ts";
import { coverKey, loadCover } from "./covers.ts";
import { clutterKey } from "./clutter.ts";
import {
  getLibraryResponseCache,
  invalidateLibraryReads,
  libraryReads,
  libraryRevisionOf,
  notifyScriptDeleted,
  notifyScriptSaved,
} from "./script-events.ts";
import { weakEtag } from "../http/etag.ts";
import { annMetaKey, evictAnnotationMemo, hasCurrentAnnotationCacheForMeta } from "./annotation-cache.ts";
import { listLibrary, removeIdFromAllLibraries } from "./library.ts";
import { extractPageParts, PARSER_VERSION, parseArticle } from "./parser.ts";
import { REVIEW_NAMESPACE, EVAL_REVIEW_NAMESPACE } from "./script-review.ts";
import { loadScript, reparseStoredArticle } from "./script-loader.ts";
import {
  buildScriptMeta,
  evictScriptMeta,
  loadScriptMeta,
  scriptMetaKey,
  scriptMetaToBase,
  syncScriptMeta,
  type ScriptMetaRecord,
} from "./script-meta.ts";
import {
  assertScriptGenerationCurrent,
  captureScriptGeneration,
  evictScriptDoc,
  withScriptWrite,
  readCachedScriptDoc,
  rememberScriptEpoch,
  ScriptUnavailableError,
  type ScriptGenerationToken,
  withCurrentScriptGeneration,
  withInvalidatedScriptLifecycle,
  withScriptLifecycle,
} from "./script-lifecycle.ts";

export { loadScript } from "./script-loader.ts";

export class ArticleNotFoundError extends Error {
  constructor() {
    super("页面中未找到剧本正文(可能需要登录,或站点已改版)");
  }
}

/** 上传原始层已落盘；即使解析层写失败，也可由 loadScript 重建，不能再退款。 */
export class UploadCanonicalPersistedError extends Error {
  constructor(cause: unknown) {
    super("上传原始层已持久化", { cause });
    this.name = "UploadCanonicalPersistedError";
  }
}

const articleKey = (id: string) => `article:${id}`;
const scriptKey = (id: string) => `script:${id}`;

export interface IngestInput {
  id: string;
  url?: string;
  fullHtml: string;
  source: ScriptSource;
  upstreamTags?: string[];
  knownRoles?: string[];
}

interface PreparedIngest {
  record: ArticleRecord;
  doc: ScriptDoc;
}

/** 先完成正文提取与解析；纯计算失败时不留下半份 article。 */
async function prepareIngest(input: IngestInput): Promise<PreparedIngest> {
  const parts = extractPageParts(input.fullHtml, input.id);
  if (!parts) throw new ArticleNotFoundError();
  const mergedRoles = [...new Set([...(parts.knownRoles ?? []), ...(input.knownRoles ?? [])])];
  const knownRoles = mergedRoles.length ? mergedRoles : undefined;
  const fetchedAt = new Date().toISOString();
  const url = input.url ?? articleUrl(input.id);
  const record: ArticleRecord = {
    id: input.id,
    url,
    title: parts.title,
    description: parts.description,
    articleHtml: parts.articleHtml,
    ...(knownRoles ? { knownRoles } : {}),
    ...(input.upstreamTags?.length ? { upstreamTags: input.upstreamTags } : {}),
    source: input.source,
    fetchedAt,
  };
  const doc = await parseArticle(
    { id: input.id, url, title: parts.title, description: parts.description, source: input.source, fetchedAt },
    parts.articleHtml,
    knownRoles,
  );
  if (!hasScriptBody(doc)) throw new ArticleNotFoundError();
  return { record, doc };
}

export function hasScriptBody(doc: ScriptDoc): boolean {
  return doc.paragraphs.some(p => p.type !== "boundary" && p.type !== "image" && /[^\s\u200B-\u200D\uFEFF]/u.test(p.text));
}

/** 已持有写锁。刷新解析层失败时恢复原始层，二次失败则移除旧快照，让下次加载重建。 */
async function persistPrepared(store: KVStore, { record, doc }: PreparedIngest, upload = false): Promise<void> {
  const id = doc.id;
  const previous = await store.get(articleKey(id));
  const replacing = await store.get(scriptKey(id)) !== null;
  await store.delete(scriptMetaKey(id));
  evictScriptMeta(store, id);
  await putJson(store, articleKey(id), record);
  try {
    await putJson(store, scriptKey(id), doc);
  } catch (error) {
    if (replacing) {
      try {
        if (previous === null) await store.delete(articleKey(id));
        else await store.put(articleKey(id), previous);
      } catch (rollbackError) {
        console.error("[script] 原始层回滚失败，移除旧解析层", id, rollbackError);
        await store.delete(scriptKey(id));
        if (upload) throw new UploadCanonicalPersistedError(error);
      }
    } else if (upload) {
      throw new UploadCanonicalPersistedError(error);
    }
    throw error;
  } finally {
    evictScriptDoc(store, id);
    invalidateLibraryReads(store);
  }
  rememberScriptEpoch(store, doc);
  await syncScriptMeta(store, doc);
  notifyScriptSaved(store, id);
}

export async function ingestPage(store: KVStore, input: IngestInput): Promise<ScriptDoc> {
  const token = await captureScriptGeneration(store, input.id);
  return withExternalContentRefreshLock(store, token, undefined, async () => {
    await assertScriptGenerationCurrent(store, token);
    const prepared = await prepareIngest(input);
    if (input.source === "public-fetch") {
      const result = await commitPreparedUnlessKept(store, token, prepared, existing => keepOverPublicFetch(existing, prepared.doc));
      return result.doc;
    }
    return withScriptWrite(store, token.id, async () => {
      await persistPrepared(store, prepared);
      return prepared.doc;
    }, token);
  });
}

export interface GuardedIngestResult {
  doc: ScriptDoc;
  /** false = 已有共享版本被保留,本次未写入 article/script。 */
  written: boolean;
}

const plainText = (paragraphs: ScriptDoc["paragraphs"]) =>
  paragraphs.map((p) => p.text).join("").replace(/\s+/g, "");

/**
 * 书签导入能否替换一份公开抓取版本:新版必须完整覆盖旧版正文
 * (旧版去掉可能被截在半句的末段后,是新版的前缀),且确实更长。
 * 若旧版已被判定 maybeTruncated,只要更长即可补全;即使旧版预览 ≥20 句未被标截断,
 * 只要新版明显更长(多出至少 300 字且增长 ≥35%),同样视为付费全文补全预览。只能"补全",不能改写已有内容。
 */
export function bookmarkletExtendsTruncated(existing: ScriptDoc, next: ScriptDoc): boolean {
  if (existing.source !== "public-fetch" || next.maybeTruncated) return false;
  const oldText = plainText(existing.paragraphs);
  const freshText = plainText(next.paragraphs);
  if (!oldText) return false;
  const minLength = existing.maybeTruncated
    ? oldText.length + 1
    : Math.max(oldText.length + 300, Math.round(oldText.length * 1.35));
  if (freshText.length < minLength) return false;
  const head = existing.paragraphs.length > 1 ? plainText(existing.paragraphs.slice(0, -1)) : oldText;
  return head.length > 0 && freshText.startsWith(head);
}

/** 锁内读取当前共享版本;不调用 loadScript(它自己会拿同一把生命周期锁)。 */
async function currentDocInLock(store: KVStore, id: string): Promise<ScriptDoc | null> {
  const doc = await readCachedScriptDoc(store, id);
  if (doc?.id === id && doc.parserVersion === PARSER_VERSION) return doc;
  const record = await getJson<ArticleRecord>(store, articleKey(id));
  if (!record) return doc?.id === id ? doc : null;
  return reparseStoredArticle(record, doc);
}

/** 锁内复核当前共享版本:keep 判定保留时不写入,返回被保留的版本。 */
function commitPreparedUnlessKept(
  store: KVStore,
  token: ScriptGenerationToken,
  prepared: PreparedIngest,
  keep: (existing: ScriptDoc) => boolean,
  signal?: AbortSignal,
): Promise<GuardedIngestResult> {
  return withScriptWrite(store, token.id, async () => {
    signal?.throwIfAborted();
    const existing = await currentDocInLock(store, token.id);
    if (existing && hasScriptBody(existing) && keep(existing)) return { doc: existing, written: false };
    await persistPrepared(store, prepared);
    return { doc: prepared.doc, written: true };
  }, token);
}

/**
 * 书签导入:request body 里的 HTML 由客户端提供、不可信,而 article/script 是所有用户共享的缓存。
 * 因此只有在没有共享版本、或仅是"补全"一份可能截断的公开抓取版本时才写入;
 * 已有版本一律保留(管理员 overwrite 除外),导入者照常把它加入书架。
 */
export async function ingestBookmarkletPage(
  store: KVStore,
  input: IngestInput,
  options: { overwrite?: boolean } = {},
): Promise<GuardedIngestResult> {
  const token = await captureScriptGeneration(store, input.id);
  return withExternalContentRefreshLock(store, token, undefined, async () => {
    await assertScriptGenerationCurrent(store, token);
    const prepared = await prepareIngest(input);
    return commitPreparedUnlessKept(
      store,
      token,
      prepared,
      (existing) => !options.overwrite && !bookmarkletExtendsTruncated(existing, prepared.doc),
    );
  });
}

export interface UploadIngestResult {
  doc: ScriptDoc;
  created: boolean;
}

/** 上传专用的 create-if-absent 提交；删除代际变化后拒绝，已有 canonical 永不覆写。 */
export async function ingestUploadAtGeneration(
  store: KVStore,
  token: ScriptGenerationToken,
  input: IngestInput,
): Promise<UploadIngestResult> {
  if (input.id !== token.id) throw new ScriptUnavailableError();
  const prepared = await prepareIngest(input);
  return withScriptWrite(store, token.id, async () => {
    const existing = await currentDocInLock(store, token.id);
    if (existing && hasScriptBody(existing)) return { doc: existing, created: false };
    await persistPrepared(store, prepared, true);
    return { doc: prepared.doc, created: true };
  }, token);
}

/**
 * 公开抓取只能替换公开抓取版本:书签导入/登录抓取/上传的共享正文通常是全文,
 * 公开预览可能被截断,覆盖会改 contentHash、让全站已有标注与分析失配。
 * 只有管理员显式 overwrite 才能用公开版本替换它们。
 */
function keepOverPublicFetch(existing: ScriptDoc, next: ScriptDoc): boolean {
  if (existing.source !== "public-fetch") return true;
  if (!existing.maybeTruncated && next.maybeTruncated) return true;
  const before = plainText(existing.paragraphs).length;
  const after = plainText(next.paragraphs).length;
  // 短篇也可能两版都命中预览启发式。保护缩短的预览和正文减少超过两成的版本。
  return after < before && (next.maybeTruncated || after < before * 0.8);
}

/**
 * 公开版本入库(详情由玩家浏览器从爱Pia戏取回,见 fetcher.ts 的 articleDetailFromBrowser)。
 * load 在刷新锁内、确认不必保留已有版本后才调用。
 */
export async function ingestPublicArticle(
  store: KVStore,
  id: string,
  load: () => Promise<{ html: string; upstreamTags: string[]; knownRoles?: string[] }>,
  options: { signal?: AbortSignal; overwrite?: boolean; firstAdd?: boolean } = {},
): Promise<GuardedIngestResult> {
  const { signal } = options;
  const token = await captureScriptGeneration(store, id);
  return withExternalContentRefreshLock(store, token, signal, async () => {
    // 排队时可能已被管理员删除；在取详情前先拒绝旧代。已有受保护版本时不必再取。
    const current = await withCurrentScriptGeneration(store, token, () => currentDocInLock(store, id));
    if (current && hasScriptBody(current) && !options.overwrite && (options.firstAdd || current.source !== "public-fetch")) {
      return { doc: current, written: false };
    }
    const { html: fullHtml, upstreamTags, knownRoles } = await load();

    // DOM 提取与解析可能较慢，不应阻塞删除或其他短提交。
    signal?.throwIfAborted();
    const prepared = await prepareIngest({ id, fullHtml, source: "public-fetch", upstreamTags, knownRoles });

    // 上传不走刷新锁，抓取期间可能已落库；提交时再复核一次。
    return commitPreparedUnlessKept(
      store,
      token,
      prepared,
      (existing) => !options.overwrite && (options.firstAdd || keepOverPublicFetch(existing, prepared.doc)),
      signal,
    );
  });
}

const SUMMARIZE_CONCURRENCY = 24;

async function backfillScriptMeta(store: KVStore, id: string, meta: ScriptMetaRecord): Promise<void> {
  await withScriptLifecycle(store, id, async () => {
    const current = await readCachedScriptDoc(store, id);
    if (!current || current.id !== id || current.parserVersion !== PARSER_VERSION) return;
    if (
      current.contentHash === meta.contentHash &&
      current.fetchedAt === meta.fetchedAt &&
      current.title === meta.title &&
      current.source === meta.source &&
      current.maybeTruncated === meta.maybeTruncated
    ) {
      await putJson(store, scriptMetaKey(id), meta);
    } else {
      await syncScriptMeta(store, current);
    }
  }).catch(() => {});
}

async function loadScriptSummaryMeta(
  store: KVStore,
  id: string,
  hasScriptFile: boolean,
): Promise<ScriptMetaRecord | null> {
  if (hasScriptFile) {
    const cached = await loadScriptMeta(store, id);
    if (cached) return cached;
  }
  const doc = await loadScript(store, id);
  if (!doc) return null;
  const meta = await buildScriptMeta(doc);
  if (doc.parserVersion === PARSER_VERSION) await backfillScriptMeta(store, id, meta);
  return meta;
}

/** 把一组剧本 id 汇总成列表项(轻量元数据索引 + 预扫命名空间键);跳过本体已不存在的 id,保持输入顺序。 */
async function summarize(store: KVStore, ids: string[], knownKeys?: string[]): Promise<ScriptSummary[]> {
  if (!ids.length) return [];
  // 并发预列 ann/script/tags/cover 目录索引:未打标/无标签/无封面的剧本零额外读取
  const [annKeys, scriptKeys, tagKeys, coverKeys] = await Promise.all([
    store.list("ann:"),
    knownKeys ?? store.list("script:"),
    store.list("tags:"),
    store.list("cover:"),
  ]);
  // 索引已排序，只二分查询书架上的本号，避免每次读取都为全站键重新建表。
  const results = Array.from<ScriptSummary | null>({ length: ids.length }).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      const idx = cursor++;
      const id = ids[idx]!;
      const meta = await loadScriptSummaryMeta(store, id, !!knownKeys || containsKey(scriptKeys, scriptKey(id)));
      if (!meta) continue;
      // 「已标注」徽章和打开剧本时能否命中缓存一致(任何模型标的都算)
      const [hasAnnotations, tags, cover] = await Promise.all([
        hasCurrentAnnotationCacheForMeta(store, meta, keysWithPrefix(annKeys, `ann:${meta.id}:`)),
        containsKey(tagKeys, tagKey(meta.id)) ? loadTags(store, meta.id) : null,
        containsKey(coverKeys, coverKey(meta.id)) ? loadCover(store, meta.id) : null,
      ]);
      results[idx] = {
        ...scriptMetaToBase(meta),
        ...(cover ? { cover: cover.url } : {}),
        hasAnnotations,
        tags: tagSummary(tags),
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(SUMMARIZE_CONCURRENCY, ids.length) }, worker));
  return results.filter((item): item is ScriptSummary => item !== null);
}

/** 全部缓存剧本(管理员后台审阅用),按抓取时间降序。 */
export async function listAllScripts(store: KVStore): Promise<ScriptSummary[]> {
  const keys = await store.list("script:");
  const ids = keys.map((k) => k.slice("script:".length));
  const list = await summarize(store, ids, keys);
  list.sort((a, b) => (a.fetchedAt < b.fetchedAt ? 1 : -1));
  return list;
}

/** 某用户书架里的剧本,按云端最近活跃时间(最近阅读/加入)降序,并附带云端阅读进度。 */
function sharedLibraryScripts(
  store: KVStore,
  slug: string,
): Promise<ScriptSummary[]> {
  let reads = libraryReads.get(store);
  if (!reads) libraryReads.set(store, reads = new Map());
  let flight = reads.get(slug);
  if (!flight) {
    flight = readLibraryScripts(store, slug).finally(() => {
      if (reads.get(slug) === flight) reads.delete(slug);
    });
    reads.set(slug, flight);
  }
  return flight;
}

/** 调用方可独立排序、修改嵌套进度和标签，不影响其他读者或摘要缓存。 */
export async function listLibraryScripts(store: KVStore, slug: string): Promise<ScriptSummary[]> {
  return structuredClone(await sharedLibraryScripts(store, slug));
}

/** HTTP 书架只读快照，直接序列化，不再深拷贝全部标签、角色和进度。 */
export async function libraryScriptsJson(store: KVStore, slug: string): Promise<string> {
  return (await libraryScriptsResponse(store, slug)).body;
}

const LIBRARY_RESPONSE_TTL_MS = 60_000;
const LIBRARY_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const LIBRARY_RESPONSE_MAX_USERS = 200;
const LIBRARY_RESPONSE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

/**
 * 带 ETag 的有界 HTTP 书架快照缓存：
 * - 命中时 304 和 200 均零 store 读取、零排序、零序列化、零 SHA-256。
 * - 任意书架/封面/标签/标注/剧本变更立即递增版本号并失效；同时遵循 60 秒 TTL 与外部 cron 同步。
 * - 异步构造期间若发生写入，丢弃过期结果不回填，保证读写一致。
 */
export async function libraryScriptsResponse(
  store: KVStore,
  slug: string,
): Promise<{ body: string; etag: string }> {
  const cache = getLibraryResponseCache(store);
  const now = Date.now();
  const hit = cache.entries.get(slug);
  if (hit && hit.expiresAt > now) {
    cache.entries.delete(slug);
    cache.entries.set(slug, hit);
    return { body: hit.body, etag: hit.etag };
  }
  if (hit) {
    cache.entries.delete(slug);
    cache.bytes = Math.max(0, cache.bytes - hit.bytes);
  }
  const rev = libraryRevisionOf(cache, slug);
  const list = await sharedLibraryScripts(store, slug);
  const body = JSON.stringify(list.map(({ paragraphCount: _count, fetchedAt: _date, ...item }) => item));
  const etag = await weakEtag(body);
  const bytes = body.length * 2 + etag.length * 2 + 128;
  if (libraryRevisionOf(cache, slug) === rev && bytes <= LIBRARY_RESPONSE_MAX_ENTRY_BYTES) {
    const prev = cache.entries.get(slug);
    if (prev) {
      cache.entries.delete(slug);
      cache.bytes = Math.max(0, cache.bytes - prev.bytes);
    }
    while (cache.entries.size >= LIBRARY_RESPONSE_MAX_USERS || cache.bytes + bytes > LIBRARY_RESPONSE_MAX_BYTES) {
      const oldest = cache.entries.keys().next().value;
      if (oldest === undefined) break;
      const evicted = cache.entries.get(oldest);
      cache.entries.delete(oldest);
      if (evicted) cache.bytes = Math.max(0, cache.bytes - evicted.bytes);
    }
    const earliestTagExpiry = store.earliestNamespaceExpiry?.("tags") ?? Infinity;
    const expiresAt = Math.min(Date.now() + LIBRARY_RESPONSE_TTL_MS, earliestTagExpiry);
    if (expiresAt > Date.now()) {
      cache.entries.set(slug, { body, etag, bytes, expiresAt });
      cache.bytes += bytes;
    }
  }
  return { body, etag };
}

async function readLibraryScripts(store: KVStore, slug: string): Promise<ScriptSummary[]> {
  const entries = await listLibrary(store, slug);
  const byId = new Map(entries.map((e) => [e.id, e]));
  const summaries = await summarize(store, entries.map((e) => e.id));
  return summaries.map((item) => {
    const entry = byId.get(item.id);
    if (!entry) return item;
    return {
      ...item,
      ...(entry.addedAt ? { addedAt: entry.addedAt } : {}),
      ...(entry.lastReadAt ? { lastReadAt: entry.lastReadAt } : {}),
      ...(entry.readPos ? { readPos: entry.readPos } : {}),
    };
  });
}

/** 彻底删除剧本本体:script + article + 标注 + 分析缓存,并清掉所有用户书架里的索引。 */
export async function deleteScript(store: KVStore, id: string): Promise<void> {
  await withInvalidatedScriptLifecycle(store, id, async () => {
    notifyScriptDeleted(store, id);
    evictAnnotationMemo(store, id);
    // 先断开可重建源:若后续删除失败,最多暂留现有 script,不会被 article 复活。
    await store.delete(articleKey(id));
    await store.delete(scriptKey(id));
    evictScriptDoc(store, id);
    evictScriptMeta(store, id);
    invalidateLibraryReads(store);
    await store.delete(scriptMetaKey(id));
    await store.delete(annMetaKey(id));
    for (const ns of [
      "ann",
      "an",
      REVIEW_NAMESPACE,
      EVAL_REVIEW_NAMESPACE,
      "analysis",
      "an-score",
      "an-aiprob",
      "an-aistyle",
      "an-ovw",
      "ann-guide",
      "ann-rag",
      "eval-an",
      "eval-an-aiprob",
      "tagsug",
      "tts",
      // 朗读导演的按场说戏
      "vdir",
      // 旧版「角色声音识别」的存档,已停用,只在删本时顺手清掉
      "vcast",
      // 有声剧制作台:逐句的版本和覆盖项、导出记录(音频文件在 BlobStore,由删除路由清)
      "studio-line",
      "studio-export",
    ]) {
      for (const key of await store.list(`${ns}:${id}:`)) await store.delete(key);
    }
    await store.delete(`studio:${id}`);
    await store.delete(`studio-job:${id}`);
    await store.delete(tagKey(id));
    await store.delete(coverKey(id));
    // clutter:{id} 没有末尾冒号,上面的命名空间前缀删不到它
    await store.delete(clutterKey(id));
    await removeIdFromAllLibraries(store, id);
  });
}
