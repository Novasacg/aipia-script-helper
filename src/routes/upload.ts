import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AppDeps, AppEnv } from "../app.ts";
import { activeLlmKey } from "../config.ts";
import { recordAction } from "../core/audit.ts";
import { EmptyTextError, extractText, UnsupportedFileError } from "../core/file-extract.ts";
import { sha256Hex } from "../core/hash.ts";
import { addToLibrary } from "../core/library.ts";
import { moderateScript } from "../core/moderation.ts";
import { consumeQuota, refundQuota } from "../core/quota.ts";
import { ingestPage } from "../core/script-service.ts";
import { structureToArticleHtml } from "../core/script-structure.ts";
import { configForTask, getSettings, isUploadModerationOn } from "../core/settings.ts";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** 上传 Word/txt/PDF → 提取文字 → AI 结构化 → 入库;全程 SSE 推进度,前端能看到 AI 在整理 */
export function uploadRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;

  app.post("/", async (c) => {
    let form: Awaited<ReturnType<typeof c.req.parseBody>>;
    try {
      form = await c.req.parseBody();
    } catch {
      return c.json({ error: "请上传文件" }, 400);
    }
    const file = form["file"];
    if (!(file instanceof File)) return c.json({ error: "请选择要导入的文件" }, 400);

    const filename = file.name || "导入剧本";
    const bytes = new Uint8Array(await file.arrayBuffer());

    const identity = c.get("identity");
    const limited = Boolean(identity && !identity.isAdmin);

    return streamSSE(c, async (stream) => {
      const send = (event: string, data: unknown) =>
        stream.writeSSE({ event, data: JSON.stringify(data) });
      // 长时间无字节会被中间层掐断,定期 ping 保活
      const ping = setInterval(() => {
        stream.writeSSE({ event: "ping", data: "" }).catch(() => {});
      }, 15_000);

      let quotaConsumed = false;
      const refundIfNeeded = async () => {
        if (quotaConsumed && identity) await refundQuota(store, identity.slug, "upload");
        quotaConsumed = false;
      };

      try {
        await send("stage", { message: "正在读取文件…" });
        let text: string;
        try {
          text = await extractText(filename, bytes);
        } catch (err) {
          const msg =
            err instanceof UnsupportedFileError || err instanceof EmptyTextError
              ? err.message
              : `读取文件失败:${err instanceof Error ? err.message : String(err)}`;
          await send("error", { message: msg });
          return;
        }

        const structureConfig = await configForTask(store, config, "structure");
        if (!activeLlmKey(structureConfig)) {
          await send("error", { message: "上传结构化任务未配置可用模型(管理员可在后台「AI 模型」配置)" });
          return;
        }

        // 每日文件导入配额(管理员不限);失败/被拦截会退还
        if (limited && identity) {
          const quota = await consumeQuota(store, identity.slug, "upload", structureConfig.dailyUploadLimit);
          if (!quota.ok) {
            await send("error", { message: `今日文件导入已达上限(${quota.used}/${quota.limit}),请明天再试` });
            return;
          }
          quotaConsumed = true;
        }

        // 违禁内容审核(管理后台可关);未通过则直接拒绝,不入库
        if (isUploadModerationOn(await getSettings(store))) {
          await send("stage", { message: `已提取 ${text.length} 字,正在审核内容…` });
          // 审核用 moderate 任务模型;若未单独配置可用模型则回退到结构化模型
          const moderateCfg = await configForTask(store, config, "moderate");
          const moderateConfig = activeLlmKey(moderateCfg) ? moderateCfg : structureConfig;
          let verdict;
          try {
            verdict = await moderateScript(text, moderateConfig);
          } catch (err) {
            await refundIfNeeded();
            await send("error", {
              message: `内容审核未完成(请重试):${err instanceof Error ? err.message : String(err)}`,
            });
            return;
          }
          if (!verdict.allowed) {
            await refundIfNeeded();
            await send("error", {
              message: `内容审核未通过,已拒绝导入。类别:${verdict.category || "违禁内容"};依据:${verdict.reason || "命中违禁规则"}。若确认是正常剧本被误判,请联系管理员。`,
            });
            return;
          }
        }

        await send("stage", { message: `审核通过,开始 AI 整理…` });
        const { articleHtml, dialogueCount, roleNames } = await structureToArticleHtml(
          text,
          structureConfig,
          (done, total) => {
            void send("progress", { done, total });
          },
        );

        const id = "up-" + (await sha256Hex(text)).slice(0, 12);
        const title = filename.replace(/\.[^.]+$/, "").trim() || "导入剧本";
        const fullHtml = `<!doctype html><html><head><title>${esc(title)}</title></head><body>${articleHtml}</body></html>`;
        const doc = await ingestPage(store, { id, url: "", fullHtml, source: "upload" });
        if (identity) await addToLibrary(store, identity.slug, doc.id);
        await recordAction(store, c, "upload", `${doc.title}(${doc.id})`);
        await send("done", {
          id: doc.id,
          title: doc.title,
          paragraphCount: doc.paragraphs.length,
          dialogueCount,
          roles: roleNames,
        });
      } catch (err) {
        await refundIfNeeded();
        await send("error", { message: `AI 整理失败:${err instanceof Error ? err.message : String(err)}` });
      } finally {
        clearInterval(ping);
      }
    });
  });

  return app;
}
