import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { ScriptDoc } from "../types.ts";
import { getJson, putJson, type KVStore } from "../storage/types.ts";
import { sha256Hex } from "./hash.ts";
import { parseJsonObject } from "./json-repair.ts";
import { createLlmClient } from "./llm.ts";
import { llmReasoningFingerprint, reasoningOutputBudget } from "./llm-compat.ts";
import { isRetryableLlmReadError, throwIfAborted } from "./llm-stream.ts";
import type { LlmClient, LlmRequest, LlmUsage } from "./llm-types.ts";
import { buildAnalysisContext } from "./prompt.ts";
import { isCurrentScript, requireCurrentScript, withScriptLifecycle } from "./script-lifecycle.ts";

/**
 * AI 写作可能性(风格判断):与证据型「AI 痕迹指数」并列的整体判断。
 * 同一模型独立评 3 次取中位数,抑制单次波动;独立缓存,不影响既有分析缓存。
 * 校准记录见 docs/ai-style-validation-2026-10-19.md。
 */
export const AI_STYLE_VERSION = 1;
export const AI_STYLE_SAMPLES = 3;
/** 达到该分数才表述为「较可能由 AI 主体生成」;预先定档,未按留出集调整。 */
export const AI_STYLE_HIGH = 70;
export const AI_STYLE_LOW = 40;
const NAMESPACE = "an-aistyle";

export const AI_STYLE_SYSTEM_PROMPT = `你是中文 pia 戏(配音剧本)圈的资深编辑,审过上万部 2013 年以来的人工原创本,也熟悉大模型(ChatGPT/DeepSeek/Claude/Kimi/豆包等)一次性生成或主体生成的剧本。任务:判断这部剧本的正文主要由大模型生成的可能性。只看文本本身,不看标题、作者、宣传或自称来源。

先校准:下面这些是 pia 圈人工本里极其常见的写法,不能当作 AI 证据,出现再多也只算中性:
- 括号情绪/动作提示(哽咽、颤抖、苦笑、冷笑、沉默、深呼吸、回忆混响、注意情绪递进);
- 角色直接说出感情和动机、长段抒情或排比独白、对着对方解释前史;
- 虐恋/仙侠/古风/悬疑反转/牺牲/墓地回忆杀/回环点题/金句收尾等套路结构与温暖或虐心结局;
- 辞藻华丽的人物外貌与古风描写、整齐的对仗句;
- 书面化、不够口语的台词(很多人工作者就是这样写的)。

真正有区分力的 AI 证据(需要多条、且贯穿全文才算强):
- 语言质地全篇均匀:每一段都同样完整、通顺、"有效",没有一处跑题、啰嗦、笔误或节奏失衡;
- 大模型特有的词汇团和句式反复出现:指尖泛白、喉结滚动、空气仿佛凝固、深吸一口气后说出关键句、"不是……,是……"/"不是……而是……"、"像是……一般"、声音很轻却……、某种东西"碎了";
- 比喻精致但泛化可替换,细节像"示例"(整齐的数字、通用地名、典型道具),不同角色说话腔调趋同;
- 场次长度和信息分配过于均衡,每个角色台词量被刻意配平;
- 自称"作者的话""碎碎念"、BGM 曲名、口头禅等圈内元素如果写得很套路、和正文质地不一致,也可能是被要求"写得像真人"后生成的,不能直接当成人工证据。
真正有区分力的人工证据:
- 真实的错别字/同音字/漏字、不规范标点(。。。、单个…、多余空格、半角全角混用)、格式前后不统一;
- 作者执念式的偏离、真实而不规整的生活或圈内细节、只有特定人才会写的笑点和私货;
- 质量参差:有明显写得好的段落,也有明显拖沓、仓促或逻辑跳跃的段落。

先列出最有区分力的 2–5 条 AI 倾向线索和 2–5 条人工倾向线索(各附一段短原文;中性写法不要列),再给出 rating:0–100 的整数,表示"正文主体由大模型生成"的可能性。刻度:有可靠人工证据且无强 AI 证据给 0–20;证据混杂或只有中性写法给 25–50;多条强 AI 证据贯穿全文且缺少人工毛刺给 70–100。`;

const cueSchema = {
  type: "object", additionalProperties: false, required: ["cue", "quote"],
  properties: { cue: { type: "string" }, quote: { type: "string" } },
};
export const AI_STYLE_JSON_SCHEMA = {
  type: "object", additionalProperties: false, required: ["aiCues", "humanCues", "rating"],
  properties: {
    aiCues: { type: "array", maxItems: 5, items: cueSchema },
    humanCues: { type: "array", maxItems: 5, items: cueSchema },
    rating: { type: "integer", minimum: 0, maximum: 100 },
  },
};
const AI_STYLE_JSON_NOTE = '只输出 JSON:{"aiCues":[{"cue":"...","quote":"..."}],"humanCues":[{"cue":"...","quote":"..."}],"rating":整数}';

const Cue = z.object({ cue: z.string().trim().min(1), quote: z.string().default("") });
const AiStyleOut = z.object({
  aiCues: z.array(Cue).max(8).default([]),
  humanCues: z.array(Cue).max(8).default([]),
  rating: z.number().min(0).max(100),
});
type AiStyleOutput = z.infer<typeof AiStyleOut>;

export interface AiStyleCue {
  cue: string;
  /** 仅保留能在正文中逐字找到的引文;找不到时为空,不展示模型改写过的“原文” */
  quote: string;
}

export interface AiStyleDoc {
  version: number;
  scriptId: string;
  contentHash: string;
  configFingerprint: string;
  inputFingerprint: string;
  model: string;
  generatedAt: string;
  /** 各次有效评分的中位数 */
  score: number;
  samples: number[];
  aiCues: AiStyleCue[];
  humanCues: AiStyleCue[];
  usage: LlmUsage;
}

export interface AiStyleIdentity {
  scriptId: string;
  contentHash: string;
  configFingerprint: string;
  inputFingerprint: string;
  key: string;
}

export function aiStyleConfigFingerprint(config: AppConfig): string {
  const baseUrl = config.provider === "openai" ? config.openaiCompatBaseUrl : config.anthropicBaseUrl;
  const format = config.provider === "openai" ? config.openaiCompatFormat : "";
  return `${config.provider}|${format}|${baseUrl}|${config.model}|reasoning:${llmReasoningFingerprint(config)}|aistyle:${AI_STYLE_VERSION}`;
}

export async function aiStyleIdentity(doc: ScriptDoc, configFingerprint: string): Promise<AiStyleIdentity> {
  const inputFingerprint = await sha256Hex(JSON.stringify([AI_STYLE_SYSTEM_PROMPT, buildAnalysisContext(doc)]));
  const digest = await sha256Hex(JSON.stringify([doc.contentHash, configFingerprint, inputFingerprint]));
  return {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    configFingerprint,
    inputFingerprint,
    key: `${NAMESPACE}:${doc.id}:v1:${digest}`,
  };
}

function isValid(doc: AiStyleDoc | null, expected: AiStyleIdentity): doc is AiStyleDoc {
  return Boolean(
    doc &&
      doc.version === AI_STYLE_VERSION &&
      doc.scriptId === expected.scriptId &&
      doc.contentHash === expected.contentHash &&
      doc.configFingerprint === expected.configFingerprint &&
      doc.inputFingerprint === expected.inputFingerprint &&
      Number.isFinite(doc.score),
  );
}

export async function loadAiStyle(store: KVStore, expected: AiStyleIdentity): Promise<AiStyleDoc | null> {
  return withScriptLifecycle(store, expected.scriptId, async () => {
    if (!(await isCurrentScript(store, expected.scriptId, expected.contentHash))) return null;
    const cached = await getJson<AiStyleDoc>(store, expected.key);
    return isValid(cached, expected) ? cached : null;
  });
}

export async function persistAiStyle(store: KVStore, expected: AiStyleIdentity, result: AiStyleDoc): Promise<AiStyleDoc> {
  if (!isValid(result, expected)) throw new Error("AI 写作判断与缓存身份不匹配");
  return withScriptLifecycle(store, expected.scriptId, async () => {
    await requireCurrentScript(store, expected.scriptId, expected.contentHash);
    await putJson(store, expected.key, result);
    return result;
  });
}

export function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = (sorted.length - 1) / 2;
  return Math.round((sorted[Math.floor(mid)] + sorted[Math.ceil(mid)]) / 2);
}

const normalize = (text: string) => text.replace(/[\s"“”'‘’「」『』]/gu, "").replace(/\.{3}|…+/gu, "…");

function groundCues(doc: ScriptDoc, cues: AiStyleOutput["aiCues"]): AiStyleCue[] {
  const body = normalize(doc.paragraphs.map((p) => p.text).join("\n"));
  return cues.slice(0, 5).map(({ cue, quote }) => {
    const parts = quote.split(/…|\/|\s{2,}/u).map(normalize).filter((part) => [...part].length >= 4);
    const grounded = parts.length > 0 && parts.every((part) => body.includes(part));
    return { cue: [...cue.trim()].slice(0, 120).join(""), quote: grounded ? [...quote.trim()].slice(0, 80).join("") : "" };
  });
}

/** 独立评 AI_STYLE_SAMPLES 次;至少 2 次有效才给分,取中位数。 */
export async function judgeAiStyle(
  doc: ScriptDoc,
  config: AppConfig,
  identity: AiStyleIdentity,
  clientOverride?: LlmClient,
  signal?: AbortSignal,
): Promise<AiStyleDoc> {
  const client = clientOverride ?? createLlmClient(config);
  const request: LlmRequest = {
    system: AI_STYLE_SYSTEM_PROMPT,
    jsonNote: AI_STYLE_JSON_NOTE,
    schema: AI_STYLE_JSON_SCHEMA,
    context: buildAnalysisContext(doc),
    instruction: "通读全文后按要求输出。",
    maxOutputTokens: Math.max(16_000, reasoningOutputBudget(12_000, config.openaiReasoningEffort)),
    signal,
  };
  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const sample = async (): Promise<AiStyleOutput | null> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      throwIfAborted(signal);
      let text: string | null;
      try {
        const result = await client.complete(request);
        usage.inputTokens += result.usage.inputTokens;
        usage.outputTokens += result.usage.outputTokens;
        usage.cacheReadTokens += result.usage.cacheReadTokens;
        usage.cacheWriteTokens += result.usage.cacheWriteTokens;
        text = result.truncated ? null : result.text;
      } catch (error) {
        throwIfAborted(signal);
        if (attempt === 0 && isRetryableLlmReadError(error)) continue;
        throw error;
      }
      if (text === null) return null;
      try {
        return AiStyleOut.parse(parseJsonObject(text));
      } catch {
        // 单次格式失败只作废这一票，不伪造评分。
        return null;
      }
    }
    return null;
  };
  const outputs = (await Promise.all(Array.from({ length: AI_STYLE_SAMPLES }, sample)))
    .filter((out): out is AiStyleOutput => out !== null);
  throwIfAborted(signal);
  if (outputs.length < 2) throw new Error("AI 写作判断输出不合规,请重试");
  const samples = outputs.map((out) => Math.round(out.rating));
  const score = median(samples);
  // 线索取最接近中位数的那一次,保证展示的理由与分数同向。
  const representative = outputs.reduce((best, out) =>
    Math.abs(out.rating - score) < Math.abs(best.rating - score) ? out : best);
  return {
    version: AI_STYLE_VERSION,
    scriptId: doc.id,
    contentHash: doc.contentHash,
    configFingerprint: identity.configFingerprint,
    inputFingerprint: identity.inputFingerprint,
    model: config.model,
    generatedAt: new Date().toISOString(),
    score,
    samples,
    aiCues: groundCues(doc, representative.aiCues),
    humanCues: groundCues(doc, representative.humanCues),
    usage,
  };
}
