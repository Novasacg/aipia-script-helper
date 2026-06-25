import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AppDeps, AppEnv } from "../app.ts";
import { activeLlmKey } from "../config.ts";
import { recordAction } from "../core/audit.ts";
import { annotateScript } from "../core/annotator.ts";
import { PROMPT_VERSION } from "../core/prompt.ts";
import { consumeQuota, refundQuota } from "../core/quota.ts";
import { annKey, loadScript } from "../core/script-service.ts";
import { effectiveConfig } from "../core/settings.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { AnnotationDoc, AnnotationItem, OverviewDoc } from "../types.ts";

export function annotateRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;

  app.get("/:id", async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const ann = await getJson<AnnotationDoc>(store, annKey(doc.id, doc.contentHash));
    if (!ann) return c.json({ error: "尚未生成标注" }, 404);
    return c.json(ann);
  });

  app.post("/:id", async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const force = Boolean(body.force);
    const hint = typeof body.hint === "string" ? body.hint : undefined;
    const cacheKey = annKey(doc.id, doc.contentHash);
    const identity = c.get("identity");

    return streamSSE(c, async (stream) => {
      const send = (event: string, data: unknown) =>
        stream.writeSSE({ event, data: JSON.stringify(data) });

      // 只回前端要用的字段(模型名、token 用量等内部信息不暴露)
      const publicDoc = (d: AnnotationDoc) => ({
        items: d.items,
        skipped: d.skipped,
        complete: d.complete !== false,
      });

      const cached = await getJson<AnnotationDoc>(store, cacheKey);
      const cacheValid = cached && cached.promptVersion === PROMPT_VERSION;
      // 已完成且非强制 → 直接返回缓存
      if (cacheValid && cached.complete !== false && !force) {
        await send("done", { fromCache: true, doc: publicDoc(cached) });
        return;
      }
      // 续标:有"未完成"缓存且非强制 → 只补缺失行
      const existingItems = cacheValid && !force && cached.complete === false ? cached.items : undefined;
      const llmConfig = await effectiveConfig(store, config);
      if (!activeLlmKey(llmConfig)) {
        await send("error", { message: "服务端未配置 LLM API Key(管理员可在 /admin.html 配置)" });
        return;
      }
      // 管理员不限量;用户单独上限优先,否则用全局默认
      const limit = identity.isAdmin ? 0 : (identity.dailyLimit ?? llmConfig.dailyAnnotateLimit);
      const quota = await consumeQuota(store, identity.slug, "annotate", limit);
      if (!quota.ok) {
        await send("error", {
          message: `今日标注配额已用完(${quota.used}/${quota.limit}),请明天再试`,
        });
        return;
      }

      // LLM 单块可能 60s+ 无字节,定期 ping 防中间层断开空闲连接
      const ping = setInterval(() => {
        stream.writeSSE({ event: "ping", data: "" }).catch(() => {});
      }, 15_000);

      // 边标边存:累积已标条目,每若干条落盘一次"未完成"进度(complete:false),
      // 暂停/刷新/断连后可从此进度续标。
      const acc: Record<string, AnnotationItem> = { ...(existingItems ?? {}) };
      const savePartial = () =>
        putJson(store, cacheKey, {
          scriptId: doc.id,
          contentHash: doc.contentHash,
          promptVersion: PROMPT_VERSION,
          model: llmConfig.model,
          generatedAt: new Date().toISOString(),
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          items: acc,
          skipped: [],
          complete: false,
        } satisfies AnnotationDoc);
      let dirty = 0;

      try {
        // 软增强:若该剧本已生成简介+人物小传(an-ovw 缓存),垫进标注上下文;没有则照常标注
        const overview = await getJson<OverviewDoc>(
          store,
          `an-ovw:${doc.id}:${doc.contentHash.slice(0, 8)}`,
        );
        for await (const ev of annotateScript(doc, llmConfig, hint, overview ?? undefined, existingItems)) {
          if (ev.type === "item") {
            acc[ev.id] = ev.item;
            if (++dirty >= 12) {
              await savePartial();
              dirty = 0;
            }
            await send("item", ev);
          } else if (ev.type === "done") {
            await putJson(store, cacheKey, ev.doc);
            await recordAction(store, c, "annotate", `${doc.title}(${doc.id})`);
            await send("done", { fromCache: false, doc: publicDoc(ev.doc) });
          } else {
            await send(ev.type, ev);
          }
        }
      } catch (err) {
        // 中断(暂停/断连)或失败:落盘已标进度(complete:false 可续标)并退还配额
        await savePartial().catch(() => {});
        await refundQuota(store, identity.slug, "annotate");
        await send("error", {
          message: `标注中断(已退还配额):${err instanceof Error ? err.message : String(err)}`,
        }).catch(() => {});
      } finally {
        clearInterval(ping);
      }
    });
  });

  return app;
}
