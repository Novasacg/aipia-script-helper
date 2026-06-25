import { Hono } from "hono";
import type { AppDeps, AppEnv } from "../app.ts";
import { recordAction } from "../core/audit.ts";
import { extractArticleId } from "../core/fetcher.ts";
import { addToLibrary, removeFromLibrary } from "../core/library.ts";
import {
  ArticleNotFoundError,
  fetchAndIngest,
  listLibraryScripts,
  loadScript,
} from "../core/script-service.ts";

export function scriptRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store } = deps;

  // 列表只返回当前用户书架里的剧本;全局缓存池留给管理员后台审阅。
  app.get("/", async (c) => c.json(await listLibraryScripts(store, c.get("identity").slug)));

  app.post("/", async (c) => {
    const slug = c.get("identity").slug;
    const body = await c.req.json().catch(() => ({}));
    const id = extractArticleId(String(body.url ?? ""));
    if (!id) return c.json({ error: "请输入剧本数字 ID 或 aipiaxi 剧本链接" }, 400);

    if (!body.refresh) {
      const existing = await loadScript(store, id);
      if (existing) {
        await addToLibrary(store, slug, id);
        await recordAction(store, c, "add-script", `${existing.title}(${id})·缓存`);
        return c.json({ ...existing, fromCache: true });
      }
    }

    try {
      const doc = await fetchAndIngest(store, id);
      await addToLibrary(store, slug, id);
      await recordAction(store, c, "add-script", `${doc.title}(${id})`);
      return c.json(doc);
    } catch (err) {
      if (err instanceof ArticleNotFoundError) {
        return c.json({ error: err.message }, 502);
      }
      return c.json({ error: `抓取失败:${err instanceof Error ? err.message : String(err)}` }, 502);
    }
  });

  // 打开任意缓存剧本(支持链接/书签分享),并收入自己的书架。
  app.get("/:id", async (c) => {
    const id = c.req.param("id");
    const doc = await loadScript(store, id);
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    await addToLibrary(store, c.get("identity").slug, id);
    return c.json(doc);
  });

  // 从「我的书架」移除:只删个人索引,不动剧本本体与共享缓存(彻底删除在管理员后台)。
  app.delete("/:id", async (c) => {
    const id = c.req.param("id");
    const doc = await loadScript(store, id);
    await removeFromLibrary(store, c.get("identity").slug, id);
    await recordAction(store, c, "delete-script", doc ? `${doc.title}(${id})·移出书架` : `${id}·移出书架`);
    return c.json({ ok: true });
  });

  return app;
}
