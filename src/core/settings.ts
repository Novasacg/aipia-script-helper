import type { AppConfig, LlmProvider } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";

const KEY = "config:settings";

/** 一个可复用的大模型预设；Codex 预设不需要地址和 Key */
export interface LlmPreset {
  id: string;
  name: string;
  provider: LlmProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** 需要调用大模型的 6 类任务 */
export type LlmTask = "annotate" | "score" | "aiProb" | "overview" | "moderate" | "structure";
export const LLM_TASKS: LlmTask[] = [
  "annotate",
  "score",
  "aiProb",
  "overview",
  "moderate",
  "structure",
];
export const TASK_LABELS: Record<LlmTask, string> = {
  annotate: "台词标注",
  score: "剧本评分",
  aiProb: "AI 率",
  overview: "剧本简介",
  moderate: "上传审核",
  structure: "上传结构化",
};

/** 旧结构字段类型(仅用于读时迁移) */
export interface LlmOverride {
  provider: LlmProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface AdminSettings {
  /** 模型预设池 */
  presets: LlmPreset[];
  /** 默认预设 id;任务未单独指定时用它,再为空则回落 .env */
  defaultPreset: string | null;
  /** 任务 → 预设 id;缺省/为空 = 用 defaultPreset */
  assignments: Partial<Record<LlmTask, string | null>>;
  /** 用户未单独设置时的每日标注上限;null = 用 .env */
  defaultDailyLimit: number | null;
  uploadLimit: number | null;
  analysisLimit: number | null;
  chunkSize: number | null;
  /** 上传文件是否做违禁审核;null/true = 开,false = 关 */
  moderateUploads: boolean | null;
  updatedAt: string | null;
}

/** 持久化里可能残留旧字段(llm/analysisLlm),读时迁移成预设 */
interface RawSettings extends Partial<AdminSettings> {
  llm?: LlmOverride | null;
  analysisLlm?: LlmOverride | null;
}

const EMPTY: AdminSettings = {
  presets: [],
  defaultPreset: null,
  assignments: {},
  defaultDailyLimit: null,
  uploadLimit: null,
  analysisLimit: null,
  chunkSize: null,
  moderateUploads: null,
  updatedAt: null,
};

export const newPresetId = (): string => `p-${crypto.randomUUID().slice(0, 8)}`;

/** 把旧的 llm/analysisLlm 迁成预设池(内存层,首次保存即落新结构) */
function normalize(raw: RawSettings | null): AdminSettings {
  const s: AdminSettings = {
    ...EMPTY,
    ...raw,
    presets: raw?.presets ?? [],
    assignments: { ...(raw?.assignments ?? {}) },
  };
  if (s.presets.length === 0 && (raw?.llm || raw?.analysisLlm)) {
    if (raw.llm) {
      const id = "legacy-default";
      s.presets.push({ id, name: "默认模型", ...raw.llm });
      s.defaultPreset = id;
    }
    if (raw.analysisLlm) {
      const id = "legacy-analysis";
      s.presets.push({ id, name: "分析模型", ...raw.analysisLlm });
      s.assignments.score = id;
      s.assignments.aiProb = id;
      s.assignments.overview = id;
    }
  }
  return s;
}

export async function getSettings(store: KVStore): Promise<AdminSettings> {
  return normalize(await getJson<RawSettings>(store, KEY));
}

/** 保存:并入补丁后落新结构,顺手抹掉已迁移的旧字段 */
export async function saveSettings(
  store: KVStore,
  patch: Partial<Omit<AdminSettings, "updatedAt">>,
): Promise<AdminSettings> {
  const current = await getSettings(store);
  const next: AdminSettings = { ...current, ...patch, updatedAt: new Date().toISOString() };
  await putJson(store, KEY, next);
  return next;
}

/* ── 预设增删改(管理后台用) ── */

export async function upsertPreset(store: KVStore, preset: LlmPreset): Promise<AdminSettings> {
  const s = await getSettings(store);
  const idx = s.presets.findIndex((p) => p.id === preset.id);
  const presets = [...s.presets];
  if (idx >= 0) presets[idx] = preset;
  else presets.push(preset);
  return saveSettings(store, { presets, defaultPreset: s.defaultPreset ?? preset.id });
}

export async function deletePreset(store: KVStore, id: string): Promise<AdminSettings> {
  const s = await getSettings(store);
  const presets = s.presets.filter((p) => p.id !== id);
  const assignments = { ...s.assignments };
  for (const t of LLM_TASKS) if (assignments[t] === id) assignments[t] = null;
  const defaultPreset = s.defaultPreset === id ? (presets[0]?.id ?? null) : s.defaultPreset;
  return saveSettings(store, { presets, assignments, defaultPreset });
}

/* ── 配置解析 ── */

export const isUploadModerationOn = (s: AdminSettings): boolean => s.moderateUploads !== false;

function applyLimits(base: AppConfig, s: AdminSettings): AppConfig {
  const m: AppConfig = { ...base };
  if (s.defaultDailyLimit !== null) m.dailyAnnotateLimit = s.defaultDailyLimit;
  if (s.uploadLimit !== null) m.dailyUploadLimit = s.uploadLimit;
  if (s.analysisLimit !== null) m.dailyAnalysisLimit = s.analysisLimit;
  if (s.chunkSize !== null && s.chunkSize >= 1) m.chunkSize = s.chunkSize;
  return m;
}

/** 把一个预设映射到 AppConfig(provider/model/baseUrl/key) */
export function presetToConfig(base: AppConfig, p: LlmPreset): AppConfig {
  const merged: AppConfig = { ...base, provider: p.provider, model: p.model };
  if (p.provider === "openai") {
    merged.openaiCompatBaseUrl = p.baseUrl.replace(/\/+$/, "");
    merged.openaiCompatApiKey = p.apiKey;
  } else if (p.provider === "anthropic") {
    merged.anthropicBaseUrl = p.baseUrl.replace(/\/+$/, "");
    merged.anthropicApiKey = p.apiKey;
  }
  return merged;
}

/** 任务实际生效的预设:任务分配 → 默认预设 → null(回落 .env) */
export function resolvePreset(s: AdminSettings, task: LlmTask): LlmPreset | null {
  const id = s.assignments[task] ?? s.defaultPreset;
  return s.presets.find((p) => p.id === id) ?? null;
}

/** 某任务的生效配置:limits(.env 覆盖) + 选中预设;无预设则用 .env */
export async function configForTask(
  store: KVStore,
  base: AppConfig,
  task: LlmTask,
): Promise<AppConfig> {
  const s = await getSettings(store);
  const withLimits = applyLimits(base, s);
  const preset = resolvePreset(s, task);
  return preset ? presetToConfig(withLimits, preset) : withLimits;
}

/** 标注配置(兼容旧调用:app.ts /api/me 取每日上限) */
export async function effectiveConfig(store: KVStore, base: AppConfig): Promise<AppConfig> {
  return configForTask(store, base, "annotate");
}

export const maskKey = (key: string) =>
  key.length > 8 ? `${key.slice(0, 5)}…${key.slice(-4)}` : key ? "已配置" : "";
