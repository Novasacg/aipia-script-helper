import type { AppConfig } from "../config.ts";
import { getJson, putJson, type KVStore } from "../storage/types.ts";
import type { AnnotationDistance, AnnotationItem } from "../types.ts";
import { sha256Hex } from "./hash.ts";
import { TtsUpstreamError } from "./tts-error.ts";
import { levelPcmToMp3 } from "./tts-level.ts";
import { asksForCrying, connectSoftCall, cueDistance, isCryingCue, quickDirection, voiceEvent, type Exchange } from "./tts-performance.ts";
import { applyPhrasing, TTS_MAX_TEXT_CHARS } from "./tts-phrasing.ts";
import { SpeechAnalyzer, speechUnits, type SpeechFeatures } from "./tts-select.ts";
import { fallbackVoiceId, VOICE_ID_RE } from "./voice-library.ts";

/**
 * 台词示范朗读:BreezeBlue 托管 API(Breeze TTS 2)。
 * 标注里有 voice(PROMPT_VERSION 11 起)就整段用它当 instructions:那是标注模型读完整本、
 * 照着上下句情绪衔接专门写给语音模型的说戏。只补缺失的发声距离，不重复读法。
 * 旧标注沿用「景」+「演」+距离。还没有标注时，从上下句、动作和标点直接构造一句简短的读法。
 * 景放最前面当情境:《宴行止》争执段每种写法合成 6 遍对比,模型不会把景读出来,读错率不变,
 * 相邻句语速差 27% → 20%、音高差不变,「膝行半步,急急望向她」「端坐着居高看他」这类句子的语速音高会跟着景走;
 * 景放在演后面则跳变次数和不加一样。
 * 「心」是剧情层面的潜台词分析,语音模型执行不了,反而会把读法带偏,所以不传。
 * 标注的情绪强度 intensity 不传:「强度:5/5 全力爆发」这类分档词会让模型冲过头,
 * 《宴行止》争执段实测同角色相邻句音高差 4.1 半音,去掉后 3.0;「演」本身已经写了情绪。
 * 指导写成一段话、不用「表演:/距离:」这种标签,标签式的读起来更像在念说明,句间起伏也更大。
 * guidance_scale 全剧固定,不按强度逐句调:逐句调会让相邻两句的语速和力度忽然跳变。
 * 唯一的例外是要哭的台词(原文括号里有哭类提示,或 voice 明确要哭音/抽噎，克制和否定除外):调到 3,不然哭不出来。
 * 语速默认 1.0,玩家可以在「角色音色」里给每个角色调(speed,保持音高变速),只认 TTS_SPEEDS 里的几档;
 * 长句再自动放慢一点(lineSpeed),Breeze 念长句比短句快一成多。
 * 停连(哪里停、哪里断、哪里连)按标注的 phrasing 改朗读文本的标点(tts-phrasing.ts):Breeze 逢标点就停,
 * 删一个逗号就连过去,补一个逗号就停一下;phrasing 和原句字对不上时照原文念。
 * 每句可以合成几遍挑最稳的那遍(tts-select.ts)。
 * 合成出来的单句响度差几十 dB(和指导无关,模型本身就飘),所以向 Breeze 要 PCM,
 * 边收边拉平响度、剪齐句首句尾空白再编成 MP3(tts-level.ts);耳语/隔远喊这类有意的远近差别按 distance 留几 dB。
 * 音频按「模型+声音+文本+指导+参数」内容寻址缓存在 `tts:{剧本id}:{sha256}`,同句只合成一次。
 */
export const BREEZE_API_BASE = "https://api.breeze.blue";
/** 改了文本处理、指导拼法或合成参数时升级,旧音频自然失效 */
export const TTS_PIPELINE_VERSION = 12;
/** Breeze 单次请求的默认文本上限 */
export { TTS_MAX_TEXT_CHARS } from "./tts-phrasing.ts";
export const TTS_MAX_INSTRUCTION_CHARS = 500;
/**
 * 有指导时适当加大引导强度(默认 1.0 时指导几乎不起作用;官方示例用 4.0)。
 * 3 起情绪容易冲过头、语速忽快忽慢;2 指导照样听得出来,句间起伏小一截。
 */
const TTS_GUIDANCE_WITH_INSTRUCTIONS = 2;
/**
 * 要哭的台词引导强度调到 3:2 时 Breeze 读不出哭。《何聊生》小玉台「说到最后哭出来」那段长台词,
 * 同一份指导合成两遍,guidance 2 结尾音高 18.8/19.5 半音、只是嗓子发紧;3 时 21.6/22.3,结尾也更响,
 * 用户试听 3 最好。3 在平常句子上会冲过头,所以只给要哭的台词。
 */
const TTS_GUIDANCE_CRYING = 3;
/**
 * 写了这些的台词,句尾停过之后的气声是戏(叹气、喘、笑、哭),不剪(见 tts-level.ts 的 SilenceTrimmer)。
 * 括号提示是作者特意标的,沾边就留;voice 里的「笑」大多是「带着笑意」这类语气,只认笑出声的说法。
 */
const BREATH_CUE_RE = /叹|喘|[吸呼吐].{0,3}气|笑|哭|泣|哽咽|呜咽|抽噎/u;
const BREATH_VOICE_RE = /叹|喘|[吸呼吐].{0,3}气|笑了一|笑了两|笑出|笑起来|笑了起来|轻笑|嗤笑|干笑|失笑|大笑|哈哈|笑声|哭|泣|哽咽|呜咽|抽噎/u;
/**
 * 玩家能给角色选的语速(Breeze 的 speed,保持音高变速,接口允许 0.5–2.0)。
 * 只放这几档:每档都是另一段音频、另花一次额度,档位太细缓存就碎了。
 */
export const TTS_SPEEDS = [0.8, 0.9, 1, 1.1, 1.2] as const;

/** 这句用什么语速:玩家选的在档位里就用,否则 1 */
export function resolveLineSpeed(requested: unknown): number {
  return TTS_SPEEDS.find((speed) => speed === requested) ?? 1;
}

/**
 * 长句自动放慢:Breeze 念长句比短句快。线上 66 句实测(同一声音比),9–16 字的句子每秒约 4.6 字,
 * 17 字以上普遍 5.1–5.3 字,快一成多;不是越念越快(句内前中后三段语速持平),是一开口就快。
 * 请求里没有任何时长限制,是模型自己的倾向。所以按要念的字数给语速打折:
 * 14 字以内不动,往上线性降到 24 字的 0.9 倍,再长都是 0.9 倍;和玩家给角色选的语速相乘。
 */
const PACE_FULL_UNITS = 14;
const PACE_SLOW_UNITS = 24;
const PACE_LONG = 0.9;

export function lineSpeed(roleSpeed: number, text: string): number {
  const t = Math.min(1, Math.max(0, (speechUnits(text) - PACE_FULL_UNITS) / (PACE_SLOW_UNITS - PACE_FULL_UNITS)));
  return Math.round(roleSpeed * (1 - t * (1 - PACE_LONG)) * 100) / 100;
}
/** 向 Breeze 要 s16le 24kHz 单声道 PCM,拉平响度后自己编 MP3;浏览器拿到的始终是 audio/mpeg */
const TTS_UPSTREAM_FORMAT = "pcm";
const TTS_CONTENT_TYPE = "audio/mpeg";
const TTS_TIMEOUT_MS = 60_000;
const TTS_LIST_TIMEOUT_MS = 15_000;
/** 查套餐路数只在首次合成前查一次,别让第一句等太久 */
const TTS_ENTITLEMENTS_TIMEOUT_MS = 5_000;
/** 单句音频上限:防上游异常返回超大文件撑爆存储 */
export const TTS_MAX_AUDIO_BYTES = 5 * 1024 * 1024;

/** 有密钥,且有默认声音或音色库里至少一个声音 */
export function ttsEnabled(config: AppConfig): boolean {
  return Boolean(config.breezeApiKey && fallbackVoiceId(config));
}

/** 后台「试听」用的固定样句:短(省额度),且带表演指导,能听出指导有没有生效 */
export const TTS_PREVIEW_REQUEST: TtsRequest = {
  text: "你终于来了……我还以为,你不会回来了。",
  instructions: "压低声音,带着压抑的委屈,后半句放轻。近距离说话,放轻但要清楚。",
  levelDb: -2,
};

export interface TtsRequest {
  text: string;
  instructions: string;
  /** 响度目标相对标准对白电平的偏移(dB),由距离决定;不填 = 0 */
  levelDb?: number;
  /** 语速倍数:玩家在角色音色里选的 × 长句放慢(lineSpeed);不填 = 1 */
  speed?: number;
  /** 要哭的台词:guidance 调到 3,只合成一遍(挑稳会把哭出来的那遍换掉) */
  crying?: boolean;
  /** 句尾的气声留着:括号提示或 voice 写了叹气、喘、笑、哭;不填 = 句尾停过之后多出来的那口气剪掉 */
  keepBreath?: boolean;
}

export interface TtsAudio {
  contentType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

interface TtsCacheDoc {
  v: number;
  contentType: string;
  model: string;
  voiceId: string;
  createdAt: string;
  /** base64;KVStore 只存字符串,一句台词的 mp3 通常几十 KB */
  audio: string;
}

export { TtsUpstreamError } from "./tts-error.ts";

/** 本机排队等 Breeze 空位超时(见 tts-gate.ts);按上游 429 归类,给玩家看的也是「语音服务繁忙」 */
export class TtsBusyError extends TtsUpstreamError {
  constructor(message = "排队等语音服务空位超时") {
    super(429, message);
    this.name = "TtsBusyError";
  }
}

/** Retry-After 头(整数秒)或错误体里的 meta.retry_after_seconds */
function retryAfterMs(response: Response, detail: string): number | undefined {
  const header = Number(response.headers.get("retry-after"));
  if (response.headers.has("retry-after") && Number.isFinite(header) && header >= 0) return header * 1000;
  try {
    const seconds = (JSON.parse(detail) as { meta?: { retry_after_seconds?: unknown } }).meta?.retry_after_seconds;
    return typeof seconds === "number" && seconds >= 0 ? seconds * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** 上游错误给普通用户看的归类说明;细节只进服务端日志 */
export function ttsUpstreamUserMessage(status: number): string {
  if (status === 401 || status === 403) return "语音服务密钥无效或没有权限,请联系管理员";
  if (status === 429) return "语音服务繁忙,请稍后再试";
  if (status === 400 || status === 422) return "这句台词暂时无法合成";
  return "语音生成失败,请稍后再试";
}

export interface BreezeVoice {
  voiceId: string;
  name: string;
  /** default = 官方声音库,personal = 账号自己设计/克隆后保存的 */
  voiceType: string;
  gender: string | null;
  age: string | null;
  accent: string | null;
  /** 声音参考音频的语言;朗读时的语言由请求的 language_code 决定,不受它限制 */
  languageCode: string | null;
  tone: string[];
  description: string | null;
  /** 声音库标的主要用途(narration/roleplay/animation…),后台按它筛 */
  category: string | null;
  /** 声音库自带的样音(下载免费);没有时只能合成试听 */
  previewUrl: string | null;
}

export interface BreezeVoiceList {
  /** 中文声音 */
  voices: BreezeVoice[];
  /** 其他语言的儿童声音:中文库里儿童档只有个位数,读中文的效果要试听 */
  otherVoices: BreezeVoice[];
  /** 翻到页数上限还没翻完 */
  truncated: boolean;
}

const VOICE_PAGE_SIZE = 100;
/** 每类最多翻几页:防上游分页出错时无限翻 */
const VOICE_MAX_PAGES = 10;
/** 知道总页数后同时在途的翻页请求数 */
const VOICE_PAGE_CONCURRENCY = 4;

const voiceText = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

function httpsUrl(value: unknown): string | null {
  const raw = voiceText(value);
  if (!raw) return null;
  try {
    return new URL(raw).protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

async function fetchVoicePage(apiKey: string, query: URLSearchParams, fetchImpl: typeof fetch): Promise<Record<string, unknown> & { voices: unknown[] }> {
  let response: Response;
  try {
    response = await fetchImpl(`${BREEZE_API_BASE}/v1/voices?${query}`, {
      headers: { "xi-api-key": apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(TTS_LIST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new TtsUpstreamError(0, `语音服务连接失败:${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const detail = await errorDetail(response);
    throw new TtsUpstreamError(response.status, `语音服务返回 ${response.status}:${detail.slice(0, 300)}`);
  }
  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!data || !Array.isArray(data.voices)) throw new TtsUpstreamError(response.status, "语音服务返回的声音列表格式不对");
  return data as Record<string, unknown> & { voices: unknown[] };
}

function parseVoice(raw: unknown): BreezeVoice[] {
  const v = (raw ?? {}) as Record<string, unknown>;
  const voiceId = voiceText(v.voice_id);
  if (!voiceId || !VOICE_ID_RE.test(voiceId)) return [];
  return [{
    voiceId,
    name: voiceText(v.name) ?? voiceId,
    voiceType: voiceText(v.voice_type) ?? "default",
    gender: voiceText(v.gender),
    age: voiceText(v.age),
    accent: voiceText(v.accent),
    languageCode: voiceText(v.language_code),
    tone: Array.isArray(v.tone) ? v.tone.filter((t): t is string => typeof t === "string") : [],
    description: voiceText(v.description),
    category: voiceText(v.primary_category_code),
    previewUrl: httpsUrl(v.preview_url),
  }];
}

/**
 * 按筛选条件翻页拉全。第一页带 total 时,其余页按页码并发拉(一页一秒多,五百多个中文声音串行要十几秒);
 * 没有 total 就退回一页页翻:有 next_page_token 跟着它,否则按页码。
 */
async function fetchAllVoices(apiKey: string, filters: [string, string][], fetchImpl: typeof fetch): Promise<{ voices: BreezeVoice[]; truncated: boolean }> {
  const pageQuery = (page: number, token: string | null = null) => {
    const query = new URLSearchParams([...filters, ["page_size", String(VOICE_PAGE_SIZE)]]);
    if (token) query.set("next_page_token", token);
    else if (page > 1) query.set("page", String(page));
    return query;
  };
  const first = await fetchVoicePage(apiKey, pageQuery(1), fetchImpl);
  const voices = first.voices.flatMap(parseVoice);
  if (first.has_more !== true || !first.voices.length) return { voices, truncated: false };

  const total = typeof first.total === "number" && Number.isFinite(first.total) ? first.total : null;
  if (total !== null) {
    const pageCount = Math.min(Math.ceil(total / VOICE_PAGE_SIZE), VOICE_MAX_PAGES);
    const pages: Awaited<ReturnType<typeof fetchVoicePage>>[] = [];
    let next = 2;
    const worker = async () => {
      while (next <= pageCount) {
        const page = next++;
        pages[page - 2] = await fetchVoicePage(apiKey, pageQuery(page), fetchImpl);
      }
    };
    await Promise.all(Array.from({ length: VOICE_PAGE_CONCURRENCY }, worker));
    for (const data of pages) voices.push(...data.voices.flatMap(parseVoice));
    // 最后一页还说有更多:翻到上限了(或拉取期间声音库变多了)
    return { voices, truncated: (pages.at(-1) ?? first).has_more === true };
  }

  let token = voiceText(first.next_page_token);
  for (let page = 2; page <= VOICE_MAX_PAGES; page++) {
    const data = await fetchVoicePage(apiKey, pageQuery(page, token), fetchImpl);
    voices.push(...data.voices.flatMap(parseVoice));
    if (data.has_more !== true || !data.voices.length) return { voices, truncated: false };
    token = voiceText(data.next_page_token);
  }
  return { voices, truncated: true };
}

/** 自己保存的排前面,同一个声音只留一次 */
function tidyVoices(voices: BreezeVoice[], skip: ReadonlySet<string> = new Set()): BreezeVoice[] {
  const seen = new Set(skip);
  return voices
    .filter((v) => !seen.has(v.voiceId) && seen.add(v.voiceId))
    .sort((a, b) => Number(b.voiceType === "personal") - Number(a.voiceType === "personal"));
}

/**
 * 列出账号能用的中文声音,外加其他语言的儿童声音,供后台挑 voice_id。
 * 中文库儿童档只有个位数,别的语言的儿童声音读中文也能用;青年档中文库本身就有一两百个,不再另拉。
 */
export async function listBreezeVoices(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<BreezeVoiceList> {
  const [zh, kids] = await Promise.all([
    fetchAllVoices(apiKey, [["language_code", "zh"]], fetchImpl),
    fetchAllVoices(apiKey, [["age", "child"]], fetchImpl),
  ]);
  const voices = tidyVoices(zh.voices);
  const zhIds = new Set(voices.map((v) => v.voiceId));
  const otherVoices = tidyVoices(kids.voices.filter((v) => v.languageCode !== "zh"), zhIds);
  return { voices, otherVoices, truncated: zh.truncated || kids.truncated };
}

/*
 * 声音列表缓存:翻页拉全要十几次请求,结果存一份,后台打开页面直接读。
 * 只存 Key 的哈希,用来判断换了 Key 要重拉;自己在 Breeze 新保存的声音点「刷新声音库」。
 */
const VOICE_LIST_KEY = "config:tts-voices";
/** 改了声音字段的解析时升级,旧缓存自然作废 */
const VOICE_LIST_CACHE_VERSION = 2;
export const VOICE_LIST_TTL_MS = 7 * 24 * 3600_000;

interface VoiceListCache extends BreezeVoiceList {
  v: number;
  keyHash: string;
  fetchedAt: string;
}

export interface CachedVoiceList extends BreezeVoiceList {
  fetchedAt: string;
  /** true = 读的缓存,没有请求 Breeze */
  cached: boolean;
}

export const voiceListKeyHash = (apiKey: string): Promise<string> => sha256Hex(`pia-tts-voices-v1:${apiKey}`);

// 未保存的密钥只保留少量临时目录，不覆盖正式目录。正式配置即使切换也必须匹配摘要。
const draftCatalogs = new WeakMap<KVStore, Map<string, VoiceListCache>>();

async function loadVoiceListCache(store: KVStore, apiKey: string): Promise<VoiceListCache | null> {
  const hash = await voiceListKeyHash(apiKey);
  const draft = draftCatalogs.get(store)?.get(hash);
  const hit = draft ?? await getJson<VoiceListCache>(store, VOICE_LIST_KEY);
  if (hit?.v !== VOICE_LIST_CACHE_VERSION || !Array.isArray(hit.voices) || !Array.isArray(hit.otherVoices)) return null;
  return hit.keyHash === hash ? hit : null;
}

export async function listBreezeVoicesCached(
  store: KVStore,
  apiKey: string,
  { refresh = false, fetchImpl = fetch, now = Date.now(), draft = false }: { draft?: boolean; refresh?: boolean; fetchImpl?: typeof fetch; now?: number } = {},
): Promise<CachedVoiceList> {
  if (!refresh) {
    const hit = await loadVoiceListCache(store, apiKey);
    if (hit && now - Date.parse(hit.fetchedAt) < VOICE_LIST_TTL_MS) {
      return { voices: hit.voices, otherVoices: hit.otherVoices, truncated: hit.truncated === true, fetchedAt: hit.fetchedAt, cached: true };
    }
  }
  const list = await listBreezeVoices(apiKey, fetchImpl);
  const fetchedAt = new Date(now).toISOString();
  const doc: VoiceListCache = { v: VOICE_LIST_CACHE_VERSION, keyHash: await voiceListKeyHash(apiKey), fetchedAt, ...list };
  if (draft) {
    let drafts = draftCatalogs.get(store);
    if (!drafts) draftCatalogs.set(store, drafts = new Map());
    drafts.set(doc.keyHash, doc);
    if (drafts.size > 4) drafts.delete(drafts.keys().next().value!);
  } else {
    await putJson(store, VOICE_LIST_KEY, doc);
    draftCatalogs.get(store)?.delete(doc.keyHash);
  }
  return { ...list, fetchedAt, cached: false };
}

/** 未提供密钥时不暴露任何目录信息。 */
export async function cachedVoiceInfo(store: KVStore, apiKey = ""): Promise<Map<string, { name: string; previewUrl: string | null }>> {
  const hit = apiKey ? await loadVoiceListCache(store, apiKey) : null;
  const voices = hit?.v === VOICE_LIST_CACHE_VERSION ? [...(hit.voices ?? []), ...(hit.otherVoices ?? [])] : [];
  return new Map(voices.map((v) => [v.voiceId, { name: v.name, previewUrl: v.previewUrl }]));
}

/**
 * 下载声音库自带的样音(不花额度)。地址只认服务端存的:音色库保存时查出来的 `knownUrl`,
 * 没有再查当前 Key 的声音库缓存,不接受前端传的地址;
 * 样音在 Breeze API 自己的域名下才带 Key,别的域名(CDN)不带。没有样音返回 null。
 */
export async function fetchVoiceSample(
  store: KVStore,
  apiKey: string,
  voiceId: string,
  fetchImpl: typeof fetch = fetch,
  knownUrl: string | null = null,
): Promise<TtsAudio | null> {
  // 优先读当前 Key 的声音库缓存,刷新声音库后过期签名链接可立即生效;缓存未命中再回退到已存 knownUrl
  const hit = await loadVoiceListCache(store, apiKey);
  const cachedUrl = [...(hit?.voices ?? []), ...(hit?.otherVoices ?? [])].find((v) => v.voiceId === voiceId)?.previewUrl;
  const url = cachedUrl ?? knownUrl;
  if (!url) return null;
  const headers: Record<string, string> = { accept: "audio/*" };
  if (new URL(url).origin === BREEZE_API_BASE) headers["xi-api-key"] = apiKey;
  let response: Response;
  try {
    response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(TTS_LIST_TIMEOUT_MS) });
  } catch (error) {
    throw new TtsUpstreamError(0, `样音下载失败:${error instanceof Error ? error.message : String(error)}`);
  }
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim();
  if (!response.ok || !contentType.startsWith("audio/")) void response.body?.cancel().catch(() => {});
  if (!response.ok) throw new TtsUpstreamError(response.status, `样音下载失败(HTTP ${response.status}),链接可能过期了:点「刷新声音库」后再试`);
  if (!contentType.startsWith("audio/")) throw new TtsUpstreamError(response.status, "样音不是音频文件");
  const bytes = await readAudioBytes(boundedBody(response, TTS_MAX_AUDIO_BYTES));
  if (!bytes.length || bytes.length > TTS_MAX_AUDIO_BYTES) throw new TtsUpstreamError(response.status, `样音大小不对(${bytes.length} 字节)`);
  return { contentType, bytes };
}

/** 24 kHz 单声道 s16le 到 96 kbps MP3，原始字节约为成品的四倍。 */
export const TTS_MAX_PCM_BYTES = 4 * TTS_MAX_AUDIO_BYTES;

async function errorDetail(response: Response): Promise<string> {
  try {
    return await new Response(boundedBody(response, 64 * 1024)).text();
  } catch {
    return "";
  }
}

function boundedBody(response: Response, max: number): ReadableStream<Uint8Array> {
  if (!response.body) throw new TtsUpstreamError(response.status, "语音服务返回了空音频");
  const tooLarge = () => new TtsUpstreamError(response.status, "语音服务返回的数据过大");
  if (Number(response.headers.get("content-length")) > max) {
    void response.body.cancel().catch(() => {});
    throw tooLarge();
  }
  let size = 0;
  return response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > max) throw tooLarge(); // pipeThrough 的错误会取消上游
      if (chunk.length) controller.enqueue(chunk);
    },
  }));
}

export async function readAudioBytes(body: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > TTS_MAX_AUDIO_BYTES) throw new TtsUpstreamError(200, "语音服务返回的音频过大");
      if (value.length) chunks.push(value);
    }
    if (!size) throw new TtsUpstreamError(200, "语音服务返回了空音频");
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error instanceof TtsUpstreamError ? error : new TtsUpstreamError(0, "语音流中断");
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

const STAGE_CUE_RE = /[(（【]([^()（）【】]*)[)）】]|\[([^[\]\r\n]*)\]/g;
const EVENT_RE = /\[(?:笑|叹气|咳嗽|清嗓子)\]/gu;
/** 括号里只有拉丁字母:注音「钟繇(yáo)」或 OS/BGM 之类的记号,不是给演员的提示 */
const PHONETIC_RE = /^[\p{Script=Latin}\d\s'’·-]+$/u;
/** 括号里标声调:「首重(四声)」「涤(di二声)」「空(1声)」「(读第三声)」,前面可以带拼音或「读」 */
const TONE_RE = /^(?:[读念]作?)?[\p{Script=Latin}\s'’-]*第?[一二三四1-4]声调?$/u;
/**
 * 标轻声要带「读」或紧贴的小写拼音才算注音:光写「(轻声)」是让演员放轻声音;
 * 「(os轻声)」「(OS 轻声)」的 os 是内心独白记号,也是舞台提示。
 */
const NEUTRAL_TONE_RE = /^(?:[读念]作?\s*[\p{Script=Latin}'’-]*|(?!os)\p{Ll}+)轻声$/u;
/** 写明读音:「参宿(音:深秀)」「soul mate(读音:搜妹特)」「(音译:结尬)」 */
const READING_RE = /^(?:读音|音译|音)[:：]/u;
/** 有字才读得出来:「……」「——」这类纯标点的台词交给模型,会读出一串乱码 */
const READABLE_RE = /[\p{L}\p{N}]/u;
/** 摘掉舞台提示处先留的记号:落在两个汉字之间就不留空格(「我(停顿)不想」念「我不想」),别处换成空格 */
const CUE_GAP = "\u0000";
// oxlint-disable-next-line no-control-regex -- 仅匹配上一步插入的 NUL 舞台提示占位符。
const HAN_CUE_GAP_RE = /(?<=\p{Script=Han})\u0000+(?=\p{Script=Han})/gu;

const isPronunciationNote = (cue: string) =>
  (PHONETIC_RE.test(cue) && !/^o\.?s\.?$/iu.test(cue)) || TONE_RE.test(cue) || NEUTRAL_TONE_RE.test(cue) || READING_RE.test(cue);

/**
 * 原文提示只进说戏，注音不进说戏。少数明确要求发声的动作可以在合成时还原到原位置。
 * 原文的 Breeze 事件原样保留，只有动作而没有台词时不花额度。
 */
function stageText(text: string, perform: boolean): { spoken: string; cues: string[] } {
  const cues: string[] = [];
  const spoken = text.replace(STAGE_CUE_RE, (raw: string, round: string | undefined, square: string | undefined, at: number) => {
    const cue = (round ?? square ?? "").trim();
    if (square && /^\[(笑|叹气|咳嗽|清嗓子)\]$/u.test(raw)) return raw;
    if (isPronunciationNote(cue)) return "";
    if (cue) cues.push(cue);
    if (perform) {
      const event = voiceEvent(cue.split(/[，,、]/u, 1)[0].trim());
      if (event) return event;
      if (at > 0 && /[\p{L}\p{N}]/u.test(text[at - 1]) && /[\p{L}\p{N}]/u.test(text[at + raw.length] ?? "")) {
        if (/^(?:顿|停|稍停|略停|停顿|停一下|停半拍|停一拍|换气)$/u.test(cue)) return "，";
        if (/^(?:沉默|长停|沉默片刻|停顿片刻|停两秒)$/u.test(cue)) return "……";
      }
    }
    return CUE_GAP;
  }).replace(HAN_CUE_GAP_RE, "").replaceAll(CUE_GAP, " ").replace(/\s+/g, " ").trim();
  return { spoken: READABLE_RE.test(spoken.replace(EVENT_RE, "")) ? spoken : "", cues };
}

export function splitStageCues(text: string): { spoken: string; cues: string[] } {
  return stageText(text, false);
}

/** 标注 distance → 指导里的距离描述;正常对话距离不用特意说 */
const DISTANCE_WORDS: Record<AnnotationDistance, string> = {
  inner: "像在心里自言自语，贴近轻声",
  whisper: "耳语,气声为主,音量很小",
  close: "近距离说话,放轻但要清楚",
  normal: "",
  far: "隔着一段距离,提高音量把话送过去",
};

/**
 * 标注 distance → 拉平时的响度偏移(dB)。拉平把每句都拉到同一电平,有意的远近差别在这里留:
 * 耳语/独白低一点、隔远喊高一点,差几 dB 听得出远近,又不会像拉平前那样一句听不清、一句吓一跳。
 */
const LEVEL_BY_DISTANCE: Record<AnnotationDistance, number> = {
  inner: -3,
  whisper: -5,
  close: -2,
  normal: 0,
  far: 2,
};

/** 指导里每一项各成一句:结尾的逗号分号去掉,没有句末标点的补句号 */
function asSentence(part: string): string {
  const body = part.trim().replace(/[，,、;；:：.\s]+$/u, "");
  return !body || /[。！？!?…]$/u.test(body) ? body : `${body}。`;
}

/** 不向上游传上一句正文。已有说戏优先，没有说戏时用本地接话和舞台提示。 */
export function buildTtsRequest(
  text: string,
  annotation?: Pick<AnnotationItem, "performance" | "distance"> & Partial<Pick<AnnotationItem, "scene" | "voice" | "phrasing">> | null,
  exchange?: Exchange,
): TtsRequest | null {
  const { spoken, cues } = stageText(text, true);
  if (!spoken) return null;
  // 发声事件和停顿标点不能把本来可读的台词挤出供应商字数上限。
  const base = spoken.length >= TTS_MAX_TEXT_CHARS && Array.from(spoken).length > TTS_MAX_TEXT_CHARS
    ? splitStageCues(text).spoken : spoken;
  const phrased = applyPhrasing(base, annotation?.phrasing, (marked) => splitStageCues(marked).spoken);
  const voice = asSentence(annotation?.voice ?? "");
  const performance = annotation?.performance?.trim();
  const distance = cueDistance(cues) ?? annotation?.distance ?? "normal";
  const direction = voice || (performance
    ? [annotation?.scene ?? "", performance].map(asSentence).join("")
    : asSentence(quickDirection(base, cues, exchange)));
  const canConnect = !voice && !performance && !annotation?.phrasing && distance === "close" &&
    !/。\s*[(（【[]/u.test(text);
  const space = distance === "normal" || distance === cueDistance([direction]) ? "" : asSentence(DISTANCE_WORDS[distance]);
  const crying = cues.some(isCryingCue) || asksForCrying(voice || performance || "");
  const keepBreath = distance === "whisper" || base.match(EVENT_RE) || cues.some((cue) => BREATH_CUE_RE.test(cue)) ||
    BREATH_VOICE_RE.test(direction) || /耳语|气声/u.test(direction);
  // 减少模型自行加入场景混响、电话滤镜和长空白。明确要求音效或情绪特殊的句子不套用。
  const style = "自然连贯地对话，清晰的录音棚干声。";
  const note = direction + space;
  const dry = !crying && (distance === "normal" || distance === "close") &&
    !/干声|电话|广播|混响|回声|对讲机|录音|画外|音效/u.test(note + cues.join("，")) &&
    Array.from(style + note).length <= TTS_MAX_INSTRUCTION_CHARS;
  return {
    text: phrased ?? (canConnect ? connectSoftCall(base, cues) : base),
    instructions: Array.from(dry ? style + note : note).slice(0, TTS_MAX_INSTRUCTION_CHARS).join(""),
    levelDb: LEVEL_BY_DISTANCE[distance],
    ...(crying ? { crying: true } : {}),
    ...(keepBreath ? { keepBreath: true } : {}),
  };
}

/** 发给 Breeze 的 guidance_scale;没有指导时不传 */
function ttsGuidance(request: TtsRequest): number | undefined {
  if (!request.instructions) return undefined;
  return request.crying ? TTS_GUIDANCE_CRYING : TTS_GUIDANCE_WITH_INSTRUCTIONS;
}

export async function ttsCacheKey(scriptId: string, config: AppConfig, request: TtsRequest, fallbackPid?: string): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([
    TTS_PIPELINE_VERSION,
    config.ttsModel,
    config.ttsVoiceId,
    TTS_UPSTREAM_FORMAT,
    request.text,
    request.instructions,
    request.levelDb ?? 0,
    request.speed ?? 1,
    ttsGuidance(request) ?? 0,
    request.keepBreath ? 1 : 0,
    fallbackPid,
  ]));
  return `tts:${scriptId}:${digest}`;
}

const TTS_DECODED_MAX_BYTES = 16 * 1024 * 1024;
const TTS_DECODED_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
interface DecodedAudioCache {
  bytes: number;
  entries: Map<string, { raw: string; audio: TtsAudio; bytes: number }>;
}
const decodedAudioMemo = new WeakMap<KVStore, DecodedAudioCache>();

export async function loadTtsAudio(store: KVStore, key: string): Promise<TtsAudio | null> {
  const raw = await store.get(key);
  if (!raw) {
    const cache = decodedAudioMemo.get(store);
    const prev = cache?.entries.get(key);
    if (cache && prev) {
      cache.entries.delete(key);
      cache.bytes = Math.max(0, cache.bytes - prev.bytes);
    }
    return null;
  }
  let cache = decodedAudioMemo.get(store);
  const hit = cache?.entries.get(key);
  if (cache && hit && hit.raw === raw) {
    cache.entries.delete(key);
    cache.entries.set(key, hit);
    return hit.audio;
  }
  let doc: TtsCacheDoc | null = null;
  try {
    doc = JSON.parse(raw) as TtsCacheDoc;
  } catch {
    return null;
  }
  if (!doc || doc.v !== TTS_PIPELINE_VERSION || typeof doc.audio !== "string") return null;
  const audio: TtsAudio = { contentType: doc.contentType, bytes: fromBase64(doc.audio) };
  const entryBytes = audio.bytes.byteLength;
  if (entryBytes <= TTS_DECODED_MAX_ENTRY_BYTES) {
    if (!cache) {
      cache = { bytes: 0, entries: new Map() };
      decodedAudioMemo.set(store, cache);
    }
    const prev = cache.entries.get(key);
    if (prev) {
      cache.entries.delete(key);
      cache.bytes = Math.max(0, cache.bytes - prev.bytes);
    }
    while (cache.bytes + entryBytes > TTS_DECODED_MAX_BYTES) {
      const oldest = cache.entries.keys().next().value;
      if (oldest === undefined) break;
      const evicted = cache.entries.get(oldest);
      cache.entries.delete(oldest);
      if (evicted) cache.bytes = Math.max(0, cache.bytes - evicted.bytes);
    }
    cache.entries.set(key, { raw, audio, bytes: entryBytes });
    cache.bytes += entryBytes;
  }
  return audio;
}

export async function saveTtsAudio(store: KVStore, key: string, config: AppConfig, audio: TtsAudio): Promise<void> {
  const doc: TtsCacheDoc = {
    v: TTS_PIPELINE_VERSION,
    contentType: audio.contentType,
    model: config.ttsModel,
    voiceId: config.ttsVoiceId,
    createdAt: new Date().toISOString(),
    audio: toBase64(audio.bytes),
  };
  await putJson(store, key, doc);
}

/** 一遍合成:拉平响度后的 MP3 流;流读完后 features() 给出这遍的语速/音高/力度(拉平之前量的) */
export interface SpeechTake {
  contentType: string;
  body: ReadableStream<Uint8Array>;
  features(): SpeechFeatures;
}

/** 原文或停连稿明确要留白的句子允许长停。其余只剪掉过长停顿的中间一段。 */
export function pauseLimit(request: TtsRequest): number {
  if (request.crying || /沉默|长停|停顿片刻/u.test(request.instructions)) return 1.2;
  if (/…|\.{3}|——/u.test(request.text)) return 0.95;
  if (request.keepBreath || /[。！？!?][^。！？!?]*[\p{L}\p{N}]/u.test(request.text)) return 0.65;
  return 0.46;
}

/**
 * 发合成请求,等到响应头:状态或类型不对就报错;对了返回拉平响度后的 MP3 流(音频边读边到)。
 * 上游 PCM 没有文件头,类型必须对上,否则把别的格式当 PCM 拉平只会得到噪音。
 */
async function requestSpeech(
  config: AppConfig,
  request: TtsRequest,
  { stream, fetchImpl, signal }: { stream: boolean; fetchImpl: typeof fetch; signal?: AbortSignal },
): Promise<SpeechTake & { body: ReadableStream<Uint8Array<ArrayBuffer>> }> {
  const path = `/v1/text-to-speech/${encodeURIComponent(config.ttsVoiceId)}${stream ? "/stream" : ""}`;
  const body: Record<string, unknown> = {
    text: request.text,
    model_id: config.ttsModel,
    language_code: "zh",
  };
  const voiceSettings: Record<string, number> = {};
  if ((request.speed ?? 1) !== 1) voiceSettings.speed = request.speed!;
  const guidance = ttsGuidance(request);
  if (guidance !== undefined) {
    body.instructions = request.instructions;
    voiceSettings.guidance_scale = guidance;
  }
  if (Object.keys(voiceSettings).length) body.voice_settings = voiceSettings;
  let response: Response;
  try {
    response = await fetchImpl(`${BREEZE_API_BASE}${path}?output_format=${TTS_UPSTREAM_FORMAT}`, {
      method: "POST",
      headers: { "xi-api-key": config.breezeApiKey, "content-type": "application/json", accept: "audio/*" },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TTS_TIMEOUT_MS)]) : AbortSignal.timeout(TTS_TIMEOUT_MS),
    });
  } catch (error) {
    throw new TtsUpstreamError(0, `语音服务连接失败:${error instanceof Error ? error.message : String(error)}`);
  }
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim();
  if (!response.ok || contentType !== "audio/pcm") {
    if (response.ok) void response.body?.cancel().catch(() => {});
    const detail = response.ok ? `音频格式不对(${contentType || "未知"})` : await errorDetail(response);
    throw new TtsUpstreamError(response.status, `语音服务返回 ${response.status}:${detail.slice(0, 300)}`, response.ok ? undefined : retryAfterMs(response, detail));
  }
  if (!response.body) throw new TtsUpstreamError(response.status, "语音服务返回了空音频");
  const analyzer = new SpeechAnalyzer();
  let measured: SpeechFeatures | undefined;
  return {
    contentType: TTS_CONTENT_TYPE,
    body: boundedBody(response, TTS_MAX_PCM_BYTES).pipeThrough(analyzer.stream()).pipeThrough(levelPcmToMp3(request.levelDb ?? 0, {
      keepTailBreath: request.keepBreath,
      pauseMaxSec: pauseLimit(request),
    })),
    features: () => measured ??= analyzer.finish(),
  };
}

/**
 * 调 Breeze 流式接口 `POST /v1/text-to-speech/{voice_id}/stream`:约 1 秒出第一段音频,
 * 比整段合成完再返回(4~8 秒)快得多。返回时只确认了响应头,音频边读边到。
 */
export async function openSpeechStream(
  config: AppConfig,
  request: TtsRequest,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<SpeechTake> {
  return requestSpeech(config, request, { stream: true, fetchImpl, signal });
}

/** 套餐允许同时合成几路(`GET /v1/entitlements` 的 max_concurrent_generations);读不到返回 null */
export async function fetchTtsConcurrencyLimit(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<number | null> {
  try {
    const response = await fetchImpl(`${BREEZE_API_BASE}/v1/entitlements`, {
      headers: { "xi-api-key": apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(TTS_ENTITLEMENTS_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const limit = (await response.json() as { max_concurrent_generations?: unknown }).max_concurrent_generations;
    return typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? limit : null;
  } catch {
    return null;
  }
}

/** 调 Breeze `POST /v1/text-to-speech/{voice_id}`,同步返回整段音频(后台试听用) */
export async function synthesizeSpeech(
  config: AppConfig,
  request: TtsRequest,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<TtsAudio> {
  const { contentType, body } = await requestSpeech(config, request, { stream: false, fetchImpl, signal });
  const bytes = await readAudioBytes(body);
  return { contentType, bytes };
}

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(value, "base64");
    const out = new Uint8Array(buf.byteLength);
    out.set(buf);
    return out;
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
