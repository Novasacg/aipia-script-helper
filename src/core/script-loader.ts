import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc } from "../types.ts";
import { parseArticle, PARSER_VERSION } from "./parser.ts";
import { withScriptLifecycle } from "./script-lifecycle.ts";

/** 读取 ScriptDoc;parserVersion 落后时自动从原始层重解析。 */
export async function loadScript(store: KVStore, id: string): Promise<ScriptDoc | null> {
  return withScriptLifecycle(store, id, async () => {
    const doc = await getJson<ScriptDoc>(store, `script:${id}`);
    if (doc && doc.parserVersion === PARSER_VERSION) return doc;
    const record = await getJson<ArticleRecord>(store, `article:${id}`);
    // 需要重解析却没有原始层时,绝不返回过期 parserVersion 的 doc(段落 id/类型可能已变)。
    if (!record) return null;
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
    await putJson(store, `script:${id}`, fresh);
    return fresh;
  });
}
