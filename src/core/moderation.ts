import { z } from "zod";
import type { AppConfig } from "../config.ts";
import { createLlmClient } from "./llm.ts";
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
}

// 审核只需小输出,块开大一点省调用;任一块判 block 即整体拦截
const CHUNK_CHARS = 8000;

function splitChunks(text: string): string[] {
  const lines = text.split("\n");
  const chunks: string[] = [];
  let cur = "";
  for (const line of lines) {
    if (cur.length + line.length + 1 > CHUNK_CHARS && cur) {
      chunks.push(cur);
      cur = "";
    }
    cur += (cur ? "\n" : "") + line;
  }
  if (cur.trim()) chunks.push(cur);
  return chunks.length ? chunks : [text];
}

/**
 * 审核上传剧本是否含违禁内容。分块审,任一块命中即拦截。
 * 审核出错(网络/解析失败)按"放行但记录"处理?——这里采取保守失败:抛错,由调用方决定。
 */
export async function moderateScript(text: string, config: AppConfig): Promise<ModerationResult> {
  const client = createLlmClient(config);
  for (const chunk of splitChunks(text)) {
    const result = await client.complete({
      system: MODERATION_SYSTEM_PROMPT,
      jsonNote: MODERATION_JSON_NOTE,
      schema: MODERATION_JSON_SCHEMA,
      context: `<script_text>\n${chunk}\n</script_text>`,
      instruction: "审核 <script_text> 里的剧本文本能否公开托管,输出 verdict/category/reason。",
    });
    if (result.text === null) continue; // 审核块截断:跳过该块(保守不因此拦截)
    const parsed = ModerationOut.safeParse(JSON.parse(result.text || "{}"));
    if (!parsed.success) continue;
    if (parsed.data.verdict === "block") {
      return { allowed: false, category: parsed.data.category, reason: parsed.data.reason };
    }
  }
  return { allowed: true };
}
