import { Hono } from "hono";
import { modelRateLimiter } from "../http/rate-limit.ts";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { activeLlmKey } from "../config.ts";
import {
  analysisConfigFingerprint,
  analyzeScript,
} from "../core/analyzer.ts";
import {
  analysisCacheIdentity,
  loadAnalysisCacheState,
  persistAnalysisCache,
  runAnalysisSingleFlight,
  type AnalysisFlight,
} from "../core/analysis-cache.ts";
import {
  aiStyleConfigFingerprint,
  aiStyleIdentity,
  judgeAiStyle,
  loadAiStyle,
  persistAiStyle,
  type AiStyleDoc,
} from "../core/ai-style.ts";
import { recordAction } from "../http/audit.ts";
import { consumeQuota, refundQuota } from "../core/quota.ts";
import { loadScript } from "../core/script-service.ts";
import { ScriptUnavailableError } from "../core/script-lifecycle.ts";
import { configForTask } from "../core/settings.ts";
import { aiStyleView, analysisView } from "../http/views.ts";
import type { AppConfig } from "../config.ts";
import type { AnalysisDoc, ScriptDoc } from "../types.ts";
import type { KVStore } from "../storage/types.ts";

class AnalysisQuotaError extends Error {}

/**
 * AI 写作判断有独立任务模型(aiStyle,未分配时跟随剧本分析)。
 * 切换模型后，旧模型(剧本分析模型)生成的结果仍可读，不让已有分数消失、不重复扣配额;
 * 只有显式 force 重新评估才用新模型覆盖。
 */
async function cachedAiStyle(store: KVStore, doc: ScriptDoc, styleConfig: AppConfig, legacyConfig?: AppConfig) {
  const identity = await aiStyleIdentity(doc, aiStyleConfigFingerprint(styleConfig));
  const current = await loadAiStyle(store, identity);
  if (current || !legacyConfig) return { identity, doc: current };
  const legacyFingerprint = aiStyleConfigFingerprint(legacyConfig);
  if (legacyFingerprint === identity.configFingerprint) return { identity, doc: null };
  const legacy = await loadAiStyle(store, await aiStyleIdentity(doc, legacyFingerprint));
  return { identity, doc: legacy };
}

/** 分析视图附带 AI 写作判断(如有);旧分析没有时前端可单独补算。 */
function withAiStyle<T extends object>(view: T, style: AiStyleDoc | null): T & { aiStyle?: ReturnType<typeof aiStyleView> } {
  return style ? { ...view, aiStyle: aiStyleView(style) } : view;
}

/** 剧本分析:一次请求生成简介、人物、演绎建议、评分和 AI 痕迹。 */
export function analysisRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;
  const limiter = modelRateLimiter("analysis");
  const inflight = new Map<string, AnalysisFlight<AnalysisDoc & { aiStyle?: AiStyleDoc }>>();
  const styleInflight = new Map<string, AnalysisFlight<AiStyleDoc>>();

  app.get("/:id", async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const llmConfig = await configForTask(store, config, "analysis");
    const fingerprint = analysisConfigFingerprint(llmConfig);
    const cacheIdentity = await analysisCacheIdentity(doc, fingerprint);
    const cached = await loadAnalysisCacheState(store, cacheIdentity);
    if (!cached.scriptCurrent) return c.json({ error: "未找到该剧本" }, 404);
    if (!cached.doc) return c.json(null);
    const style = await cachedAiStyle(store, doc, await configForTask(store, config, "aiStyle"), llmConfig);
    return c.json(withAiStyle(analysisView(cached.doc), style.doc));
  });

  /** 单独生成/读取 AI 写作判断:旧分析缓存保持有效,需要时再补算这一项。 */
  app.post("/:id/ai-style", limiter, async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const force = body.force === true;
    const analysisConfig = await configForTask(store, config, "analysis");
    const llmConfig = await configForTask(store, config, "aiStyle");
    const style = await cachedAiStyle(store, doc, llmConfig, analysisConfig);
    if (style.doc && !force) return c.json({ aiStyle: aiStyleView(style.doc), fromCache: true });
    if (!activeLlmKey(llmConfig)) {
      return c.json({ error: "AI 写作判断未配置可用模型(管理员可在后台「AI 模型」配置)" }, 400);
    }
    const identity = c.get("identity");
    const generate = async (signal: AbortSignal): Promise<AiStyleDoc> => {
      let quotaDay = "";
      let charged = false;
      if (!identity.isAdmin) {
        const limit = identity.analysisLimit ?? llmConfig.dailyAnalysisLimit;
        const quota = await consumeQuota(store, identity.slug, "analyze", limit);
        if (!quota.ok) throw new AnalysisQuotaError(`今日剧本分析已达上限(${quota.used}/${quota.limit}),请明天再试`);
        charged = quota.charged;
        quotaDay = quota.day;
      }
      try {
        const result = await persistAiStyle(store, style.identity, await judgeAiStyle(doc, llmConfig, style.identity, undefined, signal));
        void recordAction(store, c, "analyze", `${doc.title}(${doc.id}) AI 写作判断`);
        return result;
      } catch (error) {
        if (charged) {
          try {
            await refundQuota(store, identity.slug, "analyze", quotaDay);
          } catch (refundError) {
            console.error("[ai-style] quota refund failed", { scriptId: doc.id }, refundError);
          }
        }
        throw error;
      }
    };
    try {
      const result = await runAnalysisSingleFlight(styleInflight, style.identity.key, generate, c.req.raw.signal);
      return c.json({ aiStyle: aiStyleView(result) });
    } catch (error) {
      if (error instanceof AnalysisQuotaError) return c.json({ error: error.message }, 429);
      if (error instanceof ScriptUnavailableError) return c.json({ error: error.message }, 404);
      const eventId = crypto.randomUUID().slice(0, 8);
      console.error(`[ai-style:${eventId}] generation failed`, { scriptId: doc.id, model: llmConfig.model, force }, error);
      return c.json({ error: `AI 写作判断失败,请稍后重试(事件 ${eventId})` }, 502);
    }
  });

  app.post("/:id", limiter, async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const force = body.force === true;
    const llmConfig = await configForTask(store, config, "analysis");
    const styleConfig = await configForTask(store, config, "aiStyle");
    const fingerprint = analysisConfigFingerprint(llmConfig);
    const cacheIdentity = await analysisCacheIdentity(doc, fingerprint);
    const key = cacheIdentity.key;

    const cached = await loadAnalysisCacheState(store, cacheIdentity, { migrate: !force });
    if (!cached.scriptCurrent) return c.json({ error: "未找到该剧本" }, 404);
    if (!force) {
      if (cached.doc) {
        const style = await cachedAiStyle(store, doc, styleConfig, llmConfig);
        return c.json({ ...withAiStyle(analysisView(cached.doc), style.doc), fromCache: true });
      }
    }
    if (!activeLlmKey(llmConfig)) {
      return c.json({ error: "剧本分析未配置可用模型(管理员可在后台「AI 模型」配置)" }, 400);
    }

    const identity = c.get("identity");
    const generate = async (sharedSignal: AbortSignal): Promise<AnalysisDoc & { aiStyle?: AiStyleDoc }> => {
      let quotaDay = "";
      let charged = false;
      if (!identity.isAdmin) {
        const limit = identity.analysisLimit ?? llmConfig.dailyAnalysisLimit;
        const quota = await consumeQuota(store, identity.slug, "analyze", limit);
        if (!quota.ok) {
          throw new AnalysisQuotaError(`今日剧本分析已达上限(${quota.used}/${quota.limit}),请明天再试`);
        }
        charged = quota.charged;
        quotaDay = quota.day;
      }

      // AI 写作判断与主分析并行;它失败不影响分析结果,也不另扣配额。
      const styleController = new AbortController();
      const abortStyle = () => styleController.abort(sharedSignal.reason);
      sharedSignal.addEventListener("abort", abortStyle, { once: true });
      const stylePromise = (async () => {
        const style = await cachedAiStyle(store, doc, styleConfig, llmConfig);
        if (style.doc && !force) return style.doc;
        if (!activeLlmKey(styleConfig)) return null;
        return persistAiStyle(store, style.identity,
          await judgeAiStyle(doc, styleConfig, style.identity, undefined, styleController.signal));
      })().catch((error: unknown) => {
        if (!styleController.signal.aborted) {
          console.warn("[ai-style] generation failed alongside analysis", {
            scriptId: doc.id, model: styleConfig.model, reason: error instanceof Error ? error.message : String(error),
          });
        }
        return null;
      });
      try {
        const result = await persistAnalysisCache(
          store,
          cacheIdentity,
          await analyzeScript(doc, llmConfig, undefined, sharedSignal),
        );
        // 审计是 best-effort，且同一共享生成只记录一次；不延长请求关键路径。
        void recordAction(store, c, "analyze", `${doc.title}(${doc.id})`);
        const style = await stylePromise;
        return style ? { ...result, aiStyle: style } : result;
      } catch (error) {
        styleController.abort(error);
        if (charged) {
          try {
            await refundQuota(store, identity.slug, "analyze", quotaDay);
          } catch (refundError) {
            console.error("[analysis] quota refund failed", { scriptId: doc.id }, refundError);
          }
        }
        throw error;
      } finally {
        sharedSignal.removeEventListener("abort", abortStyle);
      }
    };

    try {
      const result = await runAnalysisSingleFlight(inflight, key, generate, c.req.raw.signal);
      return c.json(withAiStyle(analysisView(result), (result as AnalysisDoc & { aiStyle?: AiStyleDoc }).aiStyle ?? null));
    } catch (error) {
      if (error instanceof AnalysisQuotaError) return c.json({ error: error.message }, 429);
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
  });

  return app;
}
