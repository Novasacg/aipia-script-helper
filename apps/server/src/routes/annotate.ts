import { Hono, type Context } from "hono";
import { modelRateLimiter } from "../http/rate-limit.ts";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { activeLlmKey, type AppConfig } from "../config.ts";
import { AnnotationJob, type AnnotationJobRegistry } from "../core/annotation-jobs.ts";
import {
  type AnnotationCacheIdentity,
  annotationCacheIdentity,
  annotationCacheKey,
  interruptionSettlement,
  isAnnotationCacheValid,
  isAnnotationDocComplete,
  loadAnnotationCache,
  persistAnnotationCache,
} from "../core/annotation-cache.ts";
import { withAnnotationKeyLock } from "../core/annotation-lock.ts";
import { recordAction } from "../http/audit.ts";
import {
  annotateScript,
  AnnotationCheckpointSchedule,
  annotationConfigFingerprint,
} from "../core/annotator.ts";
import { restoreCurve } from "../core/intensity-curve.ts";
import { consumeQuota, refundQuota } from "../core/quota.ts";
import { loadScript } from "../core/script-service.ts";
import { ScriptUnavailableError } from "../core/script-lifecycle.ts";
import { effectiveConfig } from "../core/settings.ts";
import { annotationView } from "../http/views.ts";
import { getJson, type KVStore } from "../storage/types.ts";
import type { AnnotationDoc, AnnotationItem, ScriptDoc } from "../types.ts";
import type { Identity } from "../core/users.ts";

function formatAnnotateErrorDetail(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const trimmed = raw.trim();
  if (!trimmed) return "模型响应异常,请稍后重试";
  if (/<(?:!doctype|html|head|body)\b/i.test(trimmed) || trimmed.length > 160) {
    return "模型服务响应异常,请稍后重试";
  }
  return trimmed;
}

class AnnotationCancelledError extends Error {
  constructor() {
    super("标注已取消");
    this.name = "AbortError";
  }
}

interface AnnotationRunContext {
  doc: ScriptDoc;
  llmConfig: AppConfig;
  configFingerprint: string;
  cacheIdentity: AnnotationCacheIdentity;
  cacheKey: string;
  force: boolean;
  hint?: string;
  identity: Identity;
  audit: () => void;
}

/** 解析当前剧本的标注缓存身份(不含模型:换模型不换键,进行中的任务照常接回);剧本不存在返回 null */
async function resolveAnnotationTarget(store: KVStore, id: string) {
  const doc = await loadScript(store, id);
  if (!doc) return null;
  const cacheIdentity = await annotationCacheIdentity(doc);
  const cacheKey = await annotationCacheKey(doc.id, cacheIdentity);
  return { doc, cacheIdentity, cacheKey };
}

function runningView(job: AnnotationJob, identity: Identity) {
  const { startedAt, force, progress, items } = job.snapshot();
  return { startedAt, force, progress, items, canCancel: job.canCancel(identity) };
}

function streamAnnotationSSE(
  c: Context<AppEnv>,
  cb: (stream: SSEStreamingApi) => Promise<void>,
): Response {
  c.header("X-Accel-Buffering", "no");
  const res = streamSSE(c, cb);
  res.headers.set("Cache-Control", "no-cache, no-transform");
  return res;
}

/**
 * 把后台任务的事件转发到一条 SSE。连接断开只是退订,任务继续;
 * 旁观者先收到 snapshot(已生成的条目与进度),再接后续事件。
 */
async function pipeJobToStream(
  stream: SSEStreamingApi,
  job: AnnotationJob,
  options: { snapshot?: Record<string, unknown>; signal?: AbortSignal },
): Promise<void> {
  const { promise: detached, resolve: detach } = Promise.withResolvers<void>();
  stream.onAbort(detach);
  const onAbort = () => detach();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const isDetached = () => stream.aborted || Boolean(options.signal?.aborted);
  if (isDetached()) detach();
  // LLM 单块可能 60s+ 无字节,定期 ping 防中间层断开空闲连接;排队等锁期间同样需要。
  const ping = setInterval(() => {
    if (!isDetached()) void stream.writeSSE({ event: "ping", data: "" }).catch(() => {});
  }, 15_000);
  const send = (event: string, data: unknown) => stream.writeSSE({ event, data: JSON.stringify(data) });
  try {
    // 先同步订阅再写首帧(snapshot 或初始 ping 刷出响应头),保证快照与后续事件之间不漏不重
    const initialSent = options.snapshot
      ? send("snapshot", options.snapshot)
      : stream.writeSSE({ event: "ping", data: "" });
    const subscription = job.subscribe(async (event, data) => {
      await initialSent;
      if (!isDetached()) await send(event, data);
    });
    await Promise.race([
      job.finished.then(() => Promise.all([initialSent, subscription.drained()])),
      detached,
    ]);
    subscription.unsubscribe();
  } finally {
    clearInterval(ping);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** 后台任务主体:配额、checkpoint、退款与可续标互斥的结算规则与原同步流程一致,只是中止条件换成显式取消 */
async function runAnnotationJob(store: KVStore, job: AnnotationJob, ctx: AnnotationRunContext): Promise<void> {
  const { doc, llmConfig, configFingerprint, cacheIdentity, cacheKey, force, hint, identity } = ctx;
  const isAborted = () => job.cancelled;
  const ensureActive = () => {
    if (isAborted()) throw new AnnotationCancelledError();
  };
  const send = (event: string, data: unknown) => job.emit(event, data);

  try {
    // 同一 cacheKey 串行:后到者等前一个写完,再 double-check 缓存,避免双烧与互相覆盖。
    await withAnnotationKeyLock(cacheKey, async () => {
      ensureActive();
      const { doc: cached, scriptCurrent } = await loadAnnotationCache(store, doc.id, cacheIdentity);
      if (!scriptCurrent) {
        send("error", { message: "剧本已被删除或内容已更新" });
        return;
      }
      const cacheValid = isAnnotationCacheValid(cached, cacheIdentity);
      // 已完成且非强制 → 直接返回缓存(含:等锁期间被别的请求写好的结果)
      if (cacheValid && isAnnotationDocComplete(cached) && !force) {
        send("done", { fromCache: true, doc: annotationView(cached!) });
        return;
      }
      // 续标:有"未完成"缓存且非强制 → 只补缺失行;续标不重复扣配额
      const isResume =
        cacheValid && !force && Boolean(cached) && cached!.complete === false;
      const existingItems = isResume ? cached!.items : undefined;
      if (existingItems) job.seedItems(existingItems);
      // 强度曲线(实验):续标沿用进度里存的那条(没有就照没有的标,前后一致);新标注/重新标注按后台开关
      let curveStored = isResume ? cached!.intensityCurve : undefined;
      const curve = restoreCurve(curveStored);
      const planCurve = !isResume && llmConfig.annotationCurve === true;
      if (!activeLlmKey(llmConfig)) {
        send("error", { message: "服务端未配置 LLM API Key(管理员可在 /admin.html 配置)" });
        return;
      }
      // 管理员不限量;用户单独上限优先,否则用全局默认
      const limit = identity.isAdmin ? 0 : (identity.dailyLimit ?? llmConfig.dailyAnnotateLimit);
      let quotaDay = "";
      let chargedQuota = false;
      if (!isResume) {
        const quota = await consumeQuota(store, identity.slug, "annotate", limit);
        if (!quota.ok) {
          send("error", {
            message: `今日标注配额已用完(${quota.used}/${quota.limit}),请明天再试`,
          });
          return;
        }
        quotaDay = quota.day;
        chargedQuota = quota.charged;
      }

      // generationSettled:本次生成流程已结束(含 complete:false 的 partial commit)。
      // 只有真正取消/异常中断才退配额;force preserve 旧缓存不算白嫖(已烧 LLM)。
      let generationSettled = false;
      let quotaRefunded = false;
      let progressSaved = false;
      const refundQuotaOnce = async () => {
        if (!chargedQuota || generationSettled || quotaRefunded) return;
        await refundQuota(store, identity.slug, "annotate", quotaDay);
        quotaRefunded = true;
      };
      const refundQuotaSafely = async () => {
        try {
          await refundQuotaOnce();
        } catch (refundError) {
          console.error("[annotate] quota refund failed", { scriptId: doc.id }, refundError);
        }
      };

      // 边标边存:累积已标条目,每若干条落盘一次"未完成"进度(complete:false),
      // 暂停或服务重启后可从此进度续标。
      const acc: Record<string, AnnotationItem> = { ...existingItems };
      const savePartial = (outcome: "checkpoint" | "failed") =>
        persistAnnotationCache(store, cacheKey, {
          scriptId: doc.id,
          contentHash: doc.contentHash,
          promptVersion: cacheIdentity.promptVersion,
          model: llmConfig.model,
          configFingerprint,
          generatedAt: new Date().toISOString(),
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          items: acc,
          skipped: [],
          complete: false,
          ...(curveStored ? { intensityCurve: curveStored } : {}),
        } satisfies AnnotationDoc, { force, aborted: isAborted(), outcome });
      const checkpointSchedule = new AnnotationCheckpointSchedule();
      let generatedItems = 0;
      const generatedItemIds: string[] = [];
      let persistedItemIds: readonly string[] = [];

      try {
        ensureActive();
        for await (const ev of annotateScript(
          doc,
          llmConfig,
          { hint, existingItems, signal: job.signal, curve, planCurve },
        )) {
          ensureActive();
          if (ev.type === "curve") {
            curveStored = ev.curve;
          } else if (ev.type === "item") {
            acc[ev.id] = ev.item;
            generatedItems += 1;
            generatedItemIds.push(ev.id);
            if (!force && checkpointSchedule.shouldSave(generatedItems)) {
              const decision = await savePartial("checkpoint");
              if (decision === "save-partial") {
                checkpointSchedule.markSaved(generatedItems);
                persistedItemIds = generatedItemIds.slice();
              }
            }
            ensureActive();
            send("item", ev);
          } else if (ev.type === "done") {
            ensureActive();
            const decision = await persistAnnotationCache(store, cacheKey, ev.doc, {
              force,
              aborted: isAborted(),
              outcome: "completed",
            });
            // 生成已跑完:无论 commit-final 还是 preserve(如 force 未标完保旧缓存),都不退配额。
            generationSettled = true;
            if (decision === "commit-final") {
              // 审计是 best-effort，IP 查询/存储不应延长 done 或占用标注 key 锁。
              ctx.audit();
              send("done", { fromCache: false, doc: annotationView(ev.doc) });
            } else if (decision === "preserve" && force) {
              // force 结果不完整,旧完整缓存保留;告知前端未替换
              const existing = await getJson<AnnotationDoc>(store, cacheKey);
              send("done", {
                fromCache: true,
                preserved: true,
                doc: annotationView(existing ?? ev.doc),
              });
            } else {
              throw new AnnotationCancelledError();
            }
          } else {
            ensureActive();
            send(ev.type, ev);
          }
        }
      } catch (err) {
        const cancelled = isAborted() || err instanceof AnnotationCancelledError;
        if (!generationSettled) {
          if (err instanceof ScriptUnavailableError) {
            // 硬删除/换版后无法保留任何续标进度，不应白扣用户配额。
            await refundQuotaSafely();
          } else {
            const newItemCount =
              Object.keys(acc).length - (existingItems ? Object.keys(existingItems).length : 0);
            const settlement = interruptionSettlement({ charged: chargedQuota, newItemCount });
            // force 是原子替换:失败/取消保留旧 canonical;普通生成仍保存可续标进度。
            if (settlement === "save-partial") {
              try {
                // 即使最新数量已 checkpoint，也必须重走生命周期验证：
                // 管理员可能在 checkpoint 后硬删 script/cache，不得把已消失的进度当成已保存。
                progressSaved = await savePartial("failed") === "save-partial";
              } catch {
                // 收尾 put 可能只是一次性故障：若旧 checkpoint 仍在，
                // 严格复核其生命周期、生成身份和本次已落盘条目，避免 partial+退款。
                if (persistedItemIds.length > 0) {
                  try {
                    const checkpoint = await loadAnnotationCache(store, doc.id, cacheIdentity);
                    const checkpointDoc = checkpoint.doc;
                    progressSaved = checkpoint.scriptCurrent &&
                      isAnnotationCacheValid(checkpointDoc, cacheIdentity) &&
                      checkpointDoc.complete === false &&
                      persistedItemIds.every((id) => Object.hasOwn(checkpointDoc.items, id));
                  } catch {
                    // 读取失败时无法证明可续标进度仍存在，保守退款。
                  }
                }
              }
              if (!progressSaved) await refundQuotaSafely();
            } else if (settlement === "refund") await refundQuotaSafely();
          }
        }
        if (cancelled) {
          send("cancelled", {
            message: force
              ? "已取消重新标注,旧标注保留"
              : progressSaved || isResume
                ? "已暂停,可随时继续标注"
                : `已取消标注${quotaRefunded ? "(已退还配额)" : ""}`,
            saved: progressSaved,
            refunded: quotaRefunded,
          });
        } else {
          console.error("[annotate] generation failed", {
            scriptId: doc.id, model: llmConfig.model, force, generatedItems, progressSaved,
          }, err);
          const suffix = quotaRefunded
            ? "(已退还配额)"
            : progressSaved
              ? "(已保留已标进度,可点「继续标注」免费续标)"
              : "";
          send("error", {
            message: `标注中断${suffix}:${formatAnnotateErrorDetail(err)}`,
          });
        }
      }
    }, job.signal);
  } catch (err) {
    // 等锁期间取消:不写缓存、不扣配额(配额在锁内才扣)
    if (isAborted() || err instanceof AnnotationCancelledError) {
      send("cancelled", { message: "已取消标注", saved: false, refunded: false });
    } else {
      console.error("[annotate] job failed", { scriptId: doc.id, model: llmConfig.model, force }, err);
      send("error", { message: `标注中断:${formatAnnotateErrorDetail(err)}` });
    }
  }
}

/** jobs:进行中的标注任务,和示范朗读共用(朗读读任务里刚生成的条目,见 routes/tts.ts) */
export function annotateRoutes(deps: AppDeps, jobs: AnnotationJobRegistry): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store } = deps;
  const limiter = modelRateLimiter("annotate");

  app.get("/:id", async (c) => {
    c.header("Cache-Control", "no-store");
    const target = await resolveAnnotationTarget(store, c.req.param("id"));
    if (!target) return c.json({ error: "未找到该剧本" }, 404);
    const { doc: ann, scriptCurrent } = await loadAnnotationCache(store, target.doc.id, target.cacheIdentity);
    if (!scriptCurrent) return c.json({ error: "未找到该剧本" }, 404);
    const job = jobs.get(target.cacheKey);
    const running = job ? runningView(job, c.get("identity")) : undefined;
    if (!ann && !running) return c.json({ error: "尚未生成标注" }, 404);
    // 后台任务进行中:附带进度与内存中已生成的新条目,前端据此直接展示新内容并接回流
    const view = ann ? annotationView(ann) : { items: {}, skipped: [], complete: false };
    return c.json(running ? { ...view, running } : view);
  });

  /** 只旁观、不发起:刷新后接回进行中的任务;没有任务时返回当前缓存状态 */
  app.get("/:id/stream", async (c) => {
    const target = await resolveAnnotationTarget(store, c.req.param("id"));
    if (!target) return c.json({ error: "未找到该剧本" }, 404);
    const identity = c.get("identity");
    return streamAnnotationSSE(c, async (stream) => {
      const job = jobs.get(target.cacheKey);
      if (!job) {
        const { doc: ann } = await loadAnnotationCache(store, target.doc.id, target.cacheIdentity);
        await stream.writeSSE({ event: "idle", data: JSON.stringify({ doc: ann ? annotationView(ann) : null }) });
        return;
      }
      await pipeJobToStream(stream, job, {
        snapshot: { ...job.snapshot(), canCancel: job.canCancel(identity) },
        signal: c.req.raw.signal,
      });
    });
  });

  /** 显式暂停:只有发起人或管理员可以停,旁观者关页面不影响任务 */
  app.post("/:id/cancel", async (c) => {
    const target = await resolveAnnotationTarget(store, c.req.param("id"));
    if (!target) return c.json({ error: "未找到该剧本" }, 404);
    const job = jobs.get(target.cacheKey);
    if (!job) return c.json({ error: "没有进行中的标注" }, 404);
    if (!job.canCancel(c.get("identity"))) {
      return c.json({ error: "这次标注由其他人发起,只有发起人可以暂停" }, 409);
    }
    job.cancel();
    return c.json({ ok: true });
  });

  app.post("/:id", limiter, async (c) => {
    const target = await resolveAnnotationTarget(store, c.req.param("id"));
    if (!target) return c.json({ error: "未找到该剧本" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const force = Boolean(body.force);
    const hint = typeof body.hint === "string" ? body.hint : undefined;
    const identity = c.get("identity");
    // 先取好配置:查同键任务与登记新任务之间不能有 await,否则会并发起两个同键任务
    const llmConfig = await effectiveConfig(store, deps.config);

    return streamAnnotationSSE(c, async (stream) => {
      // 已有同键任务(另一个标签页或别的用户发起)→ 直接旁观,不重复扣配额
      const running = jobs.get(target.cacheKey);
      if (running) {
        await pipeJobToStream(stream, running, {
          snapshot: { ...running.snapshot(), canCancel: running.canCancel(identity) },
          signal: c.req.raw.signal,
        });
        return;
      }
      const job = new AnnotationJob({
        key: target.cacheKey,
        scriptId: target.doc.id,
        ownerSlug: identity.slug,
        force,
      });
      jobs.start(job, (started) => runAnnotationJob(store, started, {
        ...target,
        llmConfig,
        configFingerprint: annotationConfigFingerprint(llmConfig),
        force,
        hint,
        identity,
        audit: () => void recordAction(store, c, "annotate", `${target.doc.title}(${target.doc.id})`),
      }));
      await pipeJobToStream(stream, job, { signal: c.req.raw.signal });
    });
  });

  return app;
}
