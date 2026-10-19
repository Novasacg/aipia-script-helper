import {
  isOpenAIReasoningEffort,
  normalizeOpenAICompatBaseUrl,
  type AppConfig,
  type LlmProvider,
  type OpenAICompatFormat,
  type OpenAIReasoningEffort,
} from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import { ScopedSerialLock } from "./serial-lock.ts";

const KEY = "config:settings";

/** 一个可复用的大模型供应商 */
export interface LlmProviderConfig {
  id: string;
  name: string;
  provider: LlmProvider;
  baseUrl: string;
  apiKey: string;
  /** OpenAI 兼容调用格式;Anthropic 会忽略该字段 */
  openaiFormat: OpenAICompatFormat;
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
  openaiFormat: OpenAICompatFormat;
}

/** 需要调用大模型的任务 */
export type LlmTask = "annotate" | "analysis" | "aiStyle" | "moderate" | "structure" | "tag" | "clutter";
export const LLM_TASKS: LlmTask[] = [
  "annotate",
  "analysis",
  "aiStyle",
  "moderate",
  "structure",
  "tag",
  "clutter",
];
export const TASK_LABELS: Record<LlmTask, string> = {
  annotate: "台词标注",
  analysis: "剧本分析",
  aiStyle: "AI 写作判断",
  moderate: "上传审核",
  structure: "上传结构化",
  tag: "分类标签",
  clutter: "制作信息识别",
};
/**
 * 任务未单独指定时先跟随的另一任务(再回落默认预设)。
 * AI 写作判断原先与剧本分析共用模型；未单独分配时保持原行为,旧缓存照常命中。
 */
export const TASK_FALLBACK: Partial<Record<LlmTask, LlmTask>> = {
  aiStyle: "analysis",
  // 制作信息识别是和打标签同级的轻任务:未单独分配时跟随分类标签的模型
  clutter: "tag",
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
  openaiReasoningEffort: OpenAIReasoningEffort | null;
  annotationStarterChunkSize: number | null;
  annotationFollowupChunkSize: number | null;
  annotationPrefetchConcurrency: number | null;
  /** 上传文件是否做违禁审核;null/true = 开,false = 关 */
  moderateUploads: boolean | null;
  /** 书签导入是否开启;null/true = 开,false = 关 */
  bookmarkletImportEnabled: boolean | null;
  updatedAt: string | null;
}

type RawPreset = Partial<LlmPreset> & Partial<LegacyLlmPreset>;
type LegacyAnalysisTask = "score" | "aiProb" | "overview";

/** 持久化里可能残留旧字段(llm/analysisLlm)或旧版扁平 presets,读时迁移成供应商+模型 */
interface RawSettings extends Partial<Omit<AdminSettings, "providers" | "presets" | "assignments">> {
  providers?: Partial<LlmProviderConfig>[];
  presets?: RawPreset[];
  assignments?: Partial<Record<LlmTask | LegacyAnalysisTask, string | null>>;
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
  openaiReasoningEffort: null,
  annotationStarterChunkSize: null,
  annotationFollowupChunkSize: null,
  annotationPrefetchConcurrency: null,
  moderateUploads: null,
  bookmarkletImportEnabled: null,
  updatedAt: null,
};

function normalizeProviderType(value: unknown): LlmProvider {
  return value === "anthropic" ? "anthropic" : "openai";
}

function normalizeReasoningEffort(value: unknown): OpenAIReasoningEffort | null {
  return isOpenAIReasoningEffort(value) ? value : null;
}

function inferOpenAIFormat(baseUrl: string, value: unknown): OpenAICompatFormat {
  if (value === "gemini") return "gemini";
  if (value === "responses") return "responses";
  if (value === "chat") return "chat";
  try {
    const url = new URL(baseUrl);
    if (url.host === "sub2api.piaxi.fun" && url.pathname.includes("/v1beta")) return "gemini";
    if (url.host === "sub2api.piaxi.fun") return "responses";
  } catch {
    // Ignore; invalid URLs are handled by the admin routes.
  }
  return "chat";
}

function legacyProviderKey(
  p: Pick<LegacyLlmPreset, "provider" | "baseUrl" | "apiKey"> & { openaiFormat?: OpenAICompatFormat },
): string {
  return [p.provider, p.baseUrl.replace(/\/+$/, ""), p.apiKey, p.openaiFormat ?? inferOpenAIFormat(p.baseUrl, undefined)].join(
    "\n",
  );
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
  if (String(raw.provider ?? "") === "codex") return null;
  const provider = normalizeProviderType(raw.provider);
  const rawBaseUrl = String(raw.baseUrl ?? "");
  const openaiFormat = inferOpenAIFormat(rawBaseUrl, raw.openaiFormat);
  const baseUrl =
    provider === "openai" ? normalizeOpenAICompatBaseUrl(rawBaseUrl, openaiFormat) : rawBaseUrl.trim().replace(/\/+$/, "");
  const name = String(raw.name ?? "").trim() || providerDisplayName({ provider, baseUrl, name: "" });
  return {
    id,
    name,
    provider,
    baseUrl,
    apiKey: String(raw.apiKey ?? ""),
    openaiFormat,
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

  const addLegacyPreset = (legacy: LegacyLlmPreset): boolean => {
    if (String(legacy.provider) === "codex") return false;
    const normalized: LegacyLlmPreset = {
      ...legacy,
      provider: normalizeProviderType(legacy.provider),
      apiKey: String(legacy.apiKey ?? ""),
      model: String(legacy.model ?? "").trim(),
      name: String(legacy.name ?? "").trim(),
      id: String(legacy.id ?? "").trim(),
    };
    normalized.baseUrl =
      normalized.provider === "openai"
        ? normalizeOpenAICompatBaseUrl(legacy.baseUrl ?? "", inferOpenAIFormat(legacy.baseUrl ?? "", undefined))
        : String(legacy.baseUrl ?? "").trim().replace(/\/+$/, "");
    if (!normalized.id || !normalized.model) return false;
    const key = legacyProviderKey(normalized);
    const provider =
      providerByLegacyKey.get(key) ??
      addProvider({
        id: stableProviderId(key),
        name: providerDisplayName(normalized),
        provider: normalized.provider,
        baseUrl: normalized.baseUrl,
        apiKey: normalized.apiKey,
        openaiFormat: inferOpenAIFormat(normalized.baseUrl, undefined),
      });
    presets.push({
      id: normalized.id,
      name: normalized.name || normalized.model,
      providerId: provider.id,
      model: normalized.model,
    });
    return true;
  };

  for (const rawPreset of rawPresets) {
    const preset = sanitizePreset(rawPreset);
    if (preset) {
      presets.push(preset);
      continue;
    }
    if (rawPreset.provider && String(rawPreset.provider) !== "codex") {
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

  const validProviderIds = new Set(providers.map((p) => p.id));
  const validPresets = presets.filter((p) => validProviderIds.has(p.providerId));
  const rawAssignments = raw?.assignments ?? {};
  const analysisAssignment = Object.hasOwn(rawAssignments, "analysis")
    ? rawAssignments.analysis
    : rawAssignments.overview ?? rawAssignments.score ?? rawAssignments.aiProb;
  const assignments: AdminSettings["assignments"] = {};
  if (rawAssignments.annotate !== undefined) assignments.annotate = rawAssignments.annotate;
  if (analysisAssignment !== undefined) assignments.analysis = analysisAssignment;
  if (rawAssignments.moderate !== undefined) assignments.moderate = rawAssignments.moderate;
  if (rawAssignments.structure !== undefined) assignments.structure = rawAssignments.structure;
  if (rawAssignments.aiStyle !== undefined) assignments.aiStyle = rawAssignments.aiStyle;
  if (rawAssignments.tag !== undefined) assignments.tag = rawAssignments.tag;
  if (rawAssignments.clutter !== undefined) assignments.clutter = rawAssignments.clutter;

  const {
    providers: _legacyProviders,
    presets: _legacyPresets,
    assignments: _legacyAssignments,
    llm: _legacyLlm,
    analysisLlm: _legacyAnalysisLlm,
    ...currentFields
  } = raw ?? {};
  const s: AdminSettings = {
    ...EMPTY,
    ...currentFields,
    providers,
    presets: validPresets,
    assignments,
  };

  const validPresetIds = new Set(validPresets.map((p) => p.id));
  if (s.defaultPreset && !validPresetIds.has(s.defaultPreset)) s.defaultPreset = validPresets[0]?.id ?? null;
  for (const task of LLM_TASKS) {
    if (s.assignments[task] && !validPresetIds.has(s.assignments[task]!)) s.assignments[task] = null;
  }
  s.openaiReasoningEffort = normalizeReasoningEffort(s.openaiReasoningEffort);

  if (s.presets.length === 0 && (raw?.llm || raw?.analysisLlm)) {
    if (raw.llm) {
      const id = "legacy-default";
      if (addLegacyPreset({ id, name: "默认模型", ...raw.llm })) s.defaultPreset = id;
      else s.defaultPreset = null;
    }
    if (raw.analysisLlm) {
      const id = "legacy-analysis";
      if (addLegacyPreset({ id, name: "分析模型", ...raw.analysisLlm })) s.assignments.analysis = id;
    }
    s.providers = providers;
    s.presets = presets;
  }
  return s;
}

export async function getSettings(store: KVStore): Promise<AdminSettings> {
  return normalize(await getJson<RawSettings>(store, KEY));
}

export type SettingsPatch = Partial<Omit<AdminSettings, "updatedAt">>;

/**
 * KVStore 没有事务/CAS；同一进程内必须把 config:settings 的读改写放进同一临界区。
 * 多进程部署仍需要存储后端提供原子更新或分布式锁。
 */
const settingsLocks = new ScopedSerialLock<KVStore, "settings">();

async function withSettingsLock<T>(store: KVStore, operation: () => Promise<T>): Promise<T> {
  return settingsLocks.run(store, "settings", operation);
}

export async function updateSettings(
  store: KVStore,
  update: (current: AdminSettings) => SettingsPatch,
): Promise<AdminSettings> {
  return withSettingsLock(store, async () => {
    const current = await getSettings(store);
    const patch = update(current);
    const next: AdminSettings = { ...current, ...patch, updatedAt: new Date().toISOString() };
    await putJson(store, KEY, next);
    return next;
  });
}

/** 保存:在锁内并入补丁后落新结构,顺手抹掉已迁移的旧字段。 */
export async function saveSettings(
  store: KVStore,
  patch: SettingsPatch,
): Promise<AdminSettings> {
  return updateSettings(store, () => patch);
}

/** 只合并请求实际修改的任务，避免并发局部更新覆盖其他任务。 */
export async function saveAssignments(
  store: KVStore,
  patch: Partial<Record<LlmTask, string | null>>,
): Promise<AdminSettings> {
  return updateSettings(store, (current) => ({ assignments: { ...current.assignments, ...patch } }));
}

/* ── 配置解析 ── */

export const isUploadModerationOn = (s: AdminSettings): boolean => s.moderateUploads !== false;
export const isBookmarkletImportOn = (s: AdminSettings): boolean => s.bookmarkletImportEnabled !== false;

export function applyGlobalSettings(base: AppConfig, s: AdminSettings): AppConfig {
  const m: AppConfig = { ...base };
  if (s.defaultDailyLimit !== null) m.dailyAnnotateLimit = s.defaultDailyLimit;
  if (s.uploadLimit !== null) m.dailyUploadLimit = s.uploadLimit;
  if (s.analysisLimit !== null) m.dailyAnalysisLimit = s.analysisLimit;
  if (s.chunkSize !== null && s.chunkSize >= 1) m.chunkSize = s.chunkSize;
  if (s.openaiReasoningEffort) m.openaiReasoningEffort = s.openaiReasoningEffort;
  if (s.annotationStarterChunkSize !== null && s.annotationStarterChunkSize >= 1) {
    m.annotationStarterChunkSize = s.annotationStarterChunkSize;
  }
  if (s.annotationFollowupChunkSize !== null && s.annotationFollowupChunkSize >= 1) {
    m.annotationFollowupChunkSize = s.annotationFollowupChunkSize;
  }
  if (s.annotationPrefetchConcurrency !== null && s.annotationPrefetchConcurrency >= 1) {
    m.annotationPrefetchConcurrency = s.annotationPrefetchConcurrency;
  }
  return m;
}

/** 把一个模型条目映射到 AppConfig(provider/model/baseUrl/key) */
export function presetToConfig(base: AppConfig, p: ResolvedLlmPreset): AppConfig {
  const merged: AppConfig = { ...base, provider: p.provider, model: p.model };
  if (p.provider === "openai") {
    merged.openaiCompatBaseUrl = normalizeOpenAICompatBaseUrl(p.baseUrl, p.openaiFormat);
    merged.openaiCompatApiKey = p.apiKey;
    merged.openaiCompatFormat = p.openaiFormat;
  } else if (p.provider === "anthropic") {
    merged.anthropicBaseUrl = p.baseUrl.replace(/\/+$/, "");
    merged.anthropicApiKey = p.apiKey;
  }
  return merged;
}

/** 任务实际生效的预设:任务分配 → 默认预设 → null(回落 .env) */
export function resolvePreset(s: AdminSettings, task: LlmTask): ResolvedLlmPreset | null {
  const fallback = TASK_FALLBACK[task];
  const id = s.assignments[task] ?? (fallback ? s.assignments[fallback] : null) ?? s.defaultPreset;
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
    openaiFormat: provider.openaiFormat,
  };
}

/** 用已读取的设置快照纯解析任务配置，不修改 base 或 settings。 */
export function resolveTaskConfig(
  base: AppConfig,
  settings: AdminSettings,
  task: LlmTask,
): AppConfig {
  const withLimits = applyGlobalSettings(base, settings);
  const preset = resolvePreset(settings, task);
  return preset ? presetToConfig(withLimits, preset) : withLimits;
}

/** 某任务的生效配置:后台 limits + 任务预设;无预设则回落 .env。 */
export async function configForTask(
  store: KVStore,
  base: AppConfig,
  task: LlmTask,
): Promise<AppConfig> {
  return resolveTaskConfig(base, await getSettings(store), task);
}

/** 标注配置(兼容旧调用:app.ts /api/me 取每日上限) */
export async function effectiveConfig(store: KVStore, base: AppConfig): Promise<AppConfig> {
  return configForTask(store, base, "annotate");
}
