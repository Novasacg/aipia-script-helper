import {
  isOpenAIReasoningEffort,
  normalizeOpenAICompatBaseUrl,
  type AppConfig,
  type LlmProvider,
  type OpenAICompatFormat,
} from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import type { ProbeInput } from "./llm-probe.ts";
import {
  applyGlobalSettings,
  getSettings,
  LLM_TASKS,
  presetToConfig,
  saveAssignments,
  saveSettings,
  TASK_FALLBACK,
  TASK_LABELS,
  updateSettings,
  type AdminSettings,
  type LlmPreset,
  type LlmProviderConfig,
  type LlmTask,
  type SettingsPatch,
} from "./settings.ts";

export class AdminSettingsInputError extends Error {}

const newProviderId = (): string => `v-${crypto.randomUUID().slice(0, 8)}`;
const newPresetId = (): string => `m-${crypto.randomUUID().slice(0, 8)}`;
const maskKey = (key: string): string =>
  key.length > 8 ? `${key.slice(0, 5)}…${key.slice(-4)}` : key ? "已配置" : "";

export async function getAdminSettingsView(store: KVStore, config: AppConfig) {
  const settings = await getSettings(store);
  const providerById = new Map(settings.providers.map((provider) => [provider.id, provider]));
  return {
    providers: settings.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      openaiFormat: provider.openaiFormat,
      apiKeyMasked: maskKey(provider.apiKey),
      hasKey: Boolean(provider.apiKey),
      modelCount: settings.presets.filter((preset) => preset.providerId === provider.id).length,
    })),
    presets: settings.presets.map((preset) => {
      const provider = providerById.get(preset.providerId);
      return {
        id: preset.id,
        name: preset.name,
        providerId: preset.providerId,
        model: preset.model,
        providerName: provider?.name ?? "供应商已删除",
        provider: provider?.provider ?? null,
        openaiFormat: provider?.openaiFormat ?? "chat",
        hasKey: provider ? Boolean(provider.apiKey) : false,
      };
    }),
    defaultPreset: settings.defaultPreset,
    assignments: settings.assignments,
    tasks: LLM_TASKS.map((task) => ({ key: task, label: TASK_LABELS[task], ...(TASK_FALLBACK[task] ? { fallback: TASK_FALLBACK[task] } : {}) })),
    defaultDailyLimit: settings.defaultDailyLimit,
    uploadLimit: settings.uploadLimit,
    analysisLimit: settings.analysisLimit,
    chunkSize: settings.chunkSize,
    openaiReasoningEffort: settings.openaiReasoningEffort,
    annotationStarterChunkSize: settings.annotationStarterChunkSize,
    annotationFollowupChunkSize: settings.annotationFollowupChunkSize,
    annotationPrefetchConcurrency: settings.annotationPrefetchConcurrency,
    moderateUploads: settings.moderateUploads !== false,
    bookmarkletImportEnabled: settings.bookmarkletImportEnabled !== false,
    updatedAt: settings.updatedAt,
    envDefaults: {
      provider: config.provider,
      model: config.model,
      baseUrl: config.provider === "openai" ? config.openaiCompatBaseUrl : config.anthropicBaseUrl,
      openaiFormat: config.openaiCompatFormat,
      apiKeyMasked: maskKey(config.provider === "openai" ? config.openaiCompatApiKey : config.anthropicApiKey),
      dailyLimit: config.dailyAnnotateLimit,
      uploadLimit: config.dailyUploadLimit,
      analysisLimit: config.dailyAnalysisLimit,
      chunkSize: config.chunkSize,
      openaiReasoningEffort: config.openaiReasoningEffort,
      annotationStarterChunkSize: config.annotationStarterChunkSize,
      annotationFollowupChunkSize: config.annotationFollowupChunkSize,
      annotationPrefetchConcurrency: config.annotationPrefetchConcurrency,
    },
  };
}

export function parseAdminInteger(value: unknown, label: string, minimum = 0): number | null {
  if (value === null || value === undefined || value === "") return null;
  const number = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < minimum) {
    throw new AdminSettingsInputError(`${label}必须是${minimum === 0 ? "不小于 0" : "大于 0"}的整数`);
  }
  return number;
}

export async function patchGlobalSettings(store: KVStore, input: Record<string, unknown>): Promise<void> {
  const patch: SettingsPatch = {};
  if ("defaultDailyLimit" in input) patch.defaultDailyLimit = parseAdminInteger(input.defaultDailyLimit, "每日标注上限");
  if ("uploadLimit" in input) patch.uploadLimit = parseAdminInteger(input.uploadLimit, "每日文件导入上限");
  if ("analysisLimit" in input) patch.analysisLimit = parseAdminInteger(input.analysisLimit, "每日剧本分析上限");
  if ("chunkSize" in input) patch.chunkSize = parseAdminInteger(input.chunkSize, "每次请求台词行数", 1);
  if ("openaiReasoningEffort" in input) {
    const effort = input.openaiReasoningEffort;
    if (effort === null || effort === "") patch.openaiReasoningEffort = null;
    else if (isOpenAIReasoningEffort(effort)) patch.openaiReasoningEffort = effort;
    else throw new AdminSettingsInputError("思考强度必须为 low、medium、high、xhigh 或 max");
  }
  if ("annotationStarterChunkSize" in input) {
    patch.annotationStarterChunkSize = parseAdminInteger(input.annotationStarterChunkSize, "首组标注行数", 1);
  }
  if ("annotationFollowupChunkSize" in input) {
    patch.annotationFollowupChunkSize = parseAdminInteger(input.annotationFollowupChunkSize, "后续每组行数", 1);
  }
  if ("annotationPrefetchConcurrency" in input) {
    patch.annotationPrefetchConcurrency = parseAdminInteger(input.annotationPrefetchConcurrency, "预取并发数", 1);
  }
  if ("moderateUploads" in input) patch.moderateUploads = Boolean(input.moderateUploads);
  if ("bookmarkletImportEnabled" in input) {
    patch.bookmarkletImportEnabled = Boolean(input.bookmarkletImportEnabled);
  }
  await saveSettings(store, patch);
}

function providerProtocol(input: Record<string, unknown>): {
  provider: LlmProvider;
  openaiFormat: OpenAICompatFormat;
} {
  const value = String(input.provider ?? "").trim();
  const provider = value === "anthropic" ? "anthropic" : "openai";
  const openaiFormat =
    value === "openai-gemini" || input.openaiFormat === "gemini"
      ? "gemini"
      : value === "openai-responses" || input.openaiFormat === "responses"
        ? "responses"
        : "chat";
  return { provider, openaiFormat };
}

function hasExplicitOpenAIFormat(input: Record<string, unknown>): boolean {
  const provider = String(input.provider ?? "").trim();
  return Object.hasOwn(input, "openaiFormat")
    || provider === "openai-chat"
    || provider === "openai-gemini"
    || provider === "openai-responses";
}

function normalizedProviderInput(input: Record<string, unknown>): Omit<LlmProviderConfig, "apiKey"> & { apiKey: string } {
  const id = String(input.id ?? "").trim() || newProviderId();
  const name = String(input.name ?? "").trim();
  if (!name) throw new AdminSettingsInputError("请填写供应商名称");
  const { provider, openaiFormat } = providerProtocol(input);
  const rawBaseUrl = String(input.baseUrl ?? "");
  const baseUrl = provider === "openai"
    ? normalizeOpenAICompatBaseUrl(rawBaseUrl, openaiFormat)
    : rawBaseUrl.trim().replace(/\/+$/, "");
  if (provider === "openai" && !/^https?:\/\//.test(baseUrl)) {
    throw new AdminSettingsInputError("OpenAI 兼容协议必须填写 Base URL(http/https)");
  }
  if (baseUrl && !/^https?:\/\//.test(baseUrl)) {
    throw new AdminSettingsInputError("Base URL 必须以 http(s):// 开头");
  }
  return {
    id,
    name,
    provider,
    baseUrl,
    apiKey: String(input.apiKey ?? "").trim(),
    openaiFormat,
  };
}

export async function upsertAdminProvider(store: KVStore, input: Record<string, unknown>): Promise<string> {
  const candidate = normalizedProviderInput(input);
  await updateSettings(store, (settings) => {
    const existing = settings.providers.find((provider) => provider.id === candidate.id);
    const apiKey = candidate.apiKey || existing?.apiKey || "";
    if (!apiKey) throw new AdminSettingsInputError("请填写 API Key");
    const provider = { ...candidate, apiKey };
    const providers = [...settings.providers];
    const index = providers.findIndex((item) => item.id === provider.id);
    if (index >= 0) providers[index] = provider;
    else providers.push(provider);
    return { providers };
  });
  return candidate.id;
}

function prunePresetRefs(
  settings: AdminSettings,
  presets: LlmPreset[],
): Pick<AdminSettings, "assignments" | "defaultPreset"> {
  const ids = new Set(presets.map((preset) => preset.id));
  const assignments = { ...settings.assignments };
  for (const task of LLM_TASKS) {
    if (assignments[task] && !ids.has(assignments[task]!)) assignments[task] = null;
  }
  return {
    assignments,
    defaultPreset:
      settings.defaultPreset === null || ids.has(settings.defaultPreset)
        ? settings.defaultPreset
        : (presets[0]?.id ?? null),
  };
}

export async function deleteAdminProvider(store: KVStore, id: string): Promise<void> {
  await updateSettings(store, (settings) => {
    const providers = settings.providers.filter((provider) => provider.id !== id);
    const presets = settings.presets.filter((preset) => preset.providerId !== id);
    return { providers, presets, ...prunePresetRefs(settings, presets) };
  });
}

export async function upsertAdminPreset(store: KVStore, input: Record<string, unknown>): Promise<string> {
  const id = String(input.id ?? "").trim() || newPresetId();
  const providerId = String(input.providerId ?? "").trim();
  const model = String(input.model ?? "").trim();
  const name = String(input.name ?? "").trim() || model;
  if (!providerId) throw new AdminSettingsInputError("请选择供应商");
  if (!model) throw new AdminSettingsInputError("请填写模型 ID");
  await updateSettings(store, (settings) => {
    if (!settings.providers.some((provider) => provider.id === providerId)) {
      throw new AdminSettingsInputError("供应商不存在或已删除");
    }
    const preset: LlmPreset = { id, name, providerId, model };
    const presets = [...settings.presets];
    const index = presets.findIndex((item) => item.id === id);
    if (index >= 0) presets[index] = preset;
    else presets.push(preset);
    return { presets };
  });
  return id;
}

export async function deleteAdminPreset(store: KVStore, id: string): Promise<void> {
  await updateSettings(store, (settings) => {
    const presets = settings.presets.filter((preset) => preset.id !== id);
    return { presets, ...prunePresetRefs(settings, presets) };
  });
}

export async function setAdminDefaultPreset(store: KVStore, input: Record<string, unknown>): Promise<void> {
  await saveSettings(store, { defaultPreset: input.id ? String(input.id) : null });
}

export async function patchAdminAssignments(store: KVStore, input: Record<string, unknown>): Promise<void> {
  const assignments: Partial<Record<LlmTask, string | null>> = {};
  for (const task of LLM_TASKS) {
    if (task in input) assignments[task] = input[task] ? String(input[task]) : null;
  }
  await saveAssignments(store, assignments);
}

export async function resolveProviderProbeInput(
  store: KVStore,
  input: Record<string, unknown>,
): Promise<ProbeInput> {
  const { provider, openaiFormat: requestedFormat } = providerProtocol(input);
  const formatWasExplicit = hasExplicitOpenAIFormat(input);
  let openaiFormat = requestedFormat;
  let baseUrl = String(input.baseUrl ?? "").trim();
  let apiKey = String(input.apiKey ?? "").trim();
  const id = String(input.id ?? "").trim();
  if (id && (!apiKey || !baseUrl)) {
    const existing = (await getSettings(store)).providers.find((item) => item.id === id);
    if (existing) {
      if (!apiKey) apiKey = existing.apiKey;
      if (!baseUrl) baseUrl = existing.baseUrl;
      if (!formatWasExplicit) openaiFormat = existing.openaiFormat;
    }
  }
  return { provider, baseUrl, apiKey, openaiFormat };
}

export type PresetProbeResolution =
  | { ok: true; config: AppConfig }
  | { ok: false; message: string; status: 200 | 400 };

export async function resolvePresetProbeConfig(
  store: KVStore,
  base: AppConfig,
  input: Record<string, unknown>,
): Promise<PresetProbeResolution> {
  const id = String(input.id ?? "").trim();
  const settings = await getSettings(store);
  const preset = settings.presets.find((item) => item.id === id);
  const provider = preset && settings.providers.find((item) => item.id === preset.providerId);
  if (!preset || !provider) {
    return { ok: false, message: "模型不存在或供应商已删除", status: 400 };
  }
  if (!provider.apiKey) return { ok: false, message: "该供应商未配置 API Key", status: 200 };
  return {
    ok: true,
    config: presetToConfig(applyGlobalSettings(base, settings), {
      ...preset,
      providerName: provider.name,
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      openaiFormat: provider.openaiFormat,
    }),
  };
}
