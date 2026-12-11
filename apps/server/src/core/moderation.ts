import { z } from "zod";
import type { AppConfig } from "../config.ts";
import { createLlmClient } from "./llm.ts";
import { promptCacheKey, withLightReasoning } from "./llm-compat.ts";
import { parseJsonValue } from "./json-repair.ts";
import { splitTextChunks } from "./text-chunks.ts";
import {
  MODERATION_JSON_NOTE,
  MODERATION_JSON_SCHEMA,
  MODERATION_SYSTEM_PROMPT,
} from "./prompt.ts";

const ModerationOut = z.object({
  verdict: z.enum(["allow", "block"]),
  category: z.string(),
  reason: z.string(),
});

export interface ModerationResult {
  allowed: boolean;
  category?: string;
  reason?: string;
  /** 审核无法得出可靠结论；仍 fail-closed，但不应伪装成命中违禁规则。 */
  indeterminate?: boolean;
}

// 审核只需小输出,块开大一点省调用;任一块判 block 即整体拦截
const CHUNK_CHARS = 8000;
export const MAX_MODERATION_ATTEMPTS = 50;

interface AttemptBudget {
  used: number;
}

function splitChunks(text: string): string[] {
  return splitTextChunks(text, { maxChars: CHUNK_CHARS, maxLines: Number.MAX_SAFE_INTEGER });
}

/** 审核单块:截断时二分重试;太小仍截断或解析失败一律保守拦截(不静默放行)。 */
async function moderateChunk(
  chunk: string,
  config: AppConfig,
  budget: AttemptBudget,
  signal?: AbortSignal,
): Promise<ModerationResult> {
  budget.used += 1;
  if (budget.used > MAX_MODERATION_ATTEMPTS) {
    return {
      allowed: false,
      category: "审核失败",
      reason: "审核重试次数过多",
      indeterminate: true,
    };
  }
  // 审核是轻任务:固定 low 强度,不跟随全局(可能为 max)的思考强度。
  const client = createLlmClient(withLightReasoning(config));
  const result = await client.complete({
    system: MODERATION_SYSTEM_PROMPT,
    jsonNote: MODERATION_JSON_NOTE,
    schema: MODERATION_JSON_SCHEMA,
    context: `<script_text>\n${chunk}\n</script_text>`,
    cacheKey: promptCacheKey("mod", "v1"),
    instruction: "审核 <script_text> 里的剧本文本能否公开托管,输出 verdict/category/reason。",
    signal,
  });
  if (result.text === null) {
    // 截断:大块二分重试(任一半 block 即整体 block);小块仍截断则保守拦截
    if (chunk.length > 2000) {
      const cut = chunk.lastIndexOf("\n", Math.floor(chunk.length / 2));
      const splitAt = cut > 0 ? cut + 1 : Math.floor(chunk.length / 2);
      const a = await moderateChunk(chunk.slice(0, splitAt), config, budget, signal);
      if (!a.allowed) return a;
      return moderateChunk(chunk.slice(splitAt), config, budget, signal);
    }
    return {
      allowed: false,
      category: "审核失败",
      reason: "审核块被截断,无法判定",
      indeterminate: true,
    };
  }
  let parsed;
  try {
    parsed = ModerationOut.safeParse(parseJsonValue(result.text));
  } catch {
    // 模型输出非 JSON(胡言乱语/HTML 错误体):fail-closed,避免审核失效时放行违禁内容
    return { allowed: false, category: "审核失败", reason: "审核输出无效", indeterminate: true };
  }
  if (!parsed.success) {
    return { allowed: false, category: "审核失败", reason: "审核输出无效", indeterminate: true };
  }
  if (parsed.data.verdict === "block") {
    return { allowed: false, category: parsed.data.category, reason: parsed.data.reason };
  }
  return { allowed: true };
}

/**
 * 审核上传剧本是否含违禁内容。分块审,任一块命中即拦截。
 * 审核出错(网络/解析失败)按"放行但记录"处理?——这里采取保守失败:抛错,由调用方决定。
 */
export async function moderateScript(
  text: string,
  config: AppConfig,
  signal?: AbortSignal,
): Promise<ModerationResult> {
  const budget: AttemptBudget = { used: 0 };
  for (const chunk of splitChunks(text)) {
    const r = await moderateChunk(chunk, config, budget, signal);
    if (!r.allowed) return r;
  }
  return { allowed: true };
}
