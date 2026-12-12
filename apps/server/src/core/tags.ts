import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc } from "../types.ts";
import { sha256Hex } from "./hash.ts";
import { parseJsonObject } from "./json-repair.ts";
import { createLlmClient } from "./llm.ts";
import { promptCacheKey, withLightReasoning } from "./llm-compat.ts";
import type { LlmClient, LlmUsage } from "./llm-types.ts";
import { invalidateLibraryReads } from "./script-events.ts";
import { readCachedScriptDoc, requireScript, withScriptWrite } from "./script-lifecycle.ts";

/**
 * 剧本分类标签(时代 × 类型)。存在 `tags:{id}`,独立于 contentHash 与标注/分析缓存;
 * 改动标签不会让任何既有缓存失效。只有管理员可以直接改标签，普通用户提交建议(见 tag-suggestions.ts)。
 */
export const TAG_PROMPT_VERSION = 1;
export const MAX_GENRES = 3;

export const ERAS = [
  { key: "ancient", label: "古风" },
  { key: "early-modern", label: "近代" },
  { key: "modern", label: "现代" },
  { key: "future", label: "未来" },
  { key: "fantasy", label: "架空" },
] as const;
export const SUB_ERAS = [
  { key: "ancient-historical", label: "历史古风", era: "ancient" },
  { key: "fantasy-ancient", label: "架空古风", era: "ancient" },
  { key: "fantasy-other", label: "架空奇幻", era: "fantasy" },
] as const;
export const GENRES = [
  { key: "sad", label: "苦情" },
  { key: "funny", label: "欢脱" },
  { key: "sweet", label: "甜宠" },
  { key: "healing", label: "治愈" },
  { key: "mystery", label: "悬疑" },
  { key: "horror", label: "恐怖" },
  { key: "drama", label: "正剧" },
  { key: "passion", label: "虐恋" },
  { key: "intrigue", label: "权谋" },
  { key: "daily", label: "日常" },
  { key: "mechanic", label: "机制本" },
] as const;

export type Era = (typeof ERAS)[number]["key"];
export type SubEra = (typeof SUB_ERAS)[number]["key"];
export type Genre = (typeof GENRES)[number]["key"];
export type TagSource = "upstream" | "ai" | "manual";

const ERA_KEYS = new Set<string>(ERAS.map((e) => e.key));
const SUB_ERA_KEYS = new Map<string, string>(SUB_ERAS.map((s) => [s.key, s.era]));
const GENRE_KEYS = new Set<string>(GENRES.map((g) => g.key));

export interface TagDoc {
  /** null = 判断不出时代 */
  era: Era | null;
  subEra: SubEra | null;
  genres: Genre[];
  source: TagSource;
  model: string | null;
  tagPromptVersion: number;
  inputFingerprint: string | null;
  updatedAt: string;
  updatedBy: string;
  /** 爱Pia戏详情接口的原始 tag(仅作提示) */
  upstreamTags?: string[];
  usage?: LlmUsage;
}

export interface TagValue {
  era: Era | null;
  subEra: SubEra | null;
  genres: Genre[];
}

export function tagVocabulary() {
  return {
    eras: ERAS.map((e) => ({ ...e })),
    subEras: SUB_ERAS.map((s) => ({ ...s })),
    genres: GENRES.map((g) => ({ ...g })),
    maxGenres: MAX_GENRES,
  };
}

export const tagKey = (id: string) => `tags:${id}`;

export async function loadTags(store: KVStore, id: string): Promise<TagDoc | null> {
  return getJson<TagDoc>(store, tagKey(id));
}

/** 列表用:`null` = 还没打标签;`era:null` = AI 判断不出时代。 */
export function tagSummary(doc: TagDoc | null): { era: Era | null; subEra: SubEra | null; genres: Genre[] } | null {
  if (!doc) return null;
  return { era: doc.era, subEra: doc.subEra ?? null, genres: [...doc.genres] };
}

export class TagValidationError extends Error {
  readonly code: "too_many_genres" | "invalid_tag";
  constructor(code: "too_many_genres" | "invalid_tag", message: string) {
    super(message);
    this.code = code;
  }
}

/** 人工输入严格校验:未知值 400,类型超过 3 个 400 too_many_genres。 */
export function parseManualTags(input: unknown): TagValue {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      !["era", "subEra", "genres"].every(field => Object.hasOwn(input, field))) {
    throw new TagValidationError("invalid_tag", "请明确提交 era、subEra 和 genres");
  }
  const body = input as Record<string, unknown>;
  if ((body.era !== null && typeof body.era !== "string") ||
      (body.subEra !== null && typeof body.subEra !== "string") ||
      !Array.isArray(body.genres) || body.genres.some(g => typeof g !== "string")) {
    throw new TagValidationError("invalid_tag", "标签字段格式无效");
  }
  const era = body.era || null;
  if (era !== null && !ERA_KEYS.has(era)) throw new TagValidationError("invalid_tag", `未知时代:${era}`);
  const genres = [...new Set<string>(body.genres)];
  for (const g of genres) if (!GENRE_KEYS.has(g)) throw new TagValidationError("invalid_tag", `未知类型:${g}`);
  if (genres.length > MAX_GENRES) throw new TagValidationError("too_many_genres", `类型最多选 ${MAX_GENRES} 个`);
  const subEraRaw = body.subEra || null;
  if (subEraRaw !== null && !SUB_ERA_KEYS.has(subEraRaw)) throw new TagValidationError("invalid_tag", `未知细分:${subEraRaw}`);
  const subEra = subEraRaw && SUB_ERA_KEYS.get(subEraRaw) === era ? (subEraRaw as SubEra) : null;
  return { era: era as Era | null, subEra, genres: genres as Genre[] };
}

/** 模型输出宽松归一:丢未知值，类型截到 3 个，细分必须与时代一致。 */
export function normalizeAiTags(raw: { era?: unknown; subEra?: unknown; genres?: unknown }): TagValue {
  const era = typeof raw.era === "string" && ERA_KEYS.has(raw.era) ? (raw.era as Era) : null;
  const sub = typeof raw.subEra === "string" && SUB_ERA_KEYS.get(raw.subEra) === era ? (raw.subEra as SubEra) : null;
  const genres = Array.isArray(raw.genres)
    ? [...new Set(raw.genres.filter((g): g is string => typeof g === "string" && GENRE_KEYS.has(g)))].slice(0, MAX_GENRES)
    : [];
  return { era, subEra: sub, genres: genres as Genre[] };
}

/** 同本所有标签操作共用剧本写锁，避免与硬删除交错，锁内调用 Locked 版本。 */
export function withTagLock<T>(store: KVStore, id: string, op: () => Promise<T>): Promise<T> {
  return withScriptWrite(store, id, op);
}

export async function saveManualTags(store: KVStore, id: string, value: TagValue, updatedBy: string): Promise<TagDoc> {
  return withTagLock(store, id, () => saveManualTagsLocked(store, id, value, updatedBy));
}

/** 调用方已持有该剧本的标签锁，审核建议时与写审核结果共用临界区。 */
export async function saveManualTagsLocked(store: KVStore, id: string, value: TagValue, updatedBy: string): Promise<TagDoc> {
  await requireScript(store, id);
  const prev = await loadTags(store, id);
  const doc: TagDoc = {
    ...value,
    source: "manual",
    model: null,
    tagPromptVersion: TAG_PROMPT_VERSION,
    inputFingerprint: null,
    updatedAt: new Date(Math.max(Date.now(), (Date.parse(prev?.updatedAt ?? "") || 0) + 1)).toISOString(),
    updatedBy,
    ...(prev?.upstreamTags ? { upstreamTags: prev.upstreamTags } : {}),
  };
  await putJson(store, tagKey(id), doc);
  invalidateLibraryReads(store);
  return doc;
}

/* ── AI 打标签(轻任务:low 思考强度，只看开头/中段/结尾抽样) ── */

export const TAG_SYSTEM_PROMPT = `你是中文 pia 戏(配音剧本)书库的编目员。根据剧本标题、简介、角色表和正文抽样，给剧本打分类标签。只输出 JSON。
时代 era(单选，判断不出给 null):
- ancient 古风:中国古代背景(朝代、宫廷、江湖、仙侠门派等古代风貌)
- early-modern 近代:清末、民国、抗战等近代背景
- modern 现代:当代都市、校园、职场等现实背景
- future 未来:科幻、未来世界、星际、赛博
- fantasy 架空:与真实历史无关的奇幻/异世界/西幻等(古代风貌的架空归 ancient)
细分 subEra(可为 null):era=ancient 时，有真实朝代/历史人物给 ancient-historical,虚构王朝/仙侠/玄幻给 fantasy-ancient;era=fantasy 时给 fantasy-other;其他时代给 null。
类型 genres(0–3 个，按主次排序，只选明显成立的):sad 苦情、funny 欢脱、sweet 甜宠、healing 治愈、mystery 悬疑、horror 恐怖、drama 正剧、passion 虐恋(情感纠葛、虐心爱情)、intrigue 权谋、daily 日常、mechanic 机制本(规则/游戏/轮本/推理机制驱动)。
上游标签(作者在原站填写)只作参考，可能不准，以正文为准。`;

const TAG_JSON_SCHEMA = {
  type: "object", additionalProperties: false, required: ["era", "subEra", "genres"],
  properties: {
    era: { type: ["string", "null"], enum: [...ERAS.map((e) => e.key), null] },
    subEra: { type: ["string", "null"], enum: [...SUB_ERAS.map((s) => s.key), null] },
    genres: { type: "array", maxItems: MAX_GENRES, items: { type: "string", enum: GENRES.map((g) => g.key) } },
  },
};
const TAG_JSON_NOTE = '只输出 JSON:{"era":"ancient|early-modern|modern|future|fantasy|null","subEra":"...|null","genres":["..."]}';

const SAMPLE_CHARS = 1100;

/** 开头/中段/结尾各取一段正文(按段落拼接到约 SAMPLE_CHARS 字)。 */
export function sampleScript(doc: ScriptDoc): string {
  const lines = doc.paragraphs
    .filter((p) => p.text && p.type !== "image")
    .map((p) => (p.type === "dialogue" && p.role ? `${p.role}:${p.text}` : p.text));
  const take = (start: number) => {
    const out: string[] = [];
    let n = 0;
    for (let i = Math.max(0, start); i < lines.length && n < SAMPLE_CHARS; i++) {
      out.push(lines[i]);
      n += lines[i].length;
    }
    return out.join("\n").slice(0, SAMPLE_CHARS + 200);
  };
  const total = lines.reduce((a, l) => a + l.length, 0);
  if (total <= SAMPLE_CHARS * 3) return lines.join("\n");
  const idxAt = (frac: number) => {
    let acc = 0;
    const target = total * frac;
    for (let i = 0; i < lines.length; i++) { acc += lines[i].length; if (acc >= target) return i; }
    return lines.length - 1;
  };
  return [
    `【开头】\n${take(0)}`,
    `【中段】\n${take(idxAt(0.5) - 3)}`,
    `【结尾】\n${take(idxAt(1 - SAMPLE_CHARS / total) )}`,
  ].join("\n\n");
}

export function buildTagContext(doc: ScriptDoc, upstreamTags: string[] = []): string {
  const roles = doc.roles.slice(0, 20).map((r) => r.name).join("、");
  return [
    `<title>${doc.title}</title>`,
    doc.description ? `<description>${doc.description.slice(0, 600)}</description>` : "",
    roles ? `<roles>${roles}</roles>` : "",
    upstreamTags.length ? `<upstream_tags>${upstreamTags.slice(0, 12).join("、")}</upstream_tags>` : "",
    `<sample>\n${sampleScript(doc)}\n</sample>`,
  ].filter(Boolean).join("\n");
}

/**
 * 计算指纹时用的上游 tag:已打过标签的本沿用当时存下的(空数组不存);新本用入库时保存的。
 * 返回 null = 新本且本地没有上游 tag(可选择去爱Pia戏补抓)。CLI 与入库自动打标签必须共用这条规则，
 * 否则两边指纹不一致会互相判定「过期」反复重打。
 */
export function knownUpstreamTags(prev: TagDoc | null, articleUpstream: string[] | undefined): string[] | null {
  return prev ? (prev.upstreamTags ?? []) : (articleUpstream ?? null);
}

export async function loadUpstreamTags(store: KVStore, id: string, prev: TagDoc | null): Promise<string[]> {
  const article = prev ? null : await getJson<ArticleRecord>(store, `article:${id}`);
  return knownUpstreamTags(prev, article?.upstreamTags) ?? [];
}

export async function tagInputFingerprint(doc: ScriptDoc, upstreamTags: string[] = []): Promise<string> {
  return sha256Hex(JSON.stringify([TAG_PROMPT_VERSION, TAG_SYSTEM_PROMPT, buildTagContext(doc, upstreamTags)]));
}

const TagOut = z.object({
  era: z.string().nullable(),
  subEra: z.string().nullable(),
  genres: z.array(z.string()),
});

export async function generateTags(
  doc: ScriptDoc,
  config: AppConfig,
  upstreamTags: string[] = [],
  clientOverride?: LlmClient,
  signal?: AbortSignal,
): Promise<TagDoc> {
  const client = clientOverride ?? createLlmClient(withLightReasoning(config));
  const context = buildTagContext(doc, upstreamTags);
  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let value: TagValue | null = null;
  for (let attempt = 0; attempt < 2 && !value; attempt++) {
    const result = await client.complete({
      system: TAG_SYSTEM_PROMPT,
      jsonNote: TAG_JSON_NOTE,
      schema: TAG_JSON_SCHEMA,
      context,
      cacheKey: promptCacheKey("tag", `v${TAG_PROMPT_VERSION}`),
      instruction: "给这部剧本打时代与类型标签。",
      maxOutputTokens: 4_000,
      signal,
    });
    usage.inputTokens += result.usage.inputTokens;
    usage.outputTokens += result.usage.outputTokens;
    usage.cacheReadTokens += result.usage.cacheReadTokens;
    usage.cacheWriteTokens += result.usage.cacheWriteTokens;
    if (result.text === null) continue;
    try {
      value = normalizeAiTags(TagOut.parse(parseJsonObject(result.text)));
    } catch {
      value = null;
    }
  }
  if (!value) throw new Error("分类标签输出不合规");
  return {
    ...value,
    source: "ai",
    model: config.model,
    tagPromptVersion: TAG_PROMPT_VERSION,
    inputFingerprint: await tagInputFingerprint(doc, upstreamTags),
    updatedAt: new Date().toISOString(),
    updatedBy: "ai",
    ...(upstreamTags.length ? { upstreamTags } : {}),
    usage,
  };
}

export type AiTagSaveResult = "saved" | "manual" | "missing";

/** 回填和自动任务均在提交时重新读取正文、上游提示和人工标签。 */
export function saveAiTags(store: KVStore, id: string, doc: TagDoc): Promise<AiTagSaveResult> {
  return withTagLock(store, id, async () => {
    const current = await readCachedScriptDoc(store, id);
    if (current?.id !== id) return "missing";
    const prev = await loadTags(store, id);
    if (prev?.source === "manual") return "manual";
    const upstream = await loadUpstreamTags(store, id, prev);
    if (doc.tagPromptVersion !== TAG_PROMPT_VERSION ||
        doc.inputFingerprint !== await tagInputFingerprint(current, upstream)) return "missing";
    await putJson(store, tagKey(id), doc);
    invalidateLibraryReads(store);
    return "saved";
  });
}
