import {
  clampTtsCandidates,
  isOpenAIReasoningEffort,
  inferOpenAICompatFormat,
  normalizeOpenAICompatBaseUrl,
  type AppConfig,
  type LlmProvider,
  type OpenAICompatFormat,
  type OpenAIReasoningEffort,
} from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { normalizeProviderUrl } from "./provider-url.ts";
import { readJsonRecord, putJson } from "../storage/types.ts";
import { ScopedSerialLock } from "./serial-lock.ts";
import { sanitizeVoiceLibrary, type LibraryVoice } from "./voice-library.ts";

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
  codexUltrafast?: boolean;
}

export interface ResolvedLlmPreset extends LlmPreset {
  providerName: string;
  provider: LlmProvider;
  baseUrl: string;
  apiKey: string;
  openaiFormat: OpenAICompatFormat;
}

/** 需要调用大模型的任务 */
export type LlmTask = "annotate" | "analysis" | "review" | "moderate" | "structure" | "tag" | "clutter" | "direct";
export const LLM_TASKS: LlmTask[] = [
  "annotate",
  "analysis",
  "review",
  "moderate",
  "structure",
  "tag",
  "clutter",
  "direct",
];
export const TASK_LABELS: Record<LlmTask, string> = {
  annotate: "台词标注",
  analysis: "剧本分析",
  review: "AI 率与剧本评分",
  moderate: "上传审核",
  structure: "上传结构化",
  tag: "分类标签",
  clutter: "制作信息识别",
  direct: "朗读导演",
};
/** 任务未单独指定时先跟随的另一任务(再回落默认预设)。 */
export const TASK_FALLBACK: Partial<Record<LlmTask, LlmTask>> = {
  // AI 率与剧本评分默认跟随剧本分析模型,后台也可单独指定更强的鉴评模型
  review: "analysis",
  // 制作信息识别是和打标签同级的轻任务:未单独分配时跟随分类标签的模型
  clutter: "tag",
  // 朗读导演和标注一样要通读整本:未单独分配时跟随台词标注的模型
  direct: "annotate",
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
  /** 实验:标注前先排整本强度曲线;null/false = 关 */
  annotationCurve: boolean | null;
  /** 上传文件是否做违禁审核;null/true = 开,false = 关 */
  moderateUploads: boolean | null;
  /** 书签导入是否开启;null/true = 开,false = 关 */
  bookmarkletImportEnabled: boolean | null;
  /** 示范朗读(Breeze TTS 2)总开关;null/true = 配齐密钥与声音即开,false = 关 */
  ttsEnabled: boolean | null;
  /** 以下 tts* 留空/null = 用 .env 的 BREEZE_API_KEY / BREEZE_TTS_VOICE_ID / BREEZE_TTS_MODEL / DAILY_TTS_LIMIT */
  ttsApiKey: string | null;
  ttsVoiceId: string | null;
  ttsModel: string | null;
  ttsDailyLimit: number | null;
  /** 每句合成几遍挑最稳的(1–3);null = 用 .env 的 TTS_CANDIDATES */
  ttsCandidates: number | null;
  /** 朗读导演:按场说戏代替标注里的 voice;null = 用 .env 的 TTS_DIRECTOR(默认开) */
  ttsDirector: boolean | null;
  /** 预设音色库(按男女分):玩家在阅读页给角色选声音;空 = 所有角色都用默认声音 */
  ttsVoiceLibrary: LibraryVoice[];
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
  /** 旧版「按性别×年龄段自动分配声音」的格子,已改为音色库,读时丢弃 */
  ttsVoiceSlots?: unknown;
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
  annotationCurve: null,
  moderateUploads: null,
  bookmarkletImportEnabled: null,
  ttsEnabled: null,
  ttsApiKey: null,
  ttsVoiceId: null,
  ttsModel: null,
  ttsDailyLimit: null,
  ttsCandidates: null,
  ttsDirector: null,
  ttsVoiceLibrary: [],
  updatedAt: null,
};

function normalizeProviderType(value: unknown): LlmProvider {
  return value === "anthropic" ? "anthropic" : "openai";
}

function normalizeReasoningEffort(value: unknown): OpenAIReasoningEffort | null {
  return isOpenAIReasoningEffort(value) ? value : null;
}

function legacyProviderKey(
  p: Pick<LegacyLlmPreset, "provider" | "baseUrl" | "apiKey"> & { openaiFormat?: OpenAICompatFormat },
): string {
  return [p.provider, p.baseUrl.replace(/\/+$/, ""), p.apiKey, p.openaiFormat ?? inferOpenAICompatFormat(p.baseUrl, undefined)].join(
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
  const openaiFormat = inferOpenAICompatFormat(rawBaseUrl, raw.openaiFormat);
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

export function canUseCodexUltrafast(provider: Pick<LlmProviderConfig, "provider" | "openaiFormat"> | undefined, model: string): boolean {
  return provider?.provider === "openai" && provider.openaiFormat !== "gemini" && /(?:^|[/:_-])(?:gpt|codex)(?:$|[/:_.-])/i.test(model);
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
    codexUltrafast: raw.codexUltrafast === true,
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
        ? normalizeOpenAICompatBaseUrl(legacy.baseUrl ?? "", inferOpenAICompatFormat(legacy.baseUrl ?? "", undefined))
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
        openaiFormat: inferOpenAICompatFormat(normalized.baseUrl, undefined),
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
  if (rawAssignments.review !== undefined) assignments.review = rawAssignments.review;
  if (rawAssignments.moderate !== undefined) assignments.moderate = rawAssignments.moderate;
  if (rawAssignments.structure !== undefined) assignments.structure = rawAssignments.structure;
  if (rawAssignments.tag !== undefined) assignments.tag = rawAssignments.tag;
  if (rawAssignments.clutter !== undefined) assignments.clutter = rawAssignments.clutter;
  if (rawAssignments.direct !== undefined) assignments.direct = rawAssignments.direct;

  const {
    providers: _legacyProviders,
    presets: _legacyPresets,
    assignments: _legacyAssignments,
    llm: _legacyLlm,
    analysisLlm: _legacyAnalysisLlm,
    ttsVoiceSlots: _legacyVoiceSlots,
    ...currentFields
  } = raw ?? {};
  const s: AdminSettings = {
    ...EMPTY,
    ...currentFields,
    providers,
    presets: validPresets,
    assignments,
    ttsVoiceLibrary: sanitizeVoiceLibrary(raw?.ttsVoiceLibrary),
  };

  const validPresetIds = new Set(validPresets.map((p) => p.id));
  if (s.defaultPreset && !validPresetIds.has(s.defaultPreset)) s.defaultPreset = validPresets[0]?.id ?? null;
  for (const task of LLM_TASKS) {
    if (s.assignments[task] && !validPresetIds.has(s.assignments[task]!)) s.assignments[task] = null;
  }
  s.openaiReasoningEffort = normalizeReasoningEffort(s.openaiReasoningEffort);
  s.annotationCurve = typeof s.annotationCurve === "boolean" ? s.annotationCurve : null;
  s.ttsDirector = typeof s.ttsDirector === "boolean" ? s.ttsDirector : null;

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

const normalizedSettingsMemo = new WeakMap<KVStore, { raw: string | null; settings: AdminSettings }>();

export async function getSettings(store: KVStore): Promise<AdminSettings> {
  const rawStr = await store.get(KEY);
  const hit = normalizedSettingsMemo.get(store);
  if (hit && hit.raw === rawStr) return hit.settings;
  if (rawStr === null) {
    const empty = normalize(null);
    normalizedSettingsMemo.set(store, { raw: null, settings: empty });
    return empty;
  }
  const raw = await readJsonRecord<RawSettings>(store, KEY, (r) =>
    [r.providers, r.presets].every((list) => list == null || (Array.isArray(list) &&
      list.every((entry) => entry && typeof entry === "object" && !Array.isArray(entry)))) &&
    (r.assignments == null || (typeof r.assignments === "object" && !Array.isArray(r.assignments))) &&
    [r.defaultDailyLimit, r.uploadLimit, r.analysisLimit, r.ttsDailyLimit].every(
      (n) => n == null || (Number.isSafeInteger(n) && n >= 0),
    ),
  );
  const settings = normalize(raw);
  normalizedSettingsMemo.set(store, { raw: rawStr, settings });
  return settings;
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
  if (s.annotationCurve !== null) m.annotationCurve = s.annotationCurve;
  return m;
}

/** 示范朗读的生效配置:后台填了的项盖过 .env,留空回落;后台关掉开关 = 当作没配密钥 */
export function resolveTtsConfig(base: AppConfig, s: AdminSettings): AppConfig {
  const m: AppConfig = { ...base };
  if (s.ttsApiKey) m.breezeApiKey = s.ttsApiKey;
  if (s.ttsVoiceId) m.ttsVoiceId = s.ttsVoiceId;
  if (s.ttsModel) m.ttsModel = s.ttsModel;
  if (s.ttsDailyLimit !== null) m.dailyTtsLimit = s.ttsDailyLimit;
  if (s.ttsCandidates !== null) m.ttsCandidates = clampTtsCandidates(s.ttsCandidates);
  if (s.ttsDirector !== null) m.ttsDirector = s.ttsDirector;
  m.ttsVoiceLibrary = s.ttsVoiceLibrary;
  if (s.ttsEnabled === false) m.breezeApiKey = "";
  return m;
}

/** 把一个模型条目映射到 AppConfig(provider/model/baseUrl/key) */
export function presetToConfig(base: AppConfig, p: ResolvedLlmPreset): AppConfig {
  const merged: AppConfig = { ...base, provider: p.provider, model: p.model };
  merged.codexUltrafast = p.codexUltrafast === true && canUseCodexUltrafast(p, p.model);
  const { baseUrl } = normalizeProviderUrl(p.provider, p.openaiFormat, p.baseUrl);
  if (p.provider === "openai") {
    merged.openaiCompatBaseUrl = baseUrl;
    merged.openaiCompatApiKey = p.apiKey;
    merged.openaiCompatFormat = p.openaiFormat;
  } else if (p.provider === "anthropic") {
    merged.anthropicBaseUrl = baseUrl;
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
