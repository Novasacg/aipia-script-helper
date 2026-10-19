import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc, ScriptSource, ScriptSummary } from "../types.ts";
import { withExternalContentRefreshLock } from "./external-content-refresh.ts";
import { articleUrl, fetchArticleDetail } from "./fetcher.ts";
import { loadTags, tagKey, tagSummary } from "./tags.ts";
import { notifyScriptSaved } from "./script-events.ts";
import { hasAnnotationArtifacts, hasCurrentAnnotationCache, legacyAnnotationKey } from "./annotation-cache.ts";
import { listLibrary, removeIdFromAllLibraries } from "./library.ts";
import { extractPageParts, PARSER_VERSION, parseArticle } from "./parser.ts";
import { loadScript } from "./script-loader.ts";
import {
  assertScriptGenerationCurrent,
  captureScriptGeneration,
  ScriptUnavailableError,
  type ScriptGenerationToken,
  withCurrentScriptGeneration,
  withInvalidatedScriptLifecycle,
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
/** @deprecated 新写入请使用 annotationCacheKey；保留导出供旧数据/工具兼容。 */
export const annKey = legacyAnnotationKey;

export interface IngestInput {
  id: string;
  url?: string;
  fullHtml: string;
  source: ScriptSource;
  upstreamTags?: string[];
}

interface PreparedIngest {
  record: ArticleRecord;
  doc: ScriptDoc;
}

/** 先完成正文提取与解析；纯计算失败时不留下半份 article。 */
async function prepareIngest(input: IngestInput): Promise<PreparedIngest> {
  const parts = extractPageParts(input.fullHtml);
  if (!parts) throw new ArticleNotFoundError();
  const fetchedAt = new Date().toISOString();
  const url = input.url ?? articleUrl(input.id);
  const record: ArticleRecord = {
    id: input.id,
    url,
    title: parts.title,
    description: parts.description,
    articleHtml: parts.articleHtml,
    knownRoles: parts.knownRoles,
    ...(input.upstreamTags?.length ? { upstreamTags: input.upstreamTags } : {}),
    source: input.source,
    fetchedAt,
  };
  const doc = await parseArticle(
    { id: input.id, url, title: parts.title, description: parts.description, source: input.source, fetchedAt },
    parts.articleHtml,
    parts.knownRoles,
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
    await putJson(store, articleKey(token.id), prepared.record);
    await putJson(store, scriptKey(token.id), prepared.doc);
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

export interface BookmarkletIngestResult {
  doc: ScriptDoc;
  /** false = 已有共享版本被保留,本次导入未写入 article/script。 */
  written: boolean;
}

const plainText = (paragraphs: ScriptDoc["paragraphs"]) =>
  paragraphs.map((p) => p.text).join("").replace(/\s+/g, "");

/**
 * 书签导入能否替换一份被判定「可能不完整」的公开抓取版本:新版必须完整覆盖旧版正文
 * (旧版去掉可能被截在半句的末段后,是新版的前缀),且确实更长。只能"补全",不能改写已有内容。
 */
export function bookmarkletExtendsTruncated(existing: ScriptDoc, next: ScriptDoc): boolean {
  if (!existing.maybeTruncated || existing.source !== "public-fetch" || next.maybeTruncated) return false;
  const oldText = plainText(existing.paragraphs);
  const freshText = plainText(next.paragraphs);
  if (!oldText || freshText.length <= oldText.length) return false;
  const head = existing.paragraphs.length > 1 ? plainText(existing.paragraphs.slice(0, -1)) : oldText;
  return head.length > 0 && freshText.startsWith(head);
}

/** 锁内读取当前共享版本;不调用 loadScript(它自己会拿同一把生命周期锁)。 */
async function currentDocInLock(store: KVStore, id: string): Promise<ScriptDoc | null> {
  const doc = await getJson<ScriptDoc>(store, scriptKey(id));
  if (doc?.id === id && doc.parserVersion === PARSER_VERSION) return doc;
  const record = await getJson<ArticleRecord>(store, articleKey(id));
  if (!record) return doc?.id === id ? doc : null;
  return parseArticle(
    {
      id: record.id, url: record.url, title: record.title, description: record.description,
      source: record.source, fetchedAt: record.fetchedAt,
    },
    record.articleHtml,
    record.knownRoles,
  );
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
): Promise<BookmarkletIngestResult> {
  const token = await captureScriptGeneration(store, input.id);
  return withExternalContentRefreshLock(store, token, undefined, async () => {
    await assertScriptGenerationCurrent(store, token);
    const prepared = await prepareIngest(input);
    return withCurrentScriptGeneration(store, token, async () => {
      const existing = await currentDocInLock(store, input.id);
      if (existing && !options.overwrite && !bookmarkletExtendsTruncated(existing, prepared.doc)) {
        return { doc: existing, written: false };
      }
      await putJson(store, articleKey(token.id), prepared.record);
      await putJson(store, scriptKey(token.id), prepared.doc);
      notifyScriptSaved(store, token.id);
      return { doc: prepared.doc, written: true };
    });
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
    await putJson(store, articleKey(input.id), prepared.record);
    try {
      await putJson(store, scriptKey(input.id), prepared.doc);
    } catch (error) {
      throw new UploadCanonicalPersistedError(error);
    }
    notifyScriptSaved(store, input.id);
    return { doc: prepared.doc, created: true };
  });
}

export async function fetchAndIngest(
  store: KVStore,
  id: string,
  signal?: AbortSignal,
): Promise<ScriptDoc> {
  const token = await captureScriptGeneration(store, id);
  return withExternalContentRefreshLock(store, token, signal, async () => {
    // 排队时可能已被管理员删除；在发起远程请求前先拒绝旧代。
    await assertScriptGenerationCurrent(store, token);
    const { html: fullHtml, upstreamTags } = await fetchArticleDetail(id, signal);

    // DOM 提取与解析可能较慢，不应阻塞删除或其他短提交。
    signal?.throwIfAborted();
    const prepared = await prepareIngest({ id, fullHtml, source: "public-fetch", upstreamTags });

    return commitPreparedAtGeneration(store, token, prepared, signal);
  });
}

/** 把一组剧本 id 汇总成列表项;跳过本体已不存在的 id,保持输入顺序。 */
async function summarize(store: KVStore, ids: string[], annotationFingerprint?: string): Promise<ScriptSummary[]> {
  const summaries: ScriptSummary[] = [];
  for (const id of ids) {
    const doc = await loadScript(store, id);
    if (!doc) continue;
    const hasAnnotations = annotationFingerprint
      ? await hasCurrentAnnotationCache(store, doc, annotationFingerprint)
      : await hasAnnotationArtifacts(store, doc);
    summaries.push({
      id: doc.id,
      title: doc.title,
      source: doc.source,
      fetchedAt: doc.fetchedAt,
      paragraphCount: doc.paragraphs.length,
      dialogueCount: doc.paragraphs.filter((p) => p.type === "dialogue").length,
      roleNames: doc.roles.map((r) => r.name),
      maybeTruncated: doc.maybeTruncated,
      hasAnnotations,
      tags: tagSummary(await loadTags(store, doc.id)),
    });
  }
  return summaries;
}

/** 全部缓存剧本(管理员后台审阅用),按抓取时间降序。 */
export async function listAllScripts(store: KVStore, annotationFingerprint?: string): Promise<ScriptSummary[]> {
  const ids = (await store.list("script:")).map((k) => k.slice("script:".length));
  const list = await summarize(store, ids, annotationFingerprint);
  list.sort((a, b) => (a.fetchedAt < b.fetchedAt ? 1 : -1));
  return list;
}

/** 某用户书架里的剧本,按加入书架时间降序(listLibrary 已排序,此处保持其顺序)。 */
export async function listLibraryScripts(
  store: KVStore,
  slug: string,
  annotationFingerprint?: string,
): Promise<ScriptSummary[]> {
  const entries = await listLibrary(store, slug);
  return summarize(store, entries.map((e) => e.id), annotationFingerprint);
}

/** 彻底删除剧本本体:script + article + 标注 + 分析缓存,并清掉所有用户书架里的索引。 */
export async function deleteScript(store: KVStore, id: string): Promise<void> {
  await withInvalidatedScriptLifecycle(store, id, async () => {
    // 先断开可重建源:若后续删除失败,最多暂留现有 script,不会被 article 复活。
    await store.delete(articleKey(id));
    await store.delete(scriptKey(id));
    for (const ns of [
      "ann",
      "an",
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
    ]) {
      for (const key of await store.list(`${ns}:${id}:`)) await store.delete(key);
    }
    await store.delete(tagKey(id));
    await removeIdFromAllLibraries(store, id);
  });
}
