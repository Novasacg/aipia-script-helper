import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { recordAction } from "../http/audit.ts";
import { createRateLimitChecker, modelRateLimiter, rateLimitedResponse } from "../http/rate-limit.ts";
import { prepareBrowserArticle, extractArticleId, MAX_PUBLIC_FETCH_BYTES, PublicFetchError, SCRIPT_ID_RE } from "../core/fetcher.ts";
import { etagMatches } from "../http/etag.ts";
import { parseCoverUrl, saveCover } from "../core/covers.ts";
import {
  addToLibrary,
  readLibraryEntry,
  removeFromLibrary,
  restoreToLibrary,
  sanitizeReadingPos,
  touchLibraryRead,
  updateLibraryProgress,
  type RestoreLibSnapshot,
} from "../core/library.ts";
import { loadTags, tagSummary } from "../core/tags.ts";
import { captureScriptGeneration, scriptSnapshotEpoch, ScriptUnavailableError } from "../core/script-lifecycle.ts";
import {
  ArticleNotFoundError,
  hasScriptBody,
  ingestPublicArticle,
  libraryScriptsResponse,
  loadScript,
} from "../core/script-service.ts";
import { scriptView, scriptViewJsonPrefix } from "../http/views.ts";
import { clutterView } from "../core/clutter.ts";
import { getJson } from "../storage/types.ts";
import type { ScriptDoc } from "../types.ts";

/** 浏览器交来的详情:正文上限另留一点 JSON 外壳的余量 */
export const BROWSER_DETAIL_BODY_LIMIT = MAX_PUBLIC_FETCH_BYTES + 64 * 1024;
/** 每次都要解析一整本剧本;正常只在添加新本时用到 */
export const BROWSER_DETAIL_RATE_LIMIT = { windowMs: 60_000, perUser: 20, perIp: 40 };

const SHELF_BATCH_MAX = 500;

export function scriptRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store } = deps;

  // 列表只返回当前用户书架里的剧本;全局缓存池留给管理员后台审阅。
  app.get("/", async (c) => {
    const { body, etag } = await libraryScriptsResponse(store, c.get("identity").slug);
    c.header("cache-control", "private, no-cache");
    c.header("vary", "Authorization, Accept-Encoding");
    c.header("etag", etag);
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304);
    }
    return c.body(body, 200, { "content-type": "application/json; charset=utf-8" });
  });

  /**
   * 添加剧本:先查共享缓存;没有(或要刷新)时服务器不自己去爱Pia戏抓,回 409 + code fetch_in_browser,
   * 前端在玩家浏览器里取到详情(上游 JSON 的 data)后改调 /from-browser,由这里校验入库。
   */
  async function addScript(c: Context<AppEnv>, body: Record<string, unknown>, browserDetail?: unknown) {
    const identity = c.get("identity");
    const slug = identity.slug;
    const id = typeof body.url === "number" || typeof body.url === "string" ? extractArticleId(String(body.url)) : null;
    if (!id) return c.json({ error: "请输入剧本本号或 aipiaxi 详情页链接" }, 400);

    // 书架添加后会通过详情接口获取正文和进度，按需只回传本号与标题。
    const addView = (doc: ScriptDoc) => body.summaryOnly === true ? { id: doc.id, title: doc.title } : scriptView(doc);
    const detail = browserDetail && typeof browserDetail === "object" ? browserDetail : null;
    const photo = detail && "id" in detail && "photo" in detail ? parseCoverUrl(detail.photo) : undefined;
    const generation = photo !== undefined ? await captureScriptGeneration(store, id) : null;
    const finishLibraryAdd = async () => {
      await addToLibrary(store, slug, id);
      if (generation && photo !== undefined) {
        await saveCover(store, id, photo, identity, generation);
      }
    };

    try {
      const readDetail = browserDetail === undefined ? undefined : prepareBrowserArticle(id, browserDetail);
      const overwrite = identity.isAdmin && body.overwrite === true;
      if (!body.refresh && !overwrite) {
        const existing = await loadScript(store, id);
        if (existing && hasScriptBody(existing)) {
          await finishLibraryAdd();
          await recordAction(store, c, "add-script", `${existing.title}(${id})·缓存`);
          return c.json({ ...addView(existing), fromCache: true });
        }
      }
      // 旧版页面不认识这个 code,会把 error 显示出来
      if (!readDetail) return c.json({ error: "请刷新页面后重新添加", code: "fetch_in_browser" }, 409);

      // refresh 对所有身份开放,但只能刷新公开抓取版本:非管理员遇到书签/上传等全文版本时原样保留,
      // 只有管理员能用公开版本覆盖,见 ingestPublicArticle。
      const { doc, written } = await ingestPublicArticle(store, id, async () => readDetail(), {
        signal: c.req.raw.signal,
        overwrite, firstAdd: !body.refresh,
      });
      await finishLibraryAdd();
      await recordAction(store, c, "add-script", `${doc.title}(${id})${written ? "" : "·保留已有版本"}`);
      return c.json(written ? addView(doc) : { ...addView(doc), fromCache: true, kept: true });
    } catch (err) {
      if (err instanceof ScriptUnavailableError) {
        return c.json({ error: err.message }, 404);
      }
      if (err instanceof ArticleNotFoundError || err instanceof PublicFetchError) {
        return c.json({ error: err.message }, 422);
      }
      throw err;
    }
  }

  app.post("/", async (c) => {
    const body: unknown = await c.req.json().catch(() => ({}));
    return addScript(c, body && typeof body === "object" ? (body as Record<string, unknown>) : {});
  });

  // 前端在浏览器里取到的详情(上游 JSON 的 data)。正文常有几百 KB,单独放宽请求体上限;
  // 全局鉴权已在前面跑过,未登录的请求读不到这里。
  app.post(
    "/from-browser",
    modelRateLimiter("script-from-browser", BROWSER_DETAIL_RATE_LIMIT),
    bodyLimit({
      maxSize: BROWSER_DETAIL_BODY_LIMIT,
      onError: (c) => c.json({ error: "剧本太长,请改用书签导入", code: "payload_too_large" }, 413),
    }),
    async (c) => {
      const body: unknown = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object" || !("detail" in body)) return c.json({ error: "缺少剧本详情" }, 400);
      return addScript(c, body as Record<string, unknown>, (body as { detail: unknown }).detail);
    },
  );

  // 打开任意缓存剧本(支持链接/书签分享),收入自己的书架并刷新云端最近阅读时间,同时返回云端阅读进度。
  app.get("/:id", async (c) => {
    const id = c.req.param("id");
    if (!SCRIPT_ID_RE.test(id)) return c.json({ error: "无效的剧本编号" }, 400);
    c.header("cache-control", "private, no-store");
    try {
      const doc = await loadScript(store, id);
      if (!doc) return c.json({ error: "未找到该剧本" }, 404);
      const slug = c.get("identity").slug;
      const isHead = c.req.method === "HEAD";
      // 制作信息只是显示层的折叠提示，单独字段返回，正文和段落编号不变；与入书架、标签并发执行省往返。
      // HEAD 请求只读状态，不产生入架和刷新最近阅读的副作用。
      const [libEntry, clutter, tagDoc] = await Promise.all([
        isHead
          ? readLibraryEntry(store, slug, id)
          : touchLibraryRead(store, slug, id, {
              epoch: scriptSnapshotEpoch(doc),
              contentHash: doc.contentHash,
            }),
        clutterView(store, doc),
        loadTags(store, id),
      ]);
      const tail = JSON.stringify({
        clutter,
        tags: tagSummary(tagDoc) ?? null,
        lastReadAt: libEntry?.lastReadAt ?? null,
        readPos: libEntry?.readPos ?? null,
      });
      return c.body(`${scriptViewJsonPrefix(doc)},${tail.slice(1)}`, 200, {
        "content-type": "application/json; charset=utf-8",
      });
    } catch (err) {
      if (err instanceof ScriptUnavailableError) {
        return c.json({ error: err.message }, 404);
      }
      throw err;
    }
  });

  const checkCoverRate = createRateLimitChecker({ windowMs: 60_000, perUser: 120, exemptAdmins: false });
  app.put("/:id/cover", async (c) => {
    const wait = checkCoverRate(c);
    if (wait) return rateLimitedResponse(c, "script-cover", wait);
    const id = c.req.param("id");
    if (!SCRIPT_ID_RE.test(id)) return c.json({ error: "无效的剧本编号" }, 400);
    const body = await c.req.json().catch(() => null);
    const url = parseCoverUrl(body?.url);
    if (url === undefined) return c.json({ error: "无效的封面地址" }, 422);
    try {
      const result = await saveCover(store, id, url, c.get("identity"));
      return result ? c.json(result) : c.json({ error: "剧本不在书架中" }, 403);
    } catch (error) {
      if (error instanceof ScriptUnavailableError) return c.json({ error: "未找到该剧本" }, 404);
      throw error;
    }
  });

  // 保存当前用户的云端阅读进度(段落索引 + 百分比)并刷新最近阅读时间。
  app.put("/:id/progress", async (c) => {
    const id = c.req.param("id");
    if (!SCRIPT_ID_RE.test(id)) return c.json({ error: "无效的剧本编号" }, 400);
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    const pos = sanitizeReadingPos(body);
    if (!pos) return c.json({ error: "无效的阅读进度" }, 400);
    const rawSession = body?.clientSession;
    const rawSeq = body?.clientSeq;
    const orderMeta =
      typeof rawSession === "string" && /^[\w-]{1,64}$/.test(rawSession) &&
      typeof rawSeq === "number" && Number.isSafeInteger(rawSeq) && rawSeq > 0
        ? { session: rawSession, seq: rawSeq }
        : undefined;
    try {
      const entry = await updateLibraryProgress(store, c.get("identity").slug, id, pos, orderMeta);
      if (!entry) return c.json({ error: "剧本不在书架中" }, 404);
      return c.json({
        ok: true,
        lastReadAt: entry.lastReadAt ?? null,
        readPos: entry.readPos ?? null,
      });
    } catch (err) {
      if (err instanceof ScriptUnavailableError) {
        return c.json({ error: err.message }, 404);
      }
      throw err;
    }
  });

  /** 批量操作的本号列表:去重、限量、不能带冒号(会串到别的命名空间) */
  async function readShelfIds(c: Context<AppEnv>): Promise<string[] | null> {
    const body = await c.req.json().catch(() => null) as { ids?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? [...new Set(body.ids)] : [];
    if (!ids.length || ids.length > SHELF_BATCH_MAX) return null;
    if (!ids.every((id) => typeof id === "string" && SCRIPT_ID_RE.test(id))) return null;
    return ids as string[];
  }

  // 书架批量移出(管理模式):只删自己的书架索引,记一条日志。
  app.post("/remove", async (c) => {
    const ids = await readShelfIds(c);
    if (!ids) return c.json({ error: `请选择 1–${SHELF_BATCH_MAX} 本剧本` }, 400);
    const slug = c.get("identity").slug;
    const removed: string[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      try {
        await removeFromLibrary(store, slug, id);
        removed.push(id);
      } catch {
        failed.push(id);
      }
    }
    if (removed.length) {
      const first = await getJson<Pick<ScriptDoc, "title">>(store, `script:${removed[0]}`).catch(() => null);
      const name = first?.title ? `${first.title}(${removed[0]})` : removed[0];
      await recordAction(store, c, "delete-script", removed.length === 1 ? `${name}·移出书架` : `${name} 等 ${removed.length} 本·批量移出书架`);
    }
    return c.json({ ok: failed.length === 0, removed, failed });
  });

  // 撤销移出(单本或批量):放回书架并保留移出前的阅读进度与排序,已被彻底删除的跳过。
  app.post("/restore", async (c) => {
    const body = await c.req.json().catch(() => null) as { ids?: unknown; entries?: unknown } | null;
    const snapshots = new Map<string, RestoreLibSnapshot>();
    const rawEntries = Array.isArray(body?.entries) ? body.entries : [];
    for (const raw of rawEntries) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as { id?: unknown; addedAt?: unknown; lastReadAt?: unknown; readPos?: unknown };
      if (typeof item.id !== "string" || !SCRIPT_ID_RE.test(item.id)) continue;
      const readPos = sanitizeReadingPos(item.readPos);
      snapshots.set(item.id, {
        ...(typeof item.addedAt === "string" ? { addedAt: item.addedAt } : {}),
        ...(typeof item.lastReadAt === "string" ? { lastReadAt: item.lastReadAt } : {}),
        ...(readPos ? { readPos } : {}),
      });
    }
    const rawIds = Array.isArray(body?.ids) ? body.ids : [...snapshots.keys()];
    const ids = [...new Set(rawIds)];
    if (!ids.length || ids.length > SHELF_BATCH_MAX || !ids.every((id) => typeof id === "string" && SCRIPT_ID_RE.test(id))) {
      return c.json({ error: `请选择 1–${SHELF_BATCH_MAX} 本剧本` }, 400);
    }
    const slug = c.get("identity").slug;
    const restored: string[] = [];
    for (const id of ids as string[]) {
      try {
        await restoreToLibrary(store, slug, id, snapshots.get(id));
        restored.push(id);
      } catch (err) {
        if (!(err instanceof ScriptUnavailableError)) throw err;
      }
    }
    return c.json({ ok: true, restored });
  });

  // 从「我的书架」移除:只删个人索引,不动剧本本体与共享缓存(彻底删除在管理员后台)。
  app.delete("/:id", async (c) => {
    const id = c.req.param("id");
    if (!SCRIPT_ID_RE.test(id)) return c.json({ error: "无效的剧本编号" }, 400);
    const doc = await getJson<Pick<ScriptDoc, "title">>(store, `script:${id}`).catch(() => null);
    await removeFromLibrary(store, c.get("identity").slug, id);
    await recordAction(store, c, "delete-script", doc?.title ? `${doc.title}(${id})·移出书架` : `${id}·移出书架`);
    return c.json({ ok: true });
  });

  return app;
}
