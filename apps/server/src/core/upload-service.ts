import { activeLlmKey, type AppConfig } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import type { ScriptDoc } from "../types.ts";
import { sha256Hex } from "./hash.ts";
import { addToLibrary } from "./library.ts";
import { moderateScript } from "./moderation.ts";
import { consumeQuota, refundQuota } from "./quota.ts";
import {
  hasScriptBody,
  ingestUploadAtGeneration,
  loadScript,
  UploadCanonicalPersistedError,
} from "./script-service.ts";
import {
  assertScriptGenerationCurrent,
  captureScriptGeneration,
} from "./script-lifecycle.ts";
import {
  ScriptStructureError,
  splitChunks,
  structureToArticleHtml,
} from "./script-structure.ts";
import { getSettings, isUploadModerationOn, resolveTaskConfig } from "./settings.ts";
import { withUploadGenerationLock } from "./upload-generation.ts";
import type { Identity } from "./users.ts";
import {
  MAX_UPLOAD_STRUCTURE_CHUNKS,
  MAX_UPLOAD_TEXT_CHARS,
  uploadTextTooLongMessage,
} from "./upload-limits.ts";

export { MAX_UPLOAD_STRUCTURE_CHUNKS, MAX_UPLOAD_TEXT_CHARS } from "./upload-limits.ts";

type UploadIdentity = Pick<Identity, "slug" | "isAdmin" | "uploadLimit">;

export type UploadProgress =
  | { type: "moderating"; chars: number }
  | { type: "structuring"; moderated: boolean }
  | { type: "structure-progress"; done: number; total: number };

export interface UploadResult {
  doc: ScriptDoc;
  dialogueCount: number;
  roleNames: string[];
}

export type UploadServiceErrorCode =
  | "input-too-large"
  | "model-not-configured"
  | "quota-exhausted"
  | "moderation-unavailable"
  | "moderation-blocked"
  | "structure-invalid";

/** 允许 HTTP 层原样展示的、已去除内部细节的业务错误。 */
export class UploadServiceError extends Error {
  readonly code: UploadServiceErrorCode;

  constructor(
    code: UploadServiceErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "UploadServiceError";
    this.code = code;
  }
}

export class UploadAbortedError extends Error {
  constructor() {
    super("上传连接已中断");
    this.name = "AbortError";
  }
}

export interface RunUploadInput {
  store: KVStore;
  config: AppConfig;
  filename: string;
  text: string;
  identity: UploadIdentity;
  signal?: AbortSignal;
  onProgress?: (event: UploadProgress) => void | Promise<void>;
}

const esc = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function ensureActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new UploadAbortedError();
}

function moderationBlockedMessage(category?: string, reason?: string): string {
  return `内容审核未通过,已拒绝导入。类别:${category || "违禁内容"};依据:${reason || "命中违禁规则"}。若确认是正常剧本被误判,请联系管理员。`;
}

function resultFromDoc(doc: ScriptDoc): UploadResult {
  return {
    doc,
    dialogueCount: doc.paragraphs.filter((paragraph) => paragraph.type === "dialogue").length,
    roleNames: doc.roles.map((role) => role.name),
  };
}

/**
 * 已提取文本 → 审核/结构化 → 全局剧本缓存 + 当前账号书架。
 * HTTP multipart、SSE framing 与审计刻意留在路由层。
 */
export async function runUpload(input: RunUploadInput): Promise<UploadResult> {
  const { store, config, filename, text, identity, signal, onProgress } = input;
  ensureActive(signal);

  if (text.length > MAX_UPLOAD_TEXT_CHARS) {
    throw new UploadServiceError(
      "input-too-large",
      uploadTextTooLongMessage(),
    );
  }
  const chunks = splitChunks(text);
  if (chunks.length > MAX_UPLOAD_STRUCTURE_CHUNKS) {
    throw new UploadServiceError(
      "input-too-large",
      uploadTextTooLongMessage(),
    );
  }

  const sourceHash = await sha256Hex(text);
  ensureActive(signal);
  const id = `up-${sourceHash.slice(0, 12)}`;
  const generation = await captureScriptGeneration(store, id);
  let quotaDay: string | null = null;
  let generationSettled = false;
  let refundHandled = false;
  const refundIfUnsettled = async () => {
    if (!quotaDay || generationSettled || refundHandled) return;
    refundHandled = true;
    try {
      await refundQuota(store, identity.slug, "upload", quotaDay);
      quotaDay = null;
    } catch (refundError) {
      // 退款故障不能覆盖原始失败，也不能阻止 HTTP 层发送 terminal error。
      console.error("[upload] quota refund failed", { slug: identity.slug }, refundError);
    }
  };
  const emit = async (event: UploadProgress) => {
    ensureActive(signal);
    await onProgress?.(event);
    ensureActive(signal);
  };

  try {
    const canonical = await withUploadGenerationLock(store, generation, signal, async () => {
      try {
        ensureActive(signal);
        const existing = await loadScript(store, id);
        await assertScriptGenerationCurrent(store, generation);
        if (existing && hasScriptBody(existing)) return resultFromDoc(existing);

        const settings = await getSettings(store);
        ensureActive(signal);
        const structureConfig = resolveTaskConfig(config, settings, "structure");
        if (!activeLlmKey(structureConfig)) {
          throw new UploadServiceError(
            "model-not-configured",
            "上传结构化任务未配置可用模型(管理员可在后台「AI 模型」配置)",
          );
        }

        if (!identity.isAdmin) {
          const limit = identity.uploadLimit ?? structureConfig.dailyUploadLimit;
          const quota = await consumeQuota(store, identity.slug, "upload", limit);
          if (!quota.ok) {
            throw new UploadServiceError(
              "quota-exhausted",
              `今日文件导入已达上限(${quota.used}/${quota.limit}),请明天再试`,
            );
          }
          if (quota.charged) quotaDay = quota.day;
        }

        const moderationOn = isUploadModerationOn(settings);
        if (moderationOn) {
          await emit({ type: "moderating", chars: text.length });
          const moderateCandidate = resolveTaskConfig(config, settings, "moderate");
          const moderateConfig = activeLlmKey(moderateCandidate)
            ? moderateCandidate
            : structureConfig;
          let verdict;
          try {
            verdict = await moderateScript(text, moderateConfig, signal);
          } catch (error) {
            if (signal?.aborted) throw new UploadAbortedError();
            throw new UploadServiceError(
              "moderation-unavailable",
              "内容审核未完成(请重试)",
              { cause: error },
            );
          }
          ensureActive(signal);
          if (!verdict.allowed) {
            if (verdict.indeterminate) {
              throw new UploadServiceError(
                "moderation-unavailable",
                "内容审核未完成(请重试)",
              );
            }
            throw new UploadServiceError(
              "moderation-blocked",
              moderationBlockedMessage(verdict.category, verdict.reason),
            );
          }
        }

        await emit({ type: "structuring", moderated: moderationOn });
        let structured;
        try {
          structured = await structureToArticleHtml(
            chunks,
            structureConfig,
            (done, total) => emit({ type: "structure-progress", done, total }),
            signal,
          );
        } catch (error) {
          if (error instanceof ScriptStructureError) {
            throw new UploadServiceError(
              "structure-invalid",
              `AI 整理失败:${error.message}`,
              { cause: error },
            );
          }
          throw error;
        }

        ensureActive(signal);
        const title = filename.replace(/\.[^.]+$/, "").trim() || "导入剧本";
        const fullHtml = `<!doctype html><html><head><title>${esc(title)}</title></head><body>${structured.articleHtml}</body></html>`;
        let ingested;
        try {
          ingested = await ingestUploadAtGeneration(store, generation, {
            id,
            url: "",
            fullHtml,
            source: "upload",
          });
          generationSettled = true;
        } catch (error) {
          if (error instanceof UploadCanonicalPersistedError) generationSettled = true;
          throw error;
        }
        return resultFromDoc(ingested.doc);
      } catch (error) {
        // 必须在释放 generation lock 前完成退款，后继请求才能看到准确配额。
        await refundIfUnsettled();
        throw error;
      }
    });

    // 生成锁已释放；书架写仍由 account→script 生命周期锁保护。
    // 新 canonical 已持久化后即使客户端刚断开也尽力完成书架，不制造退款+免费产物。
    if (!generationSettled) ensureActive(signal);
    await addToLibrary(store, identity.slug, canonical.doc.id);
    return canonical;
  } catch (error) {
    await refundIfUnsettled();
    throw error;
  }
}
