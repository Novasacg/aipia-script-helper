import { z } from "zod";
import type { AppConfig } from "../config.ts";
import { parseJsonObject } from "./json-repair.ts";
import { createLlmClient } from "./llm.ts";
import { promptCacheKey, withLightReasoning } from "./llm-compat.ts";
import type { LlmClient } from "./llm-types.ts";
import { splitTextChunks } from "./text-chunks.ts";
import {
  buildStructureInstruction,
  STRUCTURE_JSON_NOTE,
  STRUCTURE_JSON_SCHEMA,
  STRUCTURE_SYSTEM_PROMPT,
} from "./prompt.ts";

const StructureOut = z.object({
  paragraphs: z.array(z.object({ role: z.string().nullable(), text: z.string() })),
});

interface Para {
  role: string | null;
  text: string;
}

/** 可安全展示给上传者的结构化业务错误。 */
export class ScriptStructureError extends Error {}

// 每块上限:字符数 + 行数双限。行数限制是关键——短行密集的文本(技术文档、短台词剧本)
// 若只按字符切,一块可能塞进几百行,模型要输出同样多的 JSON 段落对象,输出体积膨胀到超模型输出上限被截断。
const CHUNK_CHARS = 3500;
const CHUNK_LINES = 100;
export const MAX_STRUCTURE_ATTEMPTS = 100;

interface AttemptBudget {
  used: number;
}

/** 按行切分:任一块不超过 CHUNK_CHARS 字符且不超过 CHUNK_LINES 行 */
export function splitChunks(text: string): string[] {
  return splitTextChunks(text, { maxChars: CHUNK_CHARS, maxLines: CHUNK_LINES });
}

/** 在中点附近的换行处把块切两半(供截断后重试) */
function splitInTwo(chunk: string): string[] {
  const mid = Math.floor(chunk.length / 2);
  const nl = chunk.lastIndexOf("\n", mid);
  const cut = nl > chunk.length * 0.2 ? nl : mid;
  return [chunk.slice(0, cut), chunk.slice(cut)];
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 解析模型返回的段落;role 归一化(把 "null"/"旁白" 等当作无说话人) */
function collectParas(rawJson: string, roleOrder: string[]): Para[] {
  let parsed: z.infer<typeof StructureOut>;
  try {
    parsed = StructureOut.parse(parseJsonObject(rawJson));
  } catch {
    throw new ScriptStructureError("AI 整理输出格式不合规,请重试");
  }
  const out: Para[] = [];
  for (const p of parsed.paragraphs) {
    const text = p.text.trim();
    if (!text) continue;
    const raw = typeof p.role === "string" ? p.role.trim().replace(/[:：]$/, "") : "";
    const role = raw && !/^(null|none|旁白|narration|n\/a|无|无名|未知)$/i.test(raw) ? raw : null;
    if (role && !roleOrder.includes(role)) roleOrder.push(role);
    out.push({ role, text });
  }
  return out;
}

/** 结构化单块;若输出被截断(段落太多致 JSON 膨胀),二分后分别重试 */
async function structureChunk(
  client: LlmClient,
  chunk: string,
  roleOrder: string[],
  budget: AttemptBudget,
  signal?: AbortSignal,
  depth = 0,
): Promise<Para[]> {
  budget.used += 1;
  if (budget.used > MAX_STRUCTURE_ATTEMPTS) {
    throw new ScriptStructureError("AI 整理重试次数过多,请把该文件拆成几个小文件后重试");
  }
  const result = await client.complete({
    system: STRUCTURE_SYSTEM_PROMPT,
    jsonNote: STRUCTURE_JSON_NOTE,
    schema: STRUCTURE_JSON_SCHEMA,
    context: `<script_text>\n${chunk}\n</script_text>`,
    cacheKey: promptCacheKey("str", "v1"),
    instruction: buildStructureInstruction(roleOrder),
    signal,
  });
  if (result.text === null) {
    if (depth >= 4 || chunk.length < 400) {
      throw new ScriptStructureError("AI 整理时输出过长无法完成,请把该文件拆成几个小文件后重试");
    }
    const out: Para[] = [];
    for (const half of splitInTwo(chunk)) {
      if (half.trim()) {
        out.push(...(await structureChunk(client, half, roleOrder, budget, signal, depth + 1)));
      }
    }
    return out;
  }
  return collectParas(result.text, roleOrder);
}

/**
 * 用 LLM 把纯文本剧本整理成结构化段落,再合成 aipiaxi 新编辑器风格的 .xj-article HTML,
 * 直接喂给现有 ingestPage/parseArticle 入库(于是阅读/标注/分析全部复用)。
 */
export async function structureToArticleHtml(
  rawText: string,
  config: AppConfig,
  onProgress?: (done: number, total: number) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<{ articleHtml: string; dialogueCount: number; roleNames: string[] }> {
  // 结构化只是分行/认角色:固定 low 强度,不跟随全局思考强度。
  const client = createLlmClient(withLightReasoning(config));
  const chunks = splitChunks(rawText);
  const all: Para[] = [];
  const roleOrder: string[] = [];
  const budget: AttemptBudget = { used: 0 };

  await onProgress?.(0, chunks.length);
  let done = 0;
  for (const chunk of chunks) {
    all.push(...(await structureChunk(client, chunk, roleOrder, budget, signal)));
    await onProgress?.(++done, chunks.length);
  }

  if (all.length === 0) throw new ScriptStructureError("没能识别出任何剧本内容");

  const body = all
    .map((p) =>
      p.role
        ? `<p class="xj-paragraph" type="conversation" label="${esc(p.role)}">${esc(p.text)}</p>`
        : `<p class="xj-paragraph">${esc(p.text)}</p>`,
    )
    .join("");
  const articleHtml = `<div class="xj-article">${body}</div>`;
  return {
    articleHtml,
    dialogueCount: all.filter((p) => p.role).length,
    roleNames: roleOrder,
  };
}
