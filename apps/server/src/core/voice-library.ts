/**
 * 示范朗读的预设音色库:管理员在后台挑好一批声音(只按男女分),玩家在阅读页给每个角色选一个。
 * 纯函数,不碰存储/网络;样音地址由服务端从声音库缓存里查,不收前端传入。
 */
export const VOICE_GENDERS = ["male", "female"] as const;
export type VoiceGender = (typeof VOICE_GENDERS)[number];

export interface LibraryVoice {
  voiceId: string;
  /** 给玩家看的名字;默认取声音库里的名字,后台可改 */
  name: string;
  gender: VoiceGender;
  /** 一句话备注,如「少年 · 有活力」;可空 */
  note: string;
  /** 声音库自带样音(免费);保存时由服务端从声音库缓存里查出来 */
  previewUrl: string | null;
}

/** 库里最多放多少个声音:玩家的选择窗口按男女两列铺开,太多就挑不动了 */
export const MAX_LIBRARY_VOICES = 200;
export const MAX_VOICE_NAME_CHARS = 30;
export const MAX_VOICE_NOTE_CHARS = 40;
/** voice_id 会进 URL 路径,只放行常见 ID 字符 */
export const VOICE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export const isVoiceGender = (value: unknown): value is VoiceGender => value === "male" || value === "female";

/** 去控制字符、合并空白、按字符(不是 UTF-16 码元)截断 */
export function clipVoiceText(value: unknown, max: number): string {
  // oxlint-disable-next-line no-control-regex -- 声音名称只清理 C0 控制字符和 DEL，保留其余 Unicode 字符。
  const text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() : "";
  return Array.from(text).slice(0, max).join("");
}

export function httpsUrlOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** 持久化读回来的音色库:丢掉非法项和重复的 voice_id,截到上限 */
export function sanitizeVoiceLibrary(raw: unknown): LibraryVoice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: LibraryVoice[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const v = item as Record<string, unknown>;
    if (typeof v.voiceId !== "string" || !VOICE_ID_RE.test(v.voiceId) || seen.has(v.voiceId) || !isVoiceGender(v.gender)) continue;
    seen.add(v.voiceId);
    out.push({
      voiceId: v.voiceId,
      name: clipVoiceText(v.name, MAX_VOICE_NAME_CHARS) || v.voiceId,
      gender: v.gender,
      note: clipVoiceText(v.note, MAX_VOICE_NOTE_CHARS),
      previewUrl: httpsUrlOrNull(v.previewUrl),
    });
    if (out.length >= MAX_LIBRARY_VOICES) break;
  }
  return out;
}

interface VoiceChoiceConfig {
  ttsVoiceId: string;
  ttsVoiceLibrary: readonly LibraryVoice[];
}

/** 玩家没选、或选的声音已被移出音色库时用的声音:后台/.env 的默认声音,没有就用库里第一个 */
export const fallbackVoiceId = (config: VoiceChoiceConfig): string =>
  VOICE_ID_RE.test(config.ttsVoiceId) ? config.ttsVoiceId : config.ttsVoiceLibrary.find(v => VOICE_ID_RE.test(v.voiceId))?.voiceId ?? "";

/** 声音能不能用:默认声音或音色库里的;别的一律不认,免得接口被拿去用任意声音合成 */
export const isAllowedVoice = (config: VoiceChoiceConfig, voiceId: string): boolean =>
  VOICE_ID_RE.test(voiceId) && (voiceId === fallbackVoiceId(config) || config.ttsVoiceLibrary.some((v) => v.voiceId === voiceId));

/** 这句用哪个声音:玩家选的能用就用,否则回落默认声音 */
export function resolveLineVoice(config: VoiceChoiceConfig, requested: unknown): string {
  return typeof requested === "string" && isAllowedVoice(config, requested) ? requested : fallbackVoiceId(config);
}
