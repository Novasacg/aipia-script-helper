import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import { ScriptUnavailableError, requireScript, withScriptLifecycle } from "./script-lifecycle.ts";
import { AccountUnavailableError, withAccountWrite } from "./account-lifecycle.ts";
import { loadScript } from "./script-loader.ts";

/**
 * 个人书架:决定每个用户在剧本列表里看到哪些剧本。
 *
 * 剧本本体(article/script/ann/analysis)仍是全局共享的缓存池——同一剧本只抓取/解析一次,
 * 标注与分析按 contentHash 全局复用以省钱;管理员后台审阅的也是这个全局池。
 * 书架只是叠在其上的一层"谁收藏了哪些 id"索引。
 *
 * key: `lib:{slug}:{id}` → { id, addedAt }
 * slug 取自鉴权身份(普通用户的 slug,或 __shared__ 等特殊身份);
 * slug 与 id 都不含冒号,FsStore 按首个冒号分命名空间,故 key 结构稳定。
 */

interface LibEntry {
  id: string;
  addedAt: string;
}

const libKey = (slug: string, id: string) => `lib:${slug}:${id}`;
const libPrefix = (slug: string) => `lib:${slug}:`;

/** 加入书架。幂等:已在架上则保留原 addedAt,不刷新排序。 */
async function writeLibraryEntry(
  store: KVStore,
  slug: string,
  id: string,
  allowDisabled: boolean,
): Promise<boolean> {
  return withAccountWrite(
    store,
    slug,
    () =>
      withScriptLifecycle(store, id, async () => {
        await requireScript(store, id);
        const key = libKey(slug, id);
        if (await store.get(key)) return false;
        await putJson(store, key, { id, addedAt: new Date().toISOString() });
        return true;
      }),
    { allowDisabled },
  );
}

export async function addToLibrary(store: KVStore, slug: string, id: string): Promise<boolean> {
  return writeLibraryEntry(store, slug, id, false);
}

/** 移出书架。只删这一层索引,绝不触碰剧本本体(本体留给管理员后台清理)。 */
export async function removeFromLibrary(store: KVStore, slug: string, id: string): Promise<void> {
  await withAccountWrite(store, slug, () => store.delete(libKey(slug, id)));
}

/** 剧本本体被彻底删除时,清掉所有用户书架里指向它的悬挂索引。 */
export async function removeIdFromAllLibraries(store: KVStore, id: string): Promise<void> {
  const suffix = `:${id}`;
  for (const key of await store.list("lib:")) {
    if (key.endsWith(suffix)) await store.delete(key);
  }
}

/** 某用户书架里的条目,按加入时间降序(最近收藏在前)。 */
export async function listLibrary(store: KVStore, slug: string): Promise<LibEntry[]> {
  const prefix = libPrefix(slug);
  const entries: LibEntry[] = [];
  for (const key of await store.list(prefix)) {
    const entry = await getJson<LibEntry>(store, key);
    // 值损坏时从 key 末段还原 id(addedAt 置空,排到最后)
    entries.push(entry?.id ? entry : { id: key.slice(prefix.length), addedAt: "" });
  }
  entries.sort((a, b) => (a.addedAt < b.addedAt ? 1 : -1));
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
