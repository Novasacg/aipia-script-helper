import type { AppConfig, LlmProvider } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";

const KEY = "config:settings";

/** 一个可复用的大模型供应商；Codex 供应商不需要地址和 Key */
export interface LlmProviderConfig {
  id: string;
  name: string;
  provider: LlmProvider;
  baseUrl: string;
  apiKey: string;
}

/** 一个可分配给任务的模型条目；供应商信息由 providerId 复用 */
export interface LlmPreset {
  id: string;
  name: string;
  providerId: string;
  model: string;
}

export interface ResolvedLlmPreset extends LlmPreset {
  providerName: string;
  provider: LlmProvider;
  baseUrl: string;
  apiKey: string;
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

interface LegacyLlmPreset extends LlmOverride {
  id: string;
  name: string;
}

export interface AdminSettings {
  /** 供应商池 */
  providers: LlmProviderConfig[];
  /** 模型条目池 */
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

type RawPreset = Partial<LlmPreset> & Partial<LegacyLlmPreset>;

/** 持久化里可能残留旧字段(llm/analysisLlm)或旧版扁平 presets,读时迁移成供应商+模型 */
interface RawSettings extends Partial<Omit<AdminSettings, "providers" | "presets">> {
  providers?: Partial<LlmProviderConfig>[];
  presets?: RawPreset[];
  llm?: LlmOverride | null;
  analysisLlm?: LlmOverride | null;
}

const EMPTY: AdminSettings = {
  providers: [],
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

export const newProviderId = (): string => `v-${crypto.randomUUID().slice(0, 8)}`;
export const newPresetId = (): string => `m-${crypto.randomUUID().slice(0, 8)}`;

function normalizeProviderType(value: unknown): LlmProvider {
  return value === "anthropic" ? "anthropic" : value === "codex" ? "codex" : "openai";
}

function legacyProviderKey(p: Pick<LegacyLlmPreset, "provider" | "baseUrl" | "apiKey">): string {
  return [p.provider, p.baseUrl.replace(/\/+$/, ""), p.apiKey].join("\n");
}

function stableProviderId(key: string): string {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `v-${(hash >>> 0).toString(36)}`;
}

function providerDisplayName(p: Pick<LegacyLlmPreset, "provider" | "baseUrl" | "name">): string {
  if (p.provider === "codex") return "Codex 订阅";
  if (p.provider === "anthropic") return p.baseUrl ? `Anthropic · ${hostOf(p.baseUrl)}` : "Anthropic";
  return hostOf(p.baseUrl) || p.name || "OpenAI 兼容";
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).host.replace(/^api\./, "");
  } catch {
    return raw.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }
}

function sanitizeProvider(raw: Partial<LlmProviderConfig>): LlmProviderConfig | null {
  const id = String(raw.id ?? "").trim();
  if (!id) return null;
  const provider = normalizeProviderType(raw.provider);
  const name = String(raw.name ?? "").trim() || providerDisplayName({ provider, baseUrl: String(raw.baseUrl ?? ""), name: "" });
  return {
    id,
    name,
    provider,
    baseUrl: provider === "codex" ? "" : String(raw.baseUrl ?? "").trim().replace(/\/+$/, ""),
    apiKey: provider === "codex" ? "" : String(raw.apiKey ?? ""),
  };
}

function sanitizePreset(raw: Partial<LlmPreset>): LlmPreset | null {
  const id = String(raw.id ?? "").trim();
  const providerId = String(raw.providerId ?? "").trim();
  const model = String(raw.model ?? "").trim();
  if (!id || !providerId || !model) return null;
  return {
    id,
    name: String(raw.name ?? "").trim() || model,
    providerId,
    model,
  };
}

/** 把旧的 llm/analysisLlm 迁成预设池(内存层,首次保存即落新结构) */
function normalize(raw: RawSettings | null): AdminSettings {
  const rawPresets = Array.isArray(raw?.presets) ? raw.presets : [];
  const providers: LlmProviderConfig[] = [];
  const presets: LlmPreset[] = [];
  const providerById = new Map<string, LlmProviderConfig>();
  const providerByLegacyKey = new Map<string, LlmProviderConfig>();

  const addProvider = (provider: LlmProviderConfig): LlmProviderConfig => {
    const existing = providerById.get(provider.id);
    if (existing) return existing;
    providers.push(provider);
    providerById.set(provider.id, provider);
    providerByLegacyKey.set(legacyProviderKey(provider), provider);
    return provider;
  };

  for (const rawProvider of raw?.providers ?? []) {
    const provider = sanitizeProvider(rawProvider);
    if (provider) addProvider(provider);
  }

  const addLegacyPreset = (legacy: LegacyLlmPreset) => {
    const normalized: LegacyLlmPreset = {
      ...legacy,
      provider: normalizeProviderType(legacy.provider),
      baseUrl: legacy.provider === "codex" ? "" : String(legacy.baseUrl ?? "").trim().replace(/\/+$/, ""),
      apiKey: legacy.provider === "codex" ? "" : String(legacy.apiKey ?? ""),
      model: String(legacy.model ?? "").trim(),
      name: String(legacy.name ?? "").trim(),
      id: String(legacy.id ?? "").trim(),
    };
    if (!normalized.id || !normalized.model) return;
    const key = legacyProviderKey(normalized);
    const provider =
      providerByLegacyKey.get(key) ??
      addProvider({
        id: stableProviderId(key),
        name: providerDisplayName(normalized),
        provider: normalized.provider,
        baseUrl: normalized.baseUrl,
        apiKey: normalized.apiKey,
      });
    presets.push({
      id: normalized.id,
      name: normalized.name || normalized.model,
      providerId: provider.id,
      model: normalized.model,
    });
  };

  for (const rawPreset of rawPresets) {
    const preset = sanitizePreset(rawPreset);
    if (preset) {
      presets.push(preset);
      continue;
    }
    if (rawPreset.provider) {
      addLegacyPreset({
        id: String(rawPreset.id ?? "").trim(),
        name: String(rawPreset.name ?? "").trim(),
        provider: normalizeProviderType(rawPreset.provider),
        baseUrl: String(rawPreset.baseUrl ?? ""),
        apiKey: String(rawPreset.apiKey ?? ""),
        model: String(rawPreset.model ?? ""),
      });
    }
  }

  const s: AdminSettings = {
    ...EMPTY,
    ...raw,
    providers,
    presets,
    assignments: { ...(raw?.assignments ?? {}) },
  };

  if (s.presets.length === 0 && (raw?.llm || raw?.analysisLlm)) {
    if (raw.llm) {
      const id = "legacy-default";
      addLegacyPreset({ id, name: "默认模型", ...raw.llm });
      s.defaultPreset = id;
    }
    if (raw.analysisLlm) {
      const id = "legacy-analysis";
      addLegacyPreset({ id, name: "分析模型", ...raw.analysisLlm });
      s.assignments.score = id;
      s.assignments.aiProb = id;
      s.assignments.overview = id;
    }
    s.providers = providers;
    s.presets = presets;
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

/* ── 供应商 / 模型增删改(管理后台用) ── */

export async function upsertProvider(
  store: KVStore,
  provider: LlmProviderConfig,
): Promise<AdminSettings> {
  const s = await getSettings(store);
  const idx = s.providers.findIndex((p) => p.id === provider.id);
  const providers = [...s.providers];
  if (idx >= 0) providers[idx] = provider;
  else providers.push(provider);
  return saveSettings(store, { providers });
}

function prunePresetRefs(
  s: AdminSettings,
  presets: LlmPreset[],
): Pick<AdminSettings, "assignments" | "defaultPreset"> {
  const ids = new Set(presets.map((p) => p.id));
  const assignments = { ...s.assignments };
  for (const t of LLM_TASKS) {
    if (assignments[t] && !ids.has(assignments[t])) assignments[t] = null;
  }
  const defaultPreset = s.defaultPreset && ids.has(s.defaultPreset) ? s.defaultPreset : (presets[0]?.id ?? null);
  return { assignments, defaultPreset };
}

export async function deleteProvider(store: KVStore, id: string): Promise<AdminSettings> {
  const s = await getSettings(store);
  const providers = s.providers.filter((p) => p.id !== id);
  const presets = s.presets.filter((p) => p.providerId !== id);
  return saveSettings(store, { providers, presets, ...prunePresetRefs(s, presets) });
}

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
  return saveSettings(store, { presets, ...prunePresetRefs(s, presets) });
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

/** 把一个模型条目映射到 AppConfig(provider/model/baseUrl/key) */
export function presetToConfig(base: AppConfig, p: ResolvedLlmPreset): AppConfig {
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
export function resolvePreset(s: AdminSettings, task: LlmTask): ResolvedLlmPreset | null {
  const id = s.assignments[task] ?? s.defaultPreset;
  const preset = s.presets.find((p) => p.id === id);
  if (!preset) return null;
  const provider = s.providers.find((p) => p.id === preset.providerId);
  if (!provider) return null;
  return {
    ...preset,
    providerName: provider.name,
    provider: provider.provider,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
  };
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
