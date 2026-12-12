import { Hono } from "hono";
import type { Context } from "hono";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { adminJson } from "../http/admin-input.ts";
import { recordAction } from "../http/audit.ts";
import { consumeQuota } from "../core/quota.ts";
import { etagMatches, weakEtag } from "../http/etag.ts";
import { SCRIPT_ID_RE } from "../core/fetcher.ts";
import { loadScriptMeta } from "../core/script-meta.ts";
import { loadScript } from "../core/script-service.ts";
import { SHARED_SLUG } from "../core/bookmarklet-token.ts";
import {
  DAILY_SUGGESTION_LIMIT,
  listSuggestions,
  mapSuggestionItems,
  SuggestionChangedError,
  reviewSuggestion,
  submitSuggestion,
  TagsChangedError,
  type SuggestionStatus,
} from "../core/tag-suggestions.ts";
import { loadTags, parseManualTags, saveManualTags, tagSummary, TagValidationError, tagVocabulary } from "../core/tags.ts";

function validationError(c: Context, error: unknown) {
  if (error instanceof TagValidationError) return c.json({ error: error.message, code: error.code }, 400);
  throw error;
}

const TAG_VOCABULARY_BODY = JSON.stringify(tagVocabulary());
let tagVocabularyEtagPromise: Promise<string> | null = null;
const tagVocabularyEtag = () => (tagVocabularyEtagPromise ??= weakEtag(TAG_VOCABULARY_BODY));

/** GET /api/tags/vocabulary:标签词表(前端不写死)。 */
export function tagRoutes(_deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get("/vocabulary", async (c) => {
    const etag = await tagVocabularyEtag();
    c.header("cache-control", "private, max-age=300");
    c.header("etag", etag);
    c.header("vary", "Accept-Encoding");
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304);
    }
    return c.body(TAG_VOCABULARY_BODY, 200, { "content-type": "application/json; charset=utf-8" });
  });
  return app;
}

/** POST /api/scripts/:id/tag-suggestions:普通用户提交标签修正建议。 */
export function scriptTagRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store } = deps;
  app.post("/:id/tag-suggestions", async (c) => {
    const identity = c.get("identity");
    if (identity.slug === SHARED_SLUG) {
      return c.json({ error: "共享口令登录不能提交标签建议，请使用个人账号", code: "shared_identity_unsupported" }, 409);
    }
    const id = c.req.param("id");
    if (!SCRIPT_ID_RE.test(id)) return c.json({ error: "无效的剧本编号" }, 400);
    const doc = await loadScript(store, id);
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const body = await adminJson(c);
    if (body.note != null && typeof body.note !== "string") return c.json({ error: "备注必须是文字" }, 400);
    let value;
    try {
      value = parseManualTags(body);
    } catch (error) {
      return validationError(c, error);
    }
    if (!identity.isAdmin) {
      const quota = await consumeQuota(store, identity.slug, "tagsug", DAILY_SUGGESTION_LIMIT);
      if (!quota.ok) {
        return c.json({ error: `今天提交的标签建议已达上限(${DAILY_SUGGESTION_LIMIT} 条),请明天再试`, code: "suggestion_rate_limited" }, 429);
      }
    }
    const { suggestion, replaced } = await submitSuggestion(store, id, identity, value, body.note ?? "");
    return c.json({
      ok: true,
      replaced,
      suggestion: { era: suggestion.era, subEra: suggestion.subEra, genres: suggestion.genres, status: suggestion.status, updatedAt: suggestion.updatedAt },
    }, replaced ? 200 : 201);
  });
  return app;
}

/** 管理员：审核建议、直接编辑标签。挂在 /api/admin 下(中间件已要求管理员)。 */
export function adminTagRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store } = deps;

  app.get("/tag-suggestions", async (c) => {
    const raw = c.req.query("status") ?? "pending";
    const status = (["pending", "accepted", "rejected", "all"].includes(raw) ? raw : "pending") as SuggestionStatus | "all";
    const suggestions = await listSuggestions(store, status);
    const ids = [...new Set(suggestions.map(s => s.scriptId))];
    const byScript = new Map(await mapSuggestionItems(ids, async id => {
      const doc = await loadScriptMeta(store, id) ?? await loadScript(store, id);
      return [id, { title: doc?.title ?? null, deleted: !doc, current: tagSummary(await loadTags(store, id)) }] as const;
    }));
    const items = [];
    for (const s of suggestions) {
      items.push({
        scriptId: s.scriptId,
        sugId: s.sugId,
        ...byScript.get(s.scriptId),
        userName: s.userName,
        note: s.note,
        status: s.status,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        suggested: { era: s.era, subEra: s.subEra, genres: s.genres },
        reviewedBy: s.reviewedBy ?? null,
      });
    }
    return c.json({ items });
  });

  for (const decision of ["accept", "reject"] as const) {
    app.post(`/tag-suggestions/:scriptId/:sugId/${decision}`, async (c) => {
      const scriptId = c.req.param("scriptId");
      if (!SCRIPT_ID_RE.test(scriptId)) return c.json({ error: "无效的剧本编号" }, 400);
      const body = await adminJson(c, true);
      const expected = Object.hasOwn(body, "expectedUpdatedAt") ? body.expectedUpdatedAt : c.req.query("expectedUpdatedAt");
      if (expected !== undefined && typeof expected !== "string") return c.json({ error: "建议版本无效" }, 400);
      const doc = await loadScript(store, scriptId);
      // 剧本已删时无法采纳，但允许驳回/忽略以清理遗留待审建议
      if (!doc && decision === "accept") return c.json({ error: "剧本已删除", code: "script_deleted" }, 404);
      const force = c.req.query("force") === "1";
      try {
        const result = await reviewSuggestion(store, scriptId, c.req.param("sugId"), decision, c.get("identity").name, force, expected);
        if (!result) return c.json({ error: "建议不存在" }, 404);
        if (decision === "accept" && doc) void recordAction(store, c, "edit-tags", `${doc.title}(${scriptId})·采纳标签建议`);
        return c.json({ ok: true, status: result.suggestion.status, tags: result.tags });
      } catch (error) {
        if (error instanceof SuggestionChangedError) return c.json({ error: error.message, code: "suggestion_changed" }, 409);
        if (error instanceof TagsChangedError) {
          return c.json({ error: "提交建议后标签已被人工修改，确认覆盖请加 force=1", code: "tags_changed", current: tagSummary(error.current) }, 409);
        }
        throw error;
      }
    });
  }

  app.put("/scripts/:id/tags", async (c) => {
    const id = c.req.param("id");
    if (!SCRIPT_ID_RE.test(id)) return c.json({ error: "无效的剧本编号" }, 400);
    const doc = await loadScript(store, id);
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    let value;
    try {
      value = parseManualTags(await adminJson(c));
    } catch (error) {
      return validationError(c, error);
    }
    const saved = await saveManualTags(store, id, value, c.get("identity").name);
    void recordAction(store, c, "edit-tags", `${doc.title}(${id})·编辑标签`);
    return c.json({ ok: true, tags: tagSummary(saved), source: saved.source, updatedAt: saved.updatedAt });
  });

  return app;
}
