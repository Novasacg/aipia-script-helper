import { Hono, type Context } from "hono";
import type { AppConfig } from "../config.ts";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { createRateLimitChecker, modelRateLimiter, rateLimitedResponse } from "../http/rate-limit.ts";
import { annotationCacheIdentity, loadAnnotationCache } from "../core/annotation-cache.ts";
import type { AnnotationJobRegistry } from "../core/annotation-jobs.ts";
import { consumeQuota, refundQuota } from "../core/quota.ts";
import { loadScript } from "../core/script-service.ts";
import { captureScriptGeneration, ScriptUnavailableError, withCurrentScriptGeneration } from "../core/script-lifecycle.ts";
import { ScopedSerialLock } from "../core/serial-lock.ts";
import { getSettings, resolveTaskConfig, resolveTtsConfig } from "../core/settings.ts";
import {
  buildTtsRequest,
  cachedVoiceInfo,
  fetchVoiceSample,
  lineSpeed,
  loadTtsAudio,
  openSpeechStream,
  resolveLineSpeed,
  saveTtsAudio,
  TTS_MAX_AUDIO_BYTES,
  TTS_SPEEDS,
  TTS_MAX_TEXT_CHARS,
  ttsCacheKey,
  ttsEnabled,
  TtsUpstreamError,
  ttsUpstreamUserMessage,
  type TtsAudio,
  type TtsRequest,
} from "../core/tts.ts";
import { openGatedSpeech, ttsConcurrency, type TtsGate } from "../core/tts-gate.ts";
import { relayTtsTakes, TtsJobRegistry, type TtsJob } from "../core/tts-jobs.ts";
import { chooseSteadiestTake } from "../core/tts-select.ts";
import { fallbackVoiceId, isAllowedVoice, resolveLineVoice } from "../core/voice-library.ts";
import { directedSpeed, directedTtsRequest, type Entry, type VoiceDirector } from "../core/voice-director.ts";
import type { KVStore } from "../storage/types.ts";

/** 连读时一句一请求(短句一两秒一句),命中缓存的也算;花钱的总量由每日配额管 */
export const TTS_RATE_LIMIT = { windowMs: 60_000, perUser: 60, perIp: 120 };
/** 挑声音时连着点样音:样音免费,但每次都要从 Breeze 转一次 */
export const TTS_SAMPLE_RATE_LIMIT = { windowMs: 60_000, perUser: 40, perIp: 80 };

/** 同一句的「查任务/查缓存/扣配额/发起合成」串行:后到者加入进行中的任务或直接命中缓存,不重复扣配额 */
const ttsLocks = new ScopedSerialLock<KVStore, string>();
const ttsJobs = new TtsJobRegistry();

type LineAudio = { audio: TtsAudio } | { job: TtsJob };

class TtsQuotaError extends Error {}
class TtsRateLimitError extends Error {
  readonly waitMs: number;
  constructor(waitMs: number) {
    super("rate_limited");
    this.waitMs = waitMs;
  }
}

const SAMPLE_CACHE_TTL_MS = 10 * 60_000;
const SAMPLE_CACHE_MAX = 60;

/**
 * 台词示范朗读:按该句的表演指导合成一段音频。
 * ttsGate(同时向 Breeze 发几路按套餐排队,见 tts-gate.ts)和朗读导演由 createApp 建一份,和制作台共用。
 */
export function ttsRoutes(
  deps: AppDeps,
  annotationJobs: AnnotationJobRegistry,
  { gate: ttsGate, director }: { gate: TtsGate; director: VoiceDirector },
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;
  const checkTtsRateLimit = createRateLimitChecker(TTS_RATE_LIMIT);
  const sampleLimiter = modelRateLimiter("tts-sample", TTS_SAMPLE_RATE_LIMIT);
  const sampleCache = new Map<string, { audio: TtsAudio; at: number }>();

  /** 玩家挑声音用:默认声音 + 后台的预设音色库(按男女分),不含 Key 和样音地址 */
  app.get("/voices", async (c) => {
    const ttsConfig = resolveTtsConfig(config, await getSettings(store));
    if (!ttsEnabled(ttsConfig)) return c.json({ error: "示范朗读未开启", code: "tts_disabled" }, 503);
    const library = ttsConfig.ttsVoiceLibrary;
    const defaultId = fallbackVoiceId(ttsConfig);
    const inLibrary = library.find((voice) => voice.voiceId === defaultId);
    const catalog = await cachedVoiceInfo(store);
    const defaultCat = catalog.get(defaultId);
    return c.json({
      default: {
        voiceId: defaultId,
        name: inLibrary?.name ?? defaultCat?.name ?? "默认声音",
        sample: Boolean(defaultCat?.previewUrl ?? inLibrary?.previewUrl),
      },
      voices: library.map((voice) => ({
        voiceId: voice.voiceId,
        name: voice.name,
        gender: voice.gender,
        note: voice.note,
        sample: Boolean(catalog.get(voice.voiceId)?.previewUrl ?? voice.previewUrl),
      })),
      speeds: TTS_SPEEDS,
    });
  });

  /** 声音库自带的样音(免费);只给默认声音和音色库里的声音(优先取较新的声音库缓存地址) */
  app.post("/voices/:voiceId/sample", sampleLimiter, async (c) => {
    const ttsConfig = resolveTtsConfig(config, await getSettings(store));
    if (!ttsEnabled(ttsConfig)) return c.json({ error: "示范朗读未开启", code: "tts_disabled" }, 503);
    const voiceId = c.req.param("voiceId");
    if (!isAllowedVoice(ttsConfig, voiceId)) return c.json({ error: "这个声音不在音色库里", code: "no_sample" }, 404);
    const catalogUrl = (await cachedVoiceInfo(store)).get(voiceId)?.previewUrl ?? null;
    const libUrl = ttsConfig.ttsVoiceLibrary.find((voice) => voice.voiceId === voiceId)?.previewUrl ?? null;
    const knownUrl = catalogUrl ?? libUrl;
    const cacheKey = `${voiceId}:${knownUrl ?? ""}`;
    const hit = sampleCache.get(cacheKey);
    if (hit && Date.now() - hit.at < SAMPLE_CACHE_TTL_MS) {
      return c.body(hit.audio.bytes, 200, { "content-type": hit.audio.contentType, "cache-control": "private, max-age=86400" });
    }
    try {
      const audio = await fetchVoiceSample(store, ttsConfig.breezeApiKey, voiceId, deps.ttsFetch, knownUrl);
      if (!audio) return c.json({ error: "这个声音没有样音", code: "no_sample" }, 404);
      sampleCache.delete(cacheKey);
      sampleCache.set(cacheKey, { audio, at: Date.now() });
      while (sampleCache.size > SAMPLE_CACHE_MAX) sampleCache.delete(sampleCache.keys().next().value!);
      return c.body(audio.bytes, 200, { "content-type": audio.contentType, "cache-control": "private, max-age=86400" });
    } catch (error) {
      if (!(error instanceof TtsUpstreamError)) throw error;
      console.warn(`[tts] 样音 ${voiceId} ${error.message}`);
      return c.json({ error: "样音暂时取不到,稍后再试", code: "tts_upstream" }, 502);
    }
  });

  app.post("/:id/:pid", async (c) => {
    const settings = await getSettings(store);
    // 密钥/声音/模型/上限:后台设置优先,留空回落 .env
    const ttsConfig = resolveTtsConfig(config, settings);
    if (!ttsEnabled(ttsConfig)) return c.json({ error: "示范朗读未开启", code: "tts_disabled" }, 503);
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const pid = c.req.param("pid");
    const paragraph = doc.paragraphs.find((p) => p.id === pid);
    if (!paragraph || paragraph.type !== "dialogue" || paragraph.voiceEffect) {
      return c.json({ error: "只能朗读角色台词" }, 404);
    }

    // 玩家在阅读页给这个角色选的声音和语速;声音不在音色库里(或没选)就用默认声音,语速不在档位里就用 1,长句再放慢一点。
    // prefetch = 连读预取的,排队时让正要播的那句先合成
    const body: unknown = await c.req.json().catch(() => null);
    const choice = body && typeof body === "object" ? body as Record<string, unknown> : {};
    const lineConfig: AppConfig = { ...ttsConfig, ttsVoiceId: resolveLineVoice(ttsConfig, choice.voiceId) };
    const roleSpeed = resolveLineSpeed(choice.speed);
    const priority = choice.prefetch === true ? "prefetch" : "play";

    // 文本与指导都取服务端存档,不接受前端传入,免得接口被拿去合成任意文字。
    // 朗读导演开着:按场说戏(这场第一次读要等导演排完,约一分钟);没排出来就按标注读
    let chosen: TtsRequest | null = null;
    let pacing: { entry: Entry; gap: number } | null = null;
    if (ttsConfig.ttsDirector) {
      const direction = await director.forLine(doc, paragraph.index, resolveTaskConfig(config, settings, "direct"));
      const directed = direction ? directedTtsRequest(paragraph.text, paragraph.role, direction.line, direction.beat) : null;
      if (directed) {
        chosen = { ...directed.request, speed: directedSpeed(roleSpeed, directed.request.text, directed.pace) };
        pacing = { entry: directed.entry, gap: directed.gap };
      }
    }
    if (!chosen) {
      const identityForAnn = await annotationCacheIdentity(doc);
      const { key: annKey, doc: ann } = await loadAnnotationCache(store, doc.id, identityForAnn);
      // 标注进行中:用任务里刚生成的条目,不等 checkpoint 落盘(重新标注时新条目盖过旧的)
      const item = annotationJobs.get(annKey)?.item(pid) ?? ann?.items[pid] ?? null;
      const built = buildTtsRequest(paragraph.text, item);
      if (!built) return c.json({ error: "这句没有可朗读的文字" }, 422);
      chosen = { ...built, speed: lineSpeed(roleSpeed, built.text) };
    }
    const request = chosen;
    if ([...request.text].length > TTS_MAX_TEXT_CHARS) return c.json({ error: "这句台词太长,无法朗读" }, 422);

    const identity = c.get("identity");
    const key = await ttsCacheKey(doc.id, lineConfig, request);
    let line: LineAudio;
    try {
      line = await ttsLocks.run(store, key, async (): Promise<LineAudio> => {
        const running = ttsJobs.running(store, key);
        if (running) return { job: running };
        const cached = await loadTtsAudio(store, key);
        if (cached) return { audio: cached };
        // 只对真正触发新合成的请求限流;命中缓存或复用进行中任务的不占短时限流窗口
        const waitMs = checkTtsRateLimit(c);
        if (waitMs) throw new TtsRateLimitError(waitMs);
        const limit = identity.isAdmin ? 0 : ttsConfig.dailyTtsLimit;
        const quota = await consumeQuota(store, identity.slug, "tts", limit);
        if (!quota.ok) throw new TtsQuotaError(`今日示范朗读已达上限(${quota.limit} 句),明天再来`);
        const refund = async () => {
          if (quota.charged) await refundQuota(store, identity.slug, "tts", quota.day);
        };
        let generation: Awaited<ReturnType<typeof captureScriptGeneration>>;
        let upstream: Awaited<ReturnType<typeof openSpeechStream>>;
        let lanes: number;
        const open = () => openSpeechStream(lineConfig, request, deps.ttsFetch);
        try {
          generation = await captureScriptGeneration(store, doc.id);
          lanes = await ttsConcurrency(lineConfig, deps.ttsFetch);
          upstream = await openGatedSpeech(ttsGate, lanes, priority, open, undefined, c.req.raw.signal);
        } catch (error) {
          await refund();
          throw error;
        }
        // 第一遍响应头对了再发其余几遍:第一遍边合成边播,其余几遍只用来挑,缓存里存最稳的那遍;
        // 其余几遍排在最后,一时没空位就不发了。配额按句扣一次;几遍全失败才退。
        // 要哭的台词只合成一遍:哭出来的那遍离声音常态远,挑稳会把它换成没哭的
        const spares = request.crying ? 0 : ttsConfig.ttsCandidates - 1;
        const more = Array.from({ length: spares }, () => openGatedSpeech(ttsGate, lanes, "spare", open));
        const choose = (takes: Parameters<typeof chooseSteadiestTake>[3]) => chooseSteadiestTake(store, lineConfig.ttsVoiceId, request.text, takes, request.speed);
        // 合成在后台跑完:听的人走了也照常落缓存;中途失败退额度、不落缓存
        const job = relayTtsTakes(upstream, more, TTS_MAX_AUDIO_BYTES, choose, async (audio, error) => {
          if (!audio) {
            console.warn(`[tts] ${doc.id}/${pid} ${error instanceof Error ? error.message : String(error)}`);
            await refund();
            return;
          }
          // 合成期间剧本被彻底删除:不写回缓存
          await withCurrentScriptGeneration(store, generation, () => saveTtsAudio(store, key, lineConfig, audio))
            .catch((saveError) => {
              if (!(saveError instanceof ScriptUnavailableError)) throw saveError;
            });
        });
        ttsJobs.track(store, key, job);
        return { job };
      });
    } catch (error) {
      if (error instanceof TtsRateLimitError) return rateLimitedResponse(c, "tts", error.waitMs);
      if (error instanceof TtsQuotaError) return c.json({ error: error.message, code: "quota_exceeded" }, 429);
      if (error instanceof TtsUpstreamError) {
        console.warn(`[tts] ${doc.id}/${pid} ${error.message}`);
        // 忙(排队超时或 Breeze 429 重试后仍忙)单独给 code,前端连读会隔一会儿自动再要一次
        if (error.status === 429) return c.json({ error: ttsUpstreamUserMessage(429), code: "tts_busy" }, 503);
        return c.json({ error: ttsUpstreamUserMessage(error.status), code: "tts_upstream" }, 502);
      }
      throw error;
    }

    // 新播放器要 JSON:换一张播放票据,交给 <audio src> 边下边播;老页面直接收音频
    if ((c.req.header("accept") ?? "").includes("application/json")) {
      // entry/gap:导演给的接话方式和段落停顿倍数,前端连读按它定句间停顿
      return c.json({ src: `/api/tts/play/${ttsJobs.issueTicket(store, key)}`, cached: "audio" in line, ...pacing });
    }
    if ("audio" in line) return audioResponse(c, line.audio);
    return c.body(line.job.open(), 200, { "content-type": line.job.contentType, "cache-control": "no-store" });
  });

  /** 凭票据取音频(免登录头,见 TtsJobRegistry):合成中的边到边给,合成完的从缓存给并支持 Range */
  app.get("/play/:ticket", async (c) => {
    const ticket = ttsJobs.redeem(c.req.param("ticket"));
    const gone = () => c.json({ error: "音频链接已失效,请重新播放", code: "tts_expired" }, 404);
    if (!ticket) return gone();
    const job = ttsJobs.running(ticket.store, ticket.key);
    if (job) return c.body(job.open(), 200, { "content-type": job.contentType, "cache-control": "no-store" });
    const audio = await loadTtsAudio(ticket.store, ticket.key);
    return audio ? audioResponse(c, audio) : gone();
  });

  return app;
}

/** 整段音频;带 Range 时回 206(Safari 播放器会先探 bytes=0-1,拖动进度也靠它) */
function audioResponse(c: Context<AppEnv>, audio: TtsAudio): Response {
  const total = audio.bytes.length;
  const headers: Record<string, string> = {
    "content-type": audio.contentType,
    "cache-control": "private, max-age=86400",
    "accept-ranges": "bytes",
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header("range")?.trim() ?? "");
  if (!range || (!range[1] && !range[2])) return c.body(audio.bytes, 200, headers);
  const start = range[1] ? Number(range[1]) : Math.max(0, total - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
  if (start > end || start >= total) return c.body(null, 416, { "content-range": `bytes */${total}` });
  return c.body(audio.bytes.subarray(start, end + 1), 206, { ...headers, "content-range": `bytes ${start}-${end}/${total}` });
}
