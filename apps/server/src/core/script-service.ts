import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc, ScriptSource, ScriptSummary } from "../types.ts";
import { withExternalContentRefreshLock } from "./external-content-refresh.ts";
import { articleUrl } from "./fetcher.ts";
import { loadTags, tagKey, tagSummary } from "./tags.ts";
import { coverKey, loadCover } from "./covers.ts";
import { clutterKey } from "./clutter.ts";
import { notifyScriptSaved } from "./script-events.ts";
import { annMetaKey, hasCurrentAnnotationCacheForMeta } from "./annotation-cache.ts";
import { listLibrary, removeIdFromAllLibraries } from "./library.ts";
import { extractPageParts, PARSER_VERSION, parseArticle } from "./parser.ts";
import { loadScript, reparseStoredArticle } from "./script-loader.ts";
import {
  buildScriptMeta,
  loadScriptMeta,
  scriptMetaKey,
  scriptMetaToBase,
  syncScriptMeta,
  type ScriptMetaRecord,
} from "./script-meta.ts";
import {
  assertScriptGenerationCurrent,
  captureScriptGeneration,
  readCachedScriptDoc,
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
  const parts = extractPageParts(input.fullHtml);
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
  return { record, doc };
}

/** 只在最终落库时持有生命周期锁，使 article/script 与硬删除不会交错。 */
function commitPreparedAtGeneration(
  store: KVStore,
  token: ScriptGenerationToken,
  prepared: PreparedIngest,
  signal?: AbortSignal,
): Promise<ScriptDoc> {
  return withCurrentScriptGeneration(store, token, async () => {
    signal?.throwIfAborted();
    await store.delete(scriptMetaKey(token.id)).catch(() => {});
    await putJson(store, articleKey(token.id), prepared.record);
    await putJson(store, scriptKey(token.id), prepared.doc);
    await syncScriptMeta(store, prepared.doc);
    notifyScriptSaved(store, token.id);
    return prepared.doc;
  });
}

export async function ingestPage(store: KVStore, input: IngestInput): Promise<ScriptDoc> {
  const token = await captureScriptGeneration(store, input.id);
  return withExternalContentRefreshLock(store, token, undefined, async () => {
    await assertScriptGenerationCurrent(store, token);
    const prepared = await prepareIngest(input);
    return commitPreparedAtGeneration(store, token, prepared);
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
  const doc = await getJson<ScriptDoc>(store, scriptKey(id));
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
  return withCurrentScriptGeneration(store, token, async () => {
    signal?.throwIfAborted();
    const existing = await currentDocInLock(store, token.id);
    if (existing && keep(existing)) return { doc: existing, written: false };
    await store.delete(scriptMetaKey(token.id)).catch(() => {});
    await putJson(store, articleKey(token.id), prepared.record);
    await putJson(store, scriptKey(token.id), prepared.doc);
    await syncScriptMeta(store, prepared.doc);
    notifyScriptSaved(store, token.id);
    return { doc: prepared.doc, written: true };
  });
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
  return withCurrentScriptGeneration(store, token, async () => {
    const existing = await getJson<ScriptDoc>(store, scriptKey(input.id));
    if (existing?.id === input.id && existing.parserVersion === PARSER_VERSION) {
      return { doc: existing, created: false };
    }
    const prepared = await prepareIngest(input);
    await store.delete(scriptMetaKey(input.id)).catch(() => {});
    await putJson(store, articleKey(input.id), prepared.record);
    try {
      await putJson(store, scriptKey(input.id), prepared.doc);
    } catch (error) {
      throw new UploadCanonicalPersistedError(error);
    }
    await syncScriptMeta(store, prepared.doc);
    notifyScriptSaved(store, input.id);
    return { doc: prepared.doc, created: true };
  });
}

/**
 * 公开抓取只能替换公开抓取版本:书签导入/登录抓取/上传的共享正文通常是全文,
 * 公开预览可能被截断,覆盖会改 contentHash、让全站已有标注与分析失配。
 * 只有管理员显式 overwrite 才能用公开版本替换它们。
 */
const keepOverPublicFetch = (existing: ScriptDoc, overwrite?: boolean) =>
  existing.source !== "public-fetch" && !overwrite;

/**
 * 公开版本入库(详情由玩家浏览器从爱Pia戏取回,见 fetcher.ts 的 articleDetailFromBrowser)。
 * load 在刷新锁内、确认不必保留已有版本后才调用。
 */
export async function ingestPublicArticle(
  store: KVStore,
  id: string,
  load: () => Promise<{ html: string; upstreamTags: string[]; knownRoles?: string[] }>,
  options: { signal?: AbortSignal; overwrite?: boolean } = {},
): Promise<GuardedIngestResult> {
  const { signal } = options;
  const token = await captureScriptGeneration(store, id);
  return withExternalContentRefreshLock(store, token, signal, async () => {
    // 排队时可能已被管理员删除；在取详情前先拒绝旧代。已有受保护版本时不必再取。
    const current = await withCurrentScriptGeneration(store, token, () => currentDocInLock(store, id));
    if (current && keepOverPublicFetch(current, options.overwrite)) return { doc: current, written: false };
    const { html: fullHtml, upstreamTags, knownRoles } = await load();

    // DOM 提取与解析可能较慢，不应阻塞删除或其他短提交。
    signal?.throwIfAborted();
    const prepared = await prepareIngest({ id, fullHtml, source: "public-fetch", upstreamTags, knownRoles });

    // 上传不走刷新锁，抓取期间可能已落库；提交时再复核一次。
    return commitPreparedUnlessKept(
      store,
      token,
      prepared,
      (existing) => keepOverPublicFetch(existing, options.overwrite),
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
async function summarize(store: KVStore, ids: string[]): Promise<ScriptSummary[]> {
  if (!ids.length) return [];
  // 并发预列 ann/script/tags/cover 目录索引:未打标/无标签/无封面的剧本零额外读取
  const [annKeys, scriptKeys, tagKeys, coverKeys] = await Promise.all([
    store.list("ann:"),
    store.list("script:"),
    store.list("tags:"),
    store.list("cover:"),
  ]);
  const annByScript = new Map<string, string[]>();
  const annPrefix = "ann:";
  for (const key of annKeys) {
    const sep = key.indexOf(":", annPrefix.length);
    if (sep <= annPrefix.length) continue;
    const sid = key.slice(annPrefix.length, sep);
    const list = annByScript.get(sid);
    if (list) list.push(key);
    else annByScript.set(sid, [key]);
  }
  const scriptKeySet = new Set(scriptKeys);
  const tagKeySet = new Set(tagKeys);
  const coverKeySet = new Set(coverKeys);
  const results = Array.from<ScriptSummary | null>({ length: ids.length }).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      const idx = cursor++;
      const id = ids[idx]!;
      const meta = await loadScriptSummaryMeta(store, id, scriptKeySet.has(scriptKey(id)));
      if (!meta) continue;
      // 「已标注」徽章和打开剧本时能否命中缓存一致(任何模型标的都算)
      const [hasAnnotations, tags, cover] = await Promise.all([
        hasCurrentAnnotationCacheForMeta(store, meta, annByScript.get(meta.id) ?? []),
        tagKeySet.has(tagKey(meta.id)) ? loadTags(store, meta.id) : Promise.resolve(null),
        coverKeySet.has(coverKey(meta.id)) ? loadCover(store, meta.id) : Promise.resolve(null),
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
  const ids = (await store.list("script:")).map((k) => k.slice("script:".length));
  const list = await summarize(store, ids);
  list.sort((a, b) => (a.fetchedAt < b.fetchedAt ? 1 : -1));
  return list;
}

/** 某用户书架里的剧本,按云端最近活跃时间(最近阅读/加入)降序,并附带云端阅读进度。 */
export async function listLibraryScripts(
  store: KVStore,
  slug: string,
): Promise<ScriptSummary[]> {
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
    // 先断开可重建源:若后续删除失败,最多暂留现有 script,不会被 article 复活。
    await store.delete(articleKey(id));
    await store.delete(scriptKey(id));
    await store.delete(scriptMetaKey(id));
    await store.delete(annMetaKey(id));
    for (const ns of [
      "ann",
      "an",
      "an-review",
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
