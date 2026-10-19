import { Hono } from "hono";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { recordAction } from "../http/audit.ts";
import { extractArticleId, PublicFetchError } from "../core/fetcher.ts";
import { addToLibrary, removeFromLibrary } from "../core/library.ts";
import { ScriptUnavailableError } from "../core/script-lifecycle.ts";
import {
  ArticleNotFoundError,
  fetchAndIngest,
  listLibraryScripts,
  loadScript,
} from "../core/script-service.ts";
import { scriptView } from "../http/views.ts";
import { clutterView } from "../core/clutter.ts";
import { annotationConfigFingerprint } from "../core/annotator.ts";
import { effectiveConfig } from "../core/settings.ts";

export function scriptRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store } = deps;

  // 列表只返回当前用户书架里的剧本;全局缓存池留给管理员后台审阅。
  app.get("/", async (c) => {
    // 「已标注」徽章按当前标注配置判断，和打开剧本时能否命中缓存一致
    const fingerprint = annotationConfigFingerprint(await effectiveConfig(store, deps.config));
    return c.json(await listLibraryScripts(store, c.get("identity").slug, fingerprint));
  });

  app.post("/", async (c) => {
    const slug = c.get("identity").slug;
    const body = await c.req.json().catch(() => ({}));
    const id = extractArticleId(String(body.url ?? ""));
    if (!id) return c.json({ error: "请输入剧本本号或 aipiaxi 详情页链接" }, 400);

    if (!body.refresh) {
      try {
        const existing = await loadScript(store, id);
        if (existing) {
          await addToLibrary(store, slug, id);
          await recordAction(store, c, "add-script", `${existing.title}(${id})·缓存`);
          return c.json({ ...scriptView(existing), fromCache: true });
        }
      } catch (err) {
        if (err instanceof ScriptUnavailableError) {
          return c.json({ error: err.message }, 404);
        }
        throw err;
      }
    }

    try {
      const doc = await fetchAndIngest(store, id, c.req.raw.signal);
      await addToLibrary(store, slug, id);
      await recordAction(store, c, "add-script", `${doc.title}(${id})`);
      return c.json(scriptView(doc));
    } catch (err) {
      if (err instanceof ScriptUnavailableError) {
        return c.json({ error: err.message }, 404);
      }
      if (err instanceof ArticleNotFoundError) {
        return c.json({ error: err.message }, 502);
      }
      if (err instanceof PublicFetchError) {
        return c.json({ error: err.message }, 502);
      }
      throw err;
    }
  });

  // 打开任意缓存剧本(支持链接/书签分享),并收入自己的书架。
  app.get("/:id", async (c) => {
    const id = c.req.param("id");
    try {
      const doc = await loadScript(store, id);
      if (!doc) return c.json({ error: "未找到该剧本" }, 404);
      await addToLibrary(store, c.get("identity").slug, id);
      // 制作信息只是显示层的折叠提示，单独字段返回，正文和段落编号不变
      return c.json({ ...scriptView(doc), clutter: await clutterView(store, doc) });
    } catch (err) {
      if (err instanceof ScriptUnavailableError) {
        return c.json({ error: err.message }, 404);
      }
      throw err;
    }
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
