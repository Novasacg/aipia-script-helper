import { Hono } from "hono";
import type { AppDeps, AppEnv } from "../app.ts";
import { activeLlmKey } from "../config.ts";
import {
  analysisConfigFingerprint,
  analyzeAiProb,
  analyzeOverview,
  analyzeScore,
} from "../core/analyzer.ts";
import { recordAction } from "../core/audit.ts";
import {
  AIPROB_PROMPT_VERSION,
  OVERVIEW_PROMPT_VERSION,
  SCORE_PROMPT_VERSION,
} from "../core/prompt.ts";
import { consumeQuota, refundQuota } from "../core/quota.ts";
import { loadScript } from "../core/script-service.ts";
import { configForTask, type LlmTask } from "../core/settings.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { AiProbDoc, OverviewDoc, ScoreDoc } from "../types.ts";

type Part = "score" | "aiprob" | "overview";
type Block = ScoreDoc | AiProbDoc | OverviewDoc;

/** 三块分析的元信息:对应任务、缓存命名空间、提示词版本 */
const PART_DEF: Record<Part, { task: LlmTask; ns: string; version: number; acceptsHint: boolean }> = {
  // 评分/AI率是客观判断,后端硬性忽略 hint(避免主观引导污染全局共享缓存);仅简介接受 hint
  score: { task: "score", ns: "an-score", version: SCORE_PROMPT_VERSION, acceptsHint: false },
  aiprob: { task: "aiProb", ns: "an-aiprob", version: AIPROB_PROMPT_VERSION, acceptsHint: false },
  overview: { task: "overview", ns: "an-ovw", version: OVERVIEW_PROMPT_VERSION, acceptsHint: true },
};

const cacheKey = (ns: string, id: string, hash: string) => `${ns}:${id}:${hash.slice(0, 8)}`;

/** 缓存有效:提示词版本一致 + 该块模型的配置指纹一致 */
const valid = (c: Block | null, version: number, fp: string): c is Block =>
  !!c && c.promptVersion === version && c.configFingerprint === fp;

/** 剥掉内部字段(模型名/指纹/用量/版本/哈希),只留对用户可见的结果 */
function publicView(doc: Block) {
  const { model, configFingerprint, usage, promptVersion, contentHash, scriptId, ...rest } = doc;
  return rest;
}

/** 剧本分析:评分 / AI率 / 简介 三块各自独立生成与缓存,不计入每日标注配额 */
export function analysisRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;

  // 三块缓存命中情况一次返回(各为结果对象或 null)
  app.get("/:id", async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const out: Record<Part, unknown> = { score: null, aiprob: null, overview: null };
    for (const part of Object.keys(PART_DEF) as Part[]) {
      const def = PART_DEF[part];
      const fp = analysisConfigFingerprint(await configForTask(store, config, def.task));
      const cached = await getJson<Block>(store, cacheKey(def.ns, doc.id, doc.contentHash));
      if (valid(cached, def.version, fp)) out[part] = publicView(cached);
    }
    return c.json(out);
  });

  // 生成(或强制重算)单块
  app.post("/:id/:part", async (c) => {
    const part = c.req.param("part") as Part;
    const def = PART_DEF[part];
    if (!def) return c.json({ error: "未知分析类型" }, 400);
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);

    const body = await c.req.json().catch(() => ({}));
    // 仅接受 hint 的块(简介)才透传;评分/AI率即便客户端硬塞 hint 也忽略
    const hint = def.acceptsHint && typeof body.hint === "string" ? body.hint : undefined;
    const key = cacheKey(def.ns, doc.id, doc.contentHash);
    const llmConfig = await configForTask(store, config, def.task);
    const fp = analysisConfigFingerprint(llmConfig);

    if (!body.force) {
      const cached = await getJson<Block>(store, key);
      if (valid(cached, def.version, fp)) return c.json({ ...publicView(cached), fromCache: true });
    }
    if (!activeLlmKey(llmConfig)) {
      return c.json({ error: "该任务未配置可用模型(管理员可在后台「AI 模型」配置)" }, 400);
    }

    const identity = c.get("identity");
    const limited = identity && !identity.isAdmin;
    if (limited) {
      const quota = await consumeQuota(store, identity.slug, "analyze", llmConfig.dailyAnalysisLimit);
      if (!quota.ok) {
        return c.json({ error: `今日剧本分析已达上限(${quota.used}/${quota.limit}),请明天再试` }, 429);
      }
    }

    // 「重新生成」AI 痕迹时优先沿用上次实际展示档作滞回锚;
    // 只传旧分会导致首次吸附后,下次同分却突然跳档。旧缓存没有 aiBand 才回落分数。
    let previousBand: string | number | undefined;
    if (part === "aiprob" && body.force) {
      const old = await getJson<AiProbDoc>(store, key);
      if (old?.aiBand) previousBand = old.aiBand;
      else if (old && typeof old.aiProbability === "number") previousBand = old.aiProbability;
    }

    try {
      let block: Block;
      if (part === "score") block = await analyzeScore(doc, llmConfig, hint);
      else if (part === "aiprob") block = await analyzeAiProb(doc, llmConfig, hint, previousBand);
      else block = await analyzeOverview(doc, llmConfig, hint);
      await putJson(store, key, block);
      await recordAction(store, c, "analyze", `${doc.title}(${doc.id})·${part}`);
      return c.json(publicView(block));
    } catch (err) {
      if (limited) await refundQuota(store, identity.slug, "analyze");
      return c.json({ error: `分析失败:${err instanceof Error ? err.message : String(err)}` }, 502);
    }
  });

  return app;
}
