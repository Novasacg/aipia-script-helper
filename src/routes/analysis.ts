import { Hono } from "hono";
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
import { recordAction } from "../http/audit.ts";
import { consumeQuota, refundQuota } from "../core/quota.ts";
import { loadScript } from "../core/script-service.ts";
import { ScriptUnavailableError } from "../core/script-lifecycle.ts";
import { configForTask } from "../core/settings.ts";
import { analysisView } from "../http/views.ts";
import type { AnalysisDoc } from "../types.ts";

class AnalysisQuotaError extends Error {}

/** 剧本分析:一次请求生成简介、人物、演绎建议、评分和 AI 痕迹。 */
export function analysisRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;
  const inflight = new Map<string, AnalysisFlight<AnalysisDoc>>();

  app.get("/:id", async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const llmConfig = await configForTask(store, config, "analysis");
    const fingerprint = analysisConfigFingerprint(llmConfig);
    const cacheIdentity = await analysisCacheIdentity(doc, fingerprint);
    const cached = await loadAnalysisCacheState(store, cacheIdentity);
    if (!cached.scriptCurrent) return c.json({ error: "未找到该剧本" }, 404);
    return c.json(cached.doc ? analysisView(cached.doc) : null);
  });

  app.post("/:id", async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const force = body.force === true;
    const llmConfig = await configForTask(store, config, "analysis");
    const fingerprint = analysisConfigFingerprint(llmConfig);
    const cacheIdentity = await analysisCacheIdentity(doc, fingerprint);
    const key = cacheIdentity.key;

    const cached = await loadAnalysisCacheState(store, cacheIdentity, { migrate: !force });
    if (!cached.scriptCurrent) return c.json({ error: "未找到该剧本" }, 404);
    if (!force) {
      if (cached.doc) {
        return c.json({ ...analysisView(cached.doc), fromCache: true });
      }
    }
    if (!activeLlmKey(llmConfig)) {
      return c.json({ error: "剧本分析未配置可用模型(管理员可在后台「AI 模型」配置)" }, 400);
    }

    const identity = c.get("identity");
    const generate = async (sharedSignal: AbortSignal): Promise<AnalysisDoc> => {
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

    try {
      const result = await runAnalysisSingleFlight(inflight, key, generate, c.req.raw.signal);
      return c.json(analysisView(result));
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
