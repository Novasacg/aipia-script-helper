import { Hono } from "hono";
import { modelRateLimiter } from "../http/rate-limit.ts";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { recordAction } from "../http/audit.ts";
import {
  EmptyTextError,
  extractText,
  MAX_UPLOAD_BYTES,
  UnsupportedFileError,
} from "../core/file-extract.ts";
import {
  runUpload,
  UploadAbortedError,
  UploadServiceError,
  type UploadProgress,
} from "../core/upload-service.ts";

const MAX_MULTIPART_BYTES = MAX_UPLOAD_BYTES + 512 * 1024;

function progressFrame(event: UploadProgress): { event: string; data: unknown } {
  if (event.type === "moderating") {
    return { event: "stage", data: { message: `已提取 ${event.chars} 字,正在审核内容…` } };
  }
  if (event.type === "structuring") {
    return { event: "stage", data: { message: event.moderated ? "审核通过,开始 AI 整理…" : "开始 AI 整理…" } };
  }
  return { event: "progress", data: { done: event.done, total: event.total } };
}

/** 上传 Word/txt/PDF；HTTP/SSE 适配留在这里，业务流水线由 upload-service 承担。 */
export function uploadRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config, richFileTextExtractor } = deps;

  app.use("/", bodyLimit({
    maxSize: MAX_MULTIPART_BYTES,
    onError: (c) => c.json({ error: "文件过大(上限 20MB)" }, 413),
  }));

  app.post("/", modelRateLimiter("upload"), async (c) => {
    let form: Awaited<ReturnType<typeof c.req.parseBody>>;
    try {
      form = await c.req.parseBody();
    } catch {
      return c.json({ error: "请上传文件" }, 400);
    }
    const file = form["file"];
    if (!(file instanceof File)) return c.json({ error: "请选择要导入的文件" }, 400);
    if (file.size > MAX_UPLOAD_BYTES) return c.json({ error: "文件过大(上限 20MB)" }, 413);

    const filename = file.name || "导入剧本";
    const bytes = new Uint8Array(await file.arrayBuffer());
    const identity = c.get("identity");

    return streamSSE(c, async (stream) => {
      let aborted = stream.aborted;
      const abortController = new AbortController();
      stream.onAbort(() => {
        aborted = true;
        abortController.abort();
      });
      if (aborted) abortController.abort();
      const isAborted = () => aborted || stream.aborted || abortController.signal.aborted;
      const send = (event: string, data: unknown) =>
        stream.writeSSE({ event, data: JSON.stringify(data) });

      const ping = setInterval(() => {
        stream.writeSSE({ event: "ping", data: "" }).catch(() => {});
      }, 15_000);

      try {
        await send("stage", { message: "正在读取文件…" });
        let text: string;
        try {
          text = await extractText(filename, bytes, {
            richFileTextExtractor,
            signal: abortController.signal,
          });
        } catch (error) {
          const message =
            error instanceof UnsupportedFileError || error instanceof EmptyTextError
              ? error.message
              : "读取文件失败,请重试";
          if (!isAborted()) await send("error", { message }).catch(() => {});
          return;
        }
        if (isAborted()) return;

        const result = await runUpload({
          store,
          config,
          filename,
          text,
          identity,
          signal: abortController.signal,
          onProgress: async (progress) => {
            const frame = progressFrame(progress);
            await send(frame.event, frame.data);
          },
        });

        // service 返回即代表 article/script/lib 已提交；审计或终端帧失败不得触发退款。
        await recordAction(store, c, "upload", `${result.doc.title}(${result.doc.id})`);
        if (isAborted()) return;
        await send("done", {
          id: result.doc.id,
          title: result.doc.title,
          paragraphCount: result.doc.paragraphs.length,
          dialogueCount: result.dialogueCount,
          roles: result.roleNames,
        });
      } catch (error) {
        if (isAborted() || error instanceof UploadAbortedError) return;
        const message = error instanceof UploadServiceError
          ? error.message
          : "AI 整理失败,请稍后重试";
        await send("error", { message }).catch(() => {});
      } finally {
        clearInterval(ping);
      }
    });
  });

  return app;
}
