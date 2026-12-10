import { Hono } from "hono";
import { modelRateLimiter } from "../http/rate-limit.ts";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { activeLlmKey } from "../config.ts";
import { analyzeScript } from "../core/analyzer.ts";
import {
  analysisCacheIdentity,
  loadAnalysisCacheState,
  persistAnalysisCache,
  runAnalysisSingleFlight,
  type AnalysisFlight,
} from "../core/analysis-cache.ts";
import { recordAction } from "../http/audit.ts";
import { consumeQuota, getUsedToday, refundQuota } from "../core/quota.ts";
import { loadScript } from "../core/script-service.ts";
import { ScriptUnavailableError } from "../core/script-lifecycle.ts";
import {
  loadReviewCacheState,
  persistReviewCache,
  reviewCacheIdentity,
  reviewScript,
} from "../core/script-review.ts";
import { configForTask } from "../core/settings.ts";
import { analysisView, scriptReviewView } from "../http/views.ts";
import type { AnalysisDoc, ScriptReviewDoc } from "../types.ts";

class AnalysisQuotaError extends Error {
  readonly slug: string;
  constructor(slug: string, message: string) {
    super(message);
    this.slug = slug;
  }
}

/** 剧本分析:一次请求生成简介、人物小传和演绎建议。 */
export function analysisRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;
  const limiter = modelRateLimiter("analysis");
  const reviewLimiter = modelRateLimiter("review");
  const inflight = new Map<string, AnalysisFlight<AnalysisDoc>>();
  const reviewInflight = new Map<string, AnalysisFlight<ScriptReviewDoc>>();

  app.get("/:id", async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const cached = await loadAnalysisCacheState(store, await analysisCacheIdentity(doc));
    if (!cached.scriptCurrent) return c.json({ error: "未找到该剧本" }, 404);
    return c.json(cached.doc ? analysisView(cached.doc) : null);
  });

  app.post("/:id", limiter, async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const force = body.force === true;
    const llmConfig = await configForTask(store, config, "analysis");
    const cacheIdentity = await analysisCacheIdentity(doc);
    const key = cacheIdentity.key;

    const cached = await loadAnalysisCacheState(store, cacheIdentity, { migrate: !force });
    if (!cached.scriptCurrent) return c.json({ error: "未找到该剧本" }, 404);
    if (!force && cached.doc) return c.json({ ...analysisView(cached.doc), fromCache: true });
    if (!activeLlmKey(llmConfig)) {
      return c.json({ error: "剧本分析未配置可用模型(管理员可在后台「AI 模型」配置)" }, 400);
    }

    const identity = c.get("identity");
    const userLimit = identity.isAdmin ? 0 : (identity.analysisLimit ?? llmConfig.dailyAnalysisLimit);
    // 发起新任务前先做一次只读额度预检,防止已耗尽额度的用户把并发进来的其他用户拖进共享 429 失败
    if (!identity.isAdmin && userLimit > 0 && !inflight.has(key)) {
      const used = await getUsedToday(store, identity.slug, "analyze");
      if (used >= userLimit) {
        return c.json({ error: `今日剧本分析已达上限(${used}/${userLimit}),请明天再试` }, 429);
      }
    }

    const generate = async (sharedSignal: AbortSignal): Promise<AnalysisDoc> => {
      let quotaDay = "";
      let charged = false;
      if (!identity.isAdmin) {
        const quota = await consumeQuota(store, identity.slug, "analyze", userLimit);
        if (!quota.ok) {
          throw new AnalysisQuotaError(
            identity.slug,
            `今日剧本分析已达上限(${quota.used}/${quota.limit}),请明天再试`,
          );
        }
        charged = quota.charged;
        quotaDay = quota.day;
      }

      try {
        const result = await persistAnalysisCache(
          store,
          cacheIdentity,
          await analyzeScript(doc, llmConfig, undefined, sharedSignal),
        );
        // 审计是 best-effort，且同一共享生成只记录一次；不延长请求关键路径。
        void recordAction(store, c, "analyze", `${doc.title}(${doc.id})`);
        return result;
      } catch (error) {
        if (charged) {
          try {
            await refundQuota(store, identity.slug, "analyze", quotaDay);
          } catch (refundError) {
            console.error("[analysis] quota refund failed", { scriptId: doc.id }, refundError);
          }
        }
        throw error;
      }
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await runAnalysisSingleFlight(inflight, key, generate, c.req.raw.signal);
        return c.json(analysisView(result));
      } catch (error) {
        if (error instanceof AnalysisQuotaError) {
          // 并发窗口下若蹭到了其他用户因配额耗尽而失败的共享 flight,由自己重新发起一次
          if (error.slug !== identity.slug && attempt === 0) continue;
          return c.json({ error: error.message }, 429);
        }
        if (error instanceof ScriptUnavailableError) return c.json({ error: error.message }, 404);
        const eventId = crypto.randomUUID().slice(0, 8);
        console.error(`[analysis:${eventId}] generation failed`, {
          scriptId: doc.id,
          model: llmConfig.model,
          force,
          identity: identity.slug,
        }, error);
        return c.json({ error: `分析失败,请稍后重试(事件 ${eventId})` }, 502);
      }
    }
    return c.json({ error: "分析失败,请稍后重试" }, 502);
  });

  // AI 率与剧本评分:独立按需查询,走独立模型任务 `review` 与独立缓存 `an-review:`。
  app.get("/:id/review", async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const cached = await loadReviewCacheState(store, await reviewCacheIdentity(doc));
    if (!cached.scriptCurrent) return c.json({ error: "未找到该剧本" }, 404);
    return c.json(cached.doc ? scriptReviewView(cached.doc) : null);
  });

  app.post("/:id/review", reviewLimiter, async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const force = body.force === true;
    const llmConfig = await configForTask(store, config, "review");
    const cacheIdentity = await reviewCacheIdentity(doc);
    const key = cacheIdentity.key;

    const cached = await loadReviewCacheState(store, cacheIdentity, { migrate: !force });
    if (!cached.scriptCurrent) return c.json({ error: "未找到该剧本" }, 404);
    if (!force && cached.doc) return c.json({ ...scriptReviewView(cached.doc), fromCache: true });
    if (!activeLlmKey(llmConfig)) {
      return c.json({ error: "AI 率与剧本评分未配置可用模型(管理员可在后台「AI 模型」配置)" }, 400);
    }

    const identity = c.get("identity");
    const userLimit = identity.isAdmin ? 0 : (identity.analysisLimit ?? llmConfig.dailyAnalysisLimit);
    if (!identity.isAdmin && userLimit > 0 && !reviewInflight.has(key)) {
      const used = await getUsedToday(store, identity.slug, "analyze");
      if (used >= userLimit) {
        return c.json({ error: `今日剧本分析与评估已达上限(${used}/${userLimit}),请明天再试` }, 429);
      }
    }

    const generate = async (sharedSignal: AbortSignal): Promise<ScriptReviewDoc> => {
      let quotaDay = "";
      let charged = false;
      if (!identity.isAdmin) {
        const quota = await consumeQuota(store, identity.slug, "analyze", userLimit);
        if (!quota.ok) {
          throw new AnalysisQuotaError(
            identity.slug,
            `今日剧本分析与评估已达上限(${quota.used}/${quota.limit}),请明天再试`,
          );
        }
        charged = quota.charged;
        quotaDay = quota.day;
      }

      try {
        const result = await persistReviewCache(
          store,
          cacheIdentity,
          await reviewScript(doc, llmConfig, undefined, sharedSignal),
        );
        void recordAction(store, c, "review", `${doc.title}(${doc.id})·AI率${result.aiRate}%/评分${result.score.overall}`);
        return result;
      } catch (error) {
        if (charged) {
          try {
            await refundQuota(store, identity.slug, "analyze", quotaDay);
          } catch (refundError) {
            console.error("[review] quota refund failed", { scriptId: doc.id }, refundError);
          }
        }
        throw error;
      }
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result = await runAnalysisSingleFlight(reviewInflight, key, generate, c.req.raw.signal);
        return c.json(scriptReviewView(result));
      } catch (error) {
        if (error instanceof AnalysisQuotaError) {
          if (error.slug !== identity.slug && attempt === 0) continue;
          return c.json({ error: error.message }, 429);
        }
        if (error instanceof ScriptUnavailableError) return c.json({ error: error.message }, 404);
        const eventId = crypto.randomUUID().slice(0, 8);
        console.error(`[review:${eventId}] generation failed`, {
          scriptId: doc.id,
          model: llmConfig.model,
          force,
          identity: identity.slug,
        }, error);
        return c.json({ error: `评估失败,请稍后重试(事件 ${eventId})` }, 502);
      }
    }
    return c.json({ error: "评估失败,请稍后重试" }, 502);
  });

  return app;
}
