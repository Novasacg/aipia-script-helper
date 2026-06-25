import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc, ScriptSource, ScriptSummary } from "../types.ts";
import { articleUrl, fetchArticlePage } from "./fetcher.ts";
import { listLibrary, removeIdFromAllLibraries } from "./library.ts";
import { extractPageParts, parseArticle, PARSER_VERSION } from "./parser.ts";

export class ArticleNotFoundError extends Error {
  constructor() {
    super("页面中未找到剧本正文(可能需要登录,或站点已改版)");
  }
}

const articleKey = (id: string) => `article:${id}`;
const scriptKey = (id: string) => `script:${id}`;
export const annKey = (id: string, contentHash: string) => `ann:${id}:${contentHash.slice(0, 8)}`;

export interface IngestInput {
  id: string;
  url?: string;
  fullHtml: string;
  source: ScriptSource;
}

/** 完整页面 HTML → 提取正文 → 存原始层 + 解析层 → 返回 ScriptDoc */
export async function ingestPage(store: KVStore, input: IngestInput): Promise<ScriptDoc> {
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
    source: input.source,
    fetchedAt,
  };
  await putJson(store, articleKey(input.id), record);
  const doc = await parseArticle(
    { id: input.id, url, title: parts.title, description: parts.description, source: input.source, fetchedAt },
    parts.articleHtml,
    parts.knownRoles,
  );
  await putJson(store, scriptKey(input.id), doc);
  return doc;
}

export async function fetchAndIngest(store: KVStore, id: string): Promise<ScriptDoc> {
  const fullHtml = await fetchArticlePage(id);
  return ingestPage(store, { id, fullHtml, source: "public-fetch" });
}

/** 读取 ScriptDoc;parserVersion 落后时自动从原始层重解析 */
export async function loadScript(store: KVStore, id: string): Promise<ScriptDoc | null> {
  const doc = await getJson<ScriptDoc>(store, scriptKey(id));
  if (doc && doc.parserVersion === PARSER_VERSION) return doc;
  const record = await getJson<ArticleRecord>(store, articleKey(id));
  if (!record) return doc;
  const fresh = await parseArticle(
    {
      id: record.id,
      url: record.url,
      title: record.title,
      description: record.description,
      source: record.source,
      fetchedAt: record.fetchedAt,
    },
    record.articleHtml,
    record.knownRoles,
  );
  await putJson(store, scriptKey(id), fresh);
  return fresh;
}

/** 把一组剧本 id 汇总成列表项;跳过本体已不存在的 id,保持输入顺序。 */
async function summarize(store: KVStore, ids: string[]): Promise<ScriptSummary[]> {
  const summaries: ScriptSummary[] = [];
  for (const id of ids) {
    const doc = await loadScript(store, id);
    if (!doc) continue;
    const hasAnnotations = (await store.get(annKey(doc.id, doc.contentHash))) !== null;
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
    });
  }
  return summaries;
}

/** 全部缓存剧本(管理员后台审阅用),按抓取时间降序。 */
export async function listAllScripts(store: KVStore): Promise<ScriptSummary[]> {
  const ids = (await store.list("script:")).map((k) => k.slice("script:".length));
  const list = await summarize(store, ids);
  list.sort((a, b) => (a.fetchedAt < b.fetchedAt ? 1 : -1));
  return list;
}

/** 某用户书架里的剧本,按加入书架时间降序(listLibrary 已排序,此处保持其顺序)。 */
export async function listLibraryScripts(store: KVStore, slug: string): Promise<ScriptSummary[]> {
  const entries = await listLibrary(store, slug);
  return summarize(store, entries.map((e) => e.id));
}

/** 彻底删除剧本本体:script + article + 标注 + 分析缓存,并清掉所有用户书架里的索引。 */
export async function deleteScript(store: KVStore, id: string): Promise<void> {
  await store.delete(scriptKey(id));
  await store.delete(articleKey(id));
  for (const key of await store.list(`ann:${id}:`)) await store.delete(key);
  for (const key of await store.list(`analysis:${id}:`)) await store.delete(key);
  for (const ns of ["an-score", "an-aiprob", "an-ovw"]) {
    for (const key of await store.list(`${ns}:${id}:`)) await store.delete(key);
  }
  await removeIdFromAllLibraries(store, id);
}
