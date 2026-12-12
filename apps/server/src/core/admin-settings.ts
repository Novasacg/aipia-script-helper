import {
  isOpenAIReasoningEffort,
  MAX_TTS_CANDIDATES,
  inferOpenAICompatFormat,
  type AppConfig,
  type LlmProvider,
  type OpenAICompatFormat,
} from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { normalizeProviderUrl } from "./provider-url.ts";
import type { ProbeInput } from "./llm-probe.ts";
import {
  applyGlobalSettings,
  canUseCodexUltrafast,
  getSettings,
  LLM_TASKS,
  presetToConfig,
  resolveTtsConfig,
  saveSettings,
  TASK_FALLBACK,
  TASK_LABELS,
  updateSettings,
  type AdminSettings,
  type LlmPreset,
  type LlmProviderConfig,
  type SettingsPatch,
} from "./settings.ts";
import { cachedVoiceInfo, ttsEnabled } from "./tts.ts";
import {
  VOICE_ID_RE,
  clipVoiceText,
  fallbackVoiceId,
  isVoiceGender,
  MAX_LIBRARY_VOICES,
  MAX_VOICE_NAME_CHARS,
  MAX_VOICE_NOTE_CHARS,
  type LibraryVoice,
} from "./voice-library.ts";

export class AdminSettingsInputError extends Error {}

const newProviderId = (): string => `v-${crypto.randomUUID().slice(0, 8)}`;
const newPresetId = (): string => `m-${crypto.randomUUID().slice(0, 8)}`;
const maskKey = (key: string): string =>
  key.length > 12 ? `${key.slice(0, 4)}…${key.slice(-3)}` : key ? "已配置" : "";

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
      hasKey: !!provider.apiKey,
      modelCount: settings.presets.filter((preset) => preset.providerId === provider.id).length,
    })),
    presets: settings.presets.map((preset) => {
      const provider = providerById.get(preset.providerId);
      return {
        id: preset.id,
        name: preset.name,
        providerId: preset.providerId,
        model: preset.model,
        codexUltrafast: preset.codexUltrafast === true && canUseCodexUltrafast(provider, preset.model),
        providerName: provider?.name ?? "供应商已删除",
        provider: provider?.provider ?? null,
        openaiFormat: provider?.openaiFormat ?? "chat",
        hasKey: provider ? !!provider.apiKey : false,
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
    annotationCurve: settings.annotationCurve === true,
    moderateUploads: settings.moderateUploads !== false,
    bookmarkletImportEnabled: settings.bookmarkletImportEnabled !== false,
    tts: {
      enabled: settings.ttsEnabled !== false,
      apiKeyMasked: maskKey(settings.ttsApiKey ?? ""),
      hasKey: !!settings.ttsApiKey,
      voiceId: settings.ttsVoiceId,
      model: settings.ttsModel,
      dailyLimit: settings.ttsDailyLimit,
      candidates: settings.ttsCandidates,
      /** 朗读导演此刻是否生效(后台没设过就按 .env) */
      director: settings.ttsDirector ?? config.ttsDirector,
      voiceLibrary: settings.ttsVoiceLibrary.map(({ previewUrl, ...voice }) => ({ ...voice, hasSample: !!previewUrl })),
      /** 后台 + .env 合并后,用户端此刻能不能用 */
      active: ttsEnabled(resolveTtsConfig(config, settings)),
      env: {
        apiKeyMasked: maskKey(config.breezeApiKey),
        hasKey: !!config.breezeApiKey,
        voiceId: config.ttsVoiceId,
        model: config.ttsModel,
        dailyLimit: config.dailyTtsLimit,
        candidates: config.ttsCandidates,
        director: config.ttsDirector,
      },
    },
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

/** 兼容历史数字等标量输入，避免把对象误认成有效用户名、模型名或密钥。 */
export function adminText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  throw new AdminSettingsInputError("文本字段不能是对象或数组");
}

export function parseAdminBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new AdminSettingsInputError(`${label}须为布尔值`);
  return value;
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
  if ("annotationCurve" in input) patch.annotationCurve = parseAdminBoolean(input.annotationCurve, "annotationCurve");
  if ("moderateUploads" in input) patch.moderateUploads = parseAdminBoolean(input.moderateUploads, "moderateUploads");
  if ("bookmarkletImportEnabled" in input) {
    patch.bookmarkletImportEnabled = parseAdminBoolean(input.bookmarkletImportEnabled, "bookmarkletImportEnabled");
  }
  await saveSettings(store, patch);
}

/* ── 示范朗读(Breeze TTS 2) ── */

/** API Key 进请求头:不能有空白、换行等控制字符 */
const TTS_KEY_RE = /^[\x21-\x7e]{8,512}$/;

function parseTtsId(value: unknown, label: string): string | null {
  const text = adminText(value).trim();
  if (!text) return null;
  if (!VOICE_ID_RE.test(text)) throw new AdminSettingsInputError(`${label}只能包含字母、数字、点、下划线和短横线`);
  return text;
}

function parseTtsKey(value: unknown): string | null {
  const text = adminText(value).trim();
  if (!text) return null;
  if (!TTS_KEY_RE.test(text)) throw new AdminSettingsInputError("API Key 格式不对(不能含空格或中文)");
  return text;
}

/** 后台提交的音色库:顺序即玩家看到的顺序;样音地址不收前端的,由服务端从声音库缓存或原条目里查 */
function parseVoiceLibrary(
  value: unknown,
  current: readonly LibraryVoice[],
  previews: ReadonlyMap<string, { previewUrl: string | null }>,
): LibraryVoice[] {
  if (!Array.isArray(value)) throw new AdminSettingsInputError("音色库格式不对");
  if (value.length > MAX_LIBRARY_VOICES) throw new AdminSettingsInputError(`音色库最多放 ${MAX_LIBRARY_VOICES} 个声音`);
  const known = new Map(current.map((voice) => [voice.voiceId, voice.previewUrl]));
  const seen = new Set<string>();
  const out: LibraryVoice[] = [];
  for (const item of value) {
    const input = item && typeof item === "object" ? item as Record<string, unknown> : {};
    const voiceId = parseTtsId(input.voiceId, "声音 ID");
    if (!voiceId) throw new AdminSettingsInputError("音色库里有声音缺少声音 ID");
    if (seen.has(voiceId)) continue;
    seen.add(voiceId);
    if (!isVoiceGender(input.gender)) throw new AdminSettingsInputError(`声音 ${voiceId} 要选男声或女声`);
    out.push({
      voiceId,
      name: clipVoiceText(input.name, MAX_VOICE_NAME_CHARS) || voiceId,
      gender: input.gender,
      note: clipVoiceText(input.note, MAX_VOICE_NOTE_CHARS),
      previewUrl: previews.get(voiceId)?.previewUrl ?? known.get(voiceId) ?? null,
    });
  }
  return out;
}

/** 操作日志用:音色库变了什么(只写个数,不逐个列名字) */
function describeLibraryChange(before: readonly LibraryVoice[], after: readonly LibraryVoice[]): string | null {
  const old = new Map(before.map((voice) => [voice.voiceId, voice]));
  const added = after.filter((voice) => !old.has(voice.voiceId)).length;
  const kept = new Set(after.map((voice) => voice.voiceId));
  const removed = before.filter((voice) => !kept.has(voice.voiceId)).length;
  const edited = after.filter((voice) => {
    const prev = old.get(voice.voiceId);
    return prev && (prev.name !== voice.name || prev.gender !== voice.gender || prev.note !== voice.note);
  }).length;
  const reordered = !added && !removed && after.some((voice, i) => before[i]?.voiceId !== voice.voiceId);
  const parts = [
    added ? `新增 ${added}` : "",
    removed ? `移除 ${removed}` : "",
    edited ? `修改 ${edited}` : "",
    reordered ? "调整顺序" : "",
  ].filter(Boolean);
  if (!parts.length) return null;
  const male = after.filter((voice) => voice.gender === "male").length;
  return `音色库 → 男声 ${male} 个、女声 ${after.length - male} 个(${parts.join("、")})`;
}

/**
 * 保存示范朗读设置。API Key 留空 = 沿用原 Key,`clearApiKey` = 删掉后台 Key 回落 .env。
 * 返回实际变动的项(给操作日志用,绝不含 Key 本身)。
 */
export async function patchTtsSettings(store: KVStore, input: Record<string, unknown>, defaultKey = ""): Promise<string[]> {
  const changes: string[] = [];
  // 查样音地址要读存储,不能放进下面同步的读改写里
  const probeKey = input.clearApiKey === true ? defaultKey : parseTtsKey(input.apiKey) ?? (await getSettings(store)).ttsApiKey ?? defaultKey;
  const previews = "voiceLibrary" in input ? await cachedVoiceInfo(store, probeKey) : new Map();
  await updateSettings(store, (current) => {
    const patch: SettingsPatch = {};
    if ("enabled" in input) {
      const enabled = parseAdminBoolean(input.enabled, "enabled");
      if (enabled !== (current.ttsEnabled !== false)) changes.push(enabled ? "开启" : "关闭");
      patch.ttsEnabled = enabled;
    }
    if ("clearApiKey" in input && parseAdminBoolean(input.clearApiKey, "clearApiKey")) {
      if (current.ttsApiKey) changes.push("清除后台 API Key");
      patch.ttsApiKey = null;
    } else {
      const apiKey = parseTtsKey(input.apiKey);
      if (apiKey) {
        if (apiKey !== current.ttsApiKey) changes.push("更换 API Key");
        patch.ttsApiKey = apiKey;
      }
    }
    if ("voiceId" in input) {
      patch.ttsVoiceId = parseTtsId(input.voiceId, "声音 ID");
      if (patch.ttsVoiceId !== current.ttsVoiceId) changes.push(`声音 → ${patch.ttsVoiceId ?? "服务器默认"}`);
    }
    if ("model" in input) {
      patch.ttsModel = parseTtsId(input.model, "模型 ID");
      if (patch.ttsModel !== current.ttsModel) changes.push(`模型 → ${patch.ttsModel ?? "服务器默认"}`);
    }
    const previousKey = current.ttsApiKey ?? defaultKey;
    const nextKey = patch.ttsApiKey === undefined ? previousKey : patch.ttsApiKey ?? defaultKey;
    const library = previousKey === nextKey ? current.ttsVoiceLibrary : current.ttsVoiceLibrary.map(v => ({ ...v, previewUrl: null }));
    if (previousKey !== nextKey) patch.ttsVoiceLibrary = library;
    if ("voiceLibrary" in input) {
      patch.ttsVoiceLibrary = parseVoiceLibrary(input.voiceLibrary, library, nextKey === probeKey ? previews : new Map());
      const change = describeLibraryChange(current.ttsVoiceLibrary, patch.ttsVoiceLibrary);
      if (change) changes.push(change);
    }
    if ("candidates" in input) {
      const candidates = parseAdminInteger(input.candidates, "每句合成遍数", 1);
      if (candidates !== null && candidates > MAX_TTS_CANDIDATES) {
        throw new AdminSettingsInputError(`每句合成遍数最多 ${MAX_TTS_CANDIDATES} 遍`);
      }
      patch.ttsCandidates = candidates;
      if (candidates !== current.ttsCandidates) changes.push(`每句合成 → ${candidates === null ? "服务器默认" : `${candidates} 遍`}`);
    }
    if ("director" in input) {
      const director = parseAdminBoolean(input.director, "director");
      if (director !== current.ttsDirector) changes.push(`朗读导演 → ${director ? "开" : "关"}`);
      patch.ttsDirector = director;
    }
    if ("dailyLimit" in input) {
      patch.ttsDailyLimit = parseAdminInteger(input.dailyLimit, "每日示范朗读上限");
      if (patch.ttsDailyLimit !== current.ttsDailyLimit) {
        changes.push(`每日上限 → ${patch.ttsDailyLimit === null ? "服务器默认" : patch.ttsDailyLimit === 0 ? "不限" : patch.ttsDailyLimit}`);
      }
    }
    return patch;
  });
  return changes;
}

export type TtsProbeResolution =
  | { ok: true; config: AppConfig; draft?: boolean }
  | { ok: false; message: string };

/**
 * 「列出声音」「试听」用的配置:表单里填了的(含未保存的新 Key)优先,其次后台已存,再次 .env。
 * 试听不受总开关影响,方便先配好、听过再开。
 */
export async function resolveTtsProbeConfig(
  store: KVStore,
  base: AppConfig,
  input: Record<string, unknown>,
  { needVoice }: { needVoice: boolean },
): Promise<TtsProbeResolution> {
  const settings = await getSettings(store);
  const config = resolveTtsConfig(base, { ...settings, ttsEnabled: true });
  const savedKey = config.breezeApiKey;
  try {
    config.breezeApiKey = parseTtsKey(input.apiKey) ?? config.breezeApiKey;
    config.ttsVoiceId = parseTtsId(input.voiceId, "声音 ID") ?? config.ttsVoiceId;
    config.ttsModel = parseTtsId(input.model, "模型 ID") ?? config.ttsModel;
  } catch (error) {
    if (error instanceof AdminSettingsInputError) return { ok: false, message: error.message };
    throw error;
  }
  if (!config.breezeApiKey) return { ok: false, message: "还没有 API Key:请先填写 Breeze API Key" };
  if (needVoice && !config.ttsVoiceId) config.ttsVoiceId = fallbackVoiceId(config);
  if (needVoice && !config.ttsVoiceId) return { ok: false, message: "请先填写或选择一个声音" };
  const draft = savedKey !== config.breezeApiKey;
  if (draft) config.ttsVoiceLibrary = config.ttsVoiceLibrary.map(v => ({ ...v, previewUrl: null }));
  return { ok: true, config, draft };
}

function providerTarget(provider: LlmProvider, format: OpenAICompatFormat, raw: string) {
  try {
    return normalizeProviderUrl(provider, format, raw);
  } catch (error) {
    throw new AdminSettingsInputError(error instanceof Error ? error.message : "供应商地址无效");
  }
}

/** 保存和探测共用同一目标与密钥校验。只传 id 时按已保存的协议和地址探测。 */
function providerCredentials(input: Record<string, unknown>, existing?: LlmProviderConfig): ProbeInput & { openaiFormat: OpenAICompatFormat } {
  const value = adminText(input.provider ?? existing?.provider ?? "openai").trim();
  if (!["anthropic", "openai", "openai-chat", "openai-responses", "openai-gemini"].includes(value)) {
    throw new AdminSettingsInputError("供应商协议无效");
  }
  const provider = value === "anthropic" ? "anthropic" : "openai";
  const requested = value.startsWith("openai-") ? value.slice(7) : input.openaiFormat;
  if (requested !== undefined && requested !== "chat" && requested !== "responses" && requested !== "gemini") {
    throw new AdminSettingsInputError("OpenAI 格式无效");
  }
  const explicit = "explicitBaseUrl" in input ? parseAdminBoolean(input.explicitBaseUrl, "explicitBaseUrl") : "baseUrl" in input;
  const raw = adminText(input.baseUrl).trim() || (explicit ? "" : existing?.baseUrl ?? "");
  const openaiFormat = inferOpenAICompatFormat(raw, requested ?? existing?.openaiFormat);
  const target = providerTarget(provider, openaiFormat, raw);
  let apiKey = adminText(input.apiKey).trim();
  if (!apiKey && existing) {
    if (existing.provider !== provider || existing.openaiFormat !== openaiFormat ||
        providerTarget(existing.provider, existing.openaiFormat, existing.baseUrl).origin !== target.origin) {
      throw new AdminSettingsInputError("供应商协议、格式或地址来源已改变，请重新填写 API Key");
    }
    apiKey = existing.apiKey;
  }
  if (!apiKey) throw new AdminSettingsInputError("请填写 API Key");
  return { provider, openaiFormat, baseUrl: raw ? target.baseUrl : "", apiKey };
}

export async function upsertAdminProvider(store: KVStore, input: Record<string, unknown>): Promise<string> {
  return (await saveAdminProvider(store, input)).id;
}

export async function saveAdminProvider(store: KVStore, input: Record<string, unknown>) {
  const id = adminText(input.id).trim() || newProviderId();
  const name = adminText(input.name).trim();
  if (!name) throw new AdminSettingsInputError("请填写供应商名称");
  let isNew = false;
  await updateSettings(store, (settings) => {
    const providers = [...settings.providers];
    const index = providers.findIndex((item) => item.id === id);
    const provider = { id, name, ...providerCredentials(input, providers[index]) };
    isNew = index < 0;
    if (isNew) providers.push(provider);
    else providers[index] = provider;
    return { providers };
  });
  return { id, name, isNew };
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

export async function deleteAdminProvider(store: KVStore, id: string): Promise<string> {
  let name = id;
  await updateSettings(store, (settings) => {
    name = settings.providers.find((p) => p.id === id)?.name ?? id;
    const providers = settings.providers.filter((provider) => provider.id !== id);
    const presets = settings.presets.filter((preset) => preset.providerId !== id);
    return { providers, presets, ...prunePresetRefs(settings, presets) };
  });
  return name;
}

export async function upsertAdminPreset(store: KVStore, input: Record<string, unknown>): Promise<string> {
  return (await saveAdminPreset(store, input)).id;
}

export async function saveAdminPreset(store: KVStore, input: Record<string, unknown>) {
  let isNew = false;
  const id = adminText(input.id).trim() || newPresetId();
  const providerId = adminText(input.providerId).trim();
  const model = adminText(input.model).trim();
  const name = adminText(input.name).trim() || model;
  if (!providerId) throw new AdminSettingsInputError("请选择供应商");
  if (!model) throw new AdminSettingsInputError("请填写模型 ID");
  await updateSettings(store, (settings) => {
    const provider = settings.providers.find((item) => item.id === providerId);
    if (!provider) {
      throw new AdminSettingsInputError("供应商不存在或已删除");
    }
    const presets = [...settings.presets];
    const index = presets.findIndex((item) => item.id === id);
    const eligible = canUseCodexUltrafast(provider, model);
    if ("codexUltrafast" in input) parseAdminBoolean(input.codexUltrafast, "Ultrafast 开关");
    if (input.codexUltrafast === true && !eligible) {
      throw new AdminSettingsInputError("Ultrafast 适用于使用 Chat 或 Responses 协议的 GPT / Codex 模型");
    }
    const codexUltrafast = eligible && (input.codexUltrafast ?? presets[index]?.codexUltrafast) === true;
    const preset: LlmPreset = { id, name, providerId, model, codexUltrafast };
    isNew = index < 0;
    if (!isNew) presets[index] = preset;
    else presets.push(preset);
    return { presets };
  });
  return { id, name, isNew };
}

export async function deleteAdminPreset(store: KVStore, id: string): Promise<string> {
  let name = id;
  await updateSettings(store, (settings) => {
    name = settings.presets.find((p) => p.id === id)?.name ?? id;
    const presets = settings.presets.filter((preset) => preset.id !== id);
    return { presets, ...prunePresetRefs(settings, presets) };
  });
  return name;
}

function checkedPreset(settings: AdminSettings, id: unknown): string | null {
  if (id === null) return null;
  if (typeof id !== "string" || !settings.presets.some((preset) => preset.id === id)) {
    throw new AdminSettingsInputError("模型预设不存在或已删除，解除分配请传 null");
  }
  return id;
}

export function setAdminDefaultPreset(store: KVStore, input: Record<string, unknown>): Promise<AdminSettings> {
  return updateSettings(store, (settings) => ({ defaultPreset: checkedPreset(settings, input.id) }));
}

export function patchAdminAssignments(store: KVStore, input: Record<string, unknown>): Promise<AdminSettings> {
  return updateSettings(store, (settings) => {
    const assignments = { ...settings.assignments };
    for (const task of LLM_TASKS) {
      if (task in input) assignments[task] = checkedPreset(settings, input[task]);
    }
    return { assignments };
  });
}

export async function resolveProviderProbeInput(store: KVStore, input: Record<string, unknown>): Promise<ProbeInput> {
  const id = adminText(input.id).trim();
  const existing = id ? (await getSettings(store)).providers.find((item) => item.id === id) : undefined;
  return providerCredentials(input, existing);
}

export type PresetProbeResolution =
  | { ok: true; config: AppConfig }
  | { ok: false; message: string; status: 200 | 400 };

export async function resolvePresetProbeConfig(
  store: KVStore,
  base: AppConfig,
  input: Record<string, unknown>,
): Promise<PresetProbeResolution> {
  const id = adminText(input.id).trim();
  const settings = await getSettings(store);
  const preset = settings.presets.find((item) => item.id === id);
  const provider = preset && settings.providers.find((item) => item.id === preset.providerId);
  if (!preset || !provider) {
    return { ok: false, message: "模型不存在或供应商已删除", status: 400 };
  }
  if (!provider.apiKey) return { ok: false, message: "该供应商未配置 API Key", status: 200 };
  providerTarget(provider.provider, provider.openaiFormat, provider.baseUrl);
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
