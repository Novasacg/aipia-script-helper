import { Hono, type Context } from "hono";
import type { AppConfig } from "../config.ts";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { createRateLimitChecker, modelRateLimiter, rateLimitedResponse } from "../http/rate-limit.ts";
import { annotationCacheIdentity, loadAnnotationCache } from "../core/annotation-cache.ts";
import type { AnnotationJobRegistry } from "../core/annotation-jobs.ts";
import { consumeQuota, refundQuota } from "../core/quota.ts";
import { loadScript } from "../core/script-service.ts";
import { captureScriptGeneration, assertScriptGenerationCurrent, getScriptReadIndex, isCurrentScriptGeneration, ScriptUnavailableError, withCurrentScriptGeneration } from "../core/script-lifecycle.ts";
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
  splitStageCues,
  TTS_MAX_AUDIO_BYTES,
  TTS_SPEEDS,
  TTS_MAX_TEXT_CHARS,
  voiceListKeyHash,
  ttsCacheKey,
  ttsEnabled,
  TtsUpstreamError,
  ttsUpstreamUserMessage,
  type TtsAudio,
  type TtsRequest,
} from "../core/tts.ts";
import { openGatedSpeech, ttsPlaybackConcurrency, type TtsGate } from "../core/tts-gate.ts";
import { relayTtsAudio, relayTtsTakes, TtsJobRegistry, type TtsJob } from "../core/tts-jobs.ts";
import { avoidDamagedTake, chooseSteadiestTake, type SpeechFeatures } from "../core/tts-select.ts";
import { fallbackVoiceId, isAllowedVoice, resolveLineVoice } from "../core/voice-library.ts";
import { openingEntry, exchangeAt, performanceText } from "../core/tts-performance.ts";
import { directedSpeed, directedTtsRequest, type Entry, type LineDirection, type VoiceDirector } from "../core/voice-director.ts";
import type { KVStore } from "../storage/types.ts";

/** 连读时一句一请求(短句一两秒一句),命中缓存的也算;花钱的总量由每日配额管 */
export const TTS_RATE_LIMIT = { windowMs: 60_000, perUser: 60, perIp: 120 };
/** 挑声音时连着点样音:样音免费,但每次都要从 Breeze 转一次 */
export const TTS_SAMPLE_RATE_LIMIT = { windowMs: 60_000, perUser: 40, perIp: 80 };

/** 同一句的「查任务/查缓存/扣配额/发起合成」串行:后到者加入进行中的任务或直接命中缓存,不重复扣配额 */
const lineLocks = new ScopedSerialLock<KVStore, string>();
const ttsLocks = new ScopedSerialLock<KVStore, string>();

interface Reading {
  request: TtsRequest;
  key: string;
  pacing?: { entry: Entry; gap: number };
}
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
const SAMPLE_CACHE_BYTES = 32 * 1024 * 1024;

/**
 * 台词示范朗读:按该句的表演指导合成一段音频。
 * ttsGate(同时向 Breeze 发几路按套餐排队,见 tts-gate.ts)和朗读导演由 createApp 建一份,和制作台共用。
 */
export function ttsRoutes(
  deps: AppDeps,
  annotationJobs: AnnotationJobRegistry,
  { gate: ttsGate, director, jobs: ttsJobs = new TtsJobRegistry() }: { gate: TtsGate; director: VoiceDirector; jobs?: TtsJobRegistry },
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;
  const checkTtsRateLimit = createRateLimitChecker(TTS_RATE_LIMIT);
  const sampleLimiter = modelRateLimiter("tts-sample", TTS_SAMPLE_RATE_LIMIT);
  let sampleBytes = 0;
  const refinements = new Set<string>();
  const pendingSamples = new Map<string, Promise<TtsAudio | null>>();
  const sampleCache = new Map<string, { audio: TtsAudio; at: number }>();

  /** 玩家挑声音用:默认声音 + 后台的预设音色库(按男女分),不含 Key 和样音地址 */
  app.get("/voices", async (c) => {
    const ttsConfig = resolveTtsConfig(config, await getSettings(store));
    if (!ttsEnabled(ttsConfig)) return c.json({ error: "示范朗读未开启", code: "tts_disabled" }, 503);
    const library = ttsConfig.ttsVoiceLibrary;
    const defaultId = fallbackVoiceId(ttsConfig);
    const inLibrary = library.find((voice) => voice.voiceId === defaultId);
    const catalog = await cachedVoiceInfo(store, ttsConfig.breezeApiKey);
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
    const catalogUrl = (await cachedVoiceInfo(store, ttsConfig.breezeApiKey)).get(voiceId)?.previewUrl ?? null;
    const libUrl = ttsConfig.ttsVoiceLibrary.find((voice) => voice.voiceId === voiceId)?.previewUrl ?? null;
    const knownUrl = catalogUrl ?? libUrl;
    const cacheKey = `${await voiceListKeyHash(ttsConfig.breezeApiKey)}:${voiceId}:${knownUrl ?? ""}`;
    const hit = sampleCache.get(cacheKey);
    if (hit && Date.now() - hit.at < SAMPLE_CACHE_TTL_MS) {
      sampleCache.delete(cacheKey);
      sampleCache.set(cacheKey, hit);
      return c.body(hit.audio.bytes, 200, { "content-type": hit.audio.contentType, "cache-control": "private, max-age=86400" });
    }
    try {
      let pending = pendingSamples.get(cacheKey);
      if (!pending) {
        pending = fetchVoiceSample(store, ttsConfig.breezeApiKey, voiceId, deps.ttsFetch, knownUrl)
          .then(audio => {
            if (!audio) return null;
            sampleBytes += audio.bytes.length - (sampleCache.get(cacheKey)?.audio.bytes.length ?? 0);
            sampleCache.delete(cacheKey);
            sampleCache.set(cacheKey, { audio, at: Date.now() });
            while (sampleCache.size > SAMPLE_CACHE_MAX || sampleBytes > SAMPLE_CACHE_BYTES) {
              const oldest = sampleCache.keys().next().value!;
              sampleBytes -= sampleCache.get(oldest)!.audio.bytes.length;
              sampleCache.delete(oldest);
            }
            return audio;
          }).finally(() => pendingSamples.delete(cacheKey));
        pendingSamples.set(cacheKey, pending);
      }
      const audio = await pending;
      if (!audio) return c.json({ error: "这个声音没有样音", code: "no_sample" }, 404);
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
    const generation = await captureScriptGeneration(store, c.req.param("id"));
    const doc = await loadScript(store, generation.id);
    await assertScriptGenerationCurrent(store, generation);
    const checkGeneration = () => {
      if (!isCurrentScriptGeneration(store, generation)) throw new ScriptUnavailableError();
    };
    if (!doc) return c.json({ error: "未找到该剧本" }, 404);
    const pid = c.req.param("pid");
    const readIndex = getScriptReadIndex(doc);
    const paragraph = readIndex.paragraphById.get(pid);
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

    // 只读剧本、标注及已完成的说戏；命中音频时绝不发模型请求。
    const text = performanceText(paragraph);
    const directConfig = resolveTaskConfig(config, settings, "direct");
    const annotated = async (): Promise<Reading | null> => {
      const annId = await annotationCacheIdentity(doc);
      const { key: annKey, doc: ann, scriptCurrent } = await loadAnnotationCache(store, doc.id, annId);
      if (!scriptCurrent) throw new ScriptUnavailableError();
      const item = annotationJobs.get(annKey)?.item(pid) ?? ann?.items[pid] ?? null;
      const offset = readIndex.offsetById.get(pid) ?? -1;
      const previous = offset > 0 ? doc.paragraphs[offset - 1] : undefined;
      const built = buildTtsRequest(text, item, exchangeAt(paragraph, previous));
      if (!built) return null;
      const request = { ...built, speed: lineSpeed(roleSpeed, built.text) };
      const entry = openingEntry(text) ?? item?.entry;
      // 两处相同的「好」也可能有截然相反的潜台词。首版只给原句兜底，导演版仍按实际合成参数共享。
      const repeated = ttsConfig.ttsDirector && readIndex.repeatedDialogueTexts.has(paragraph.text);
      const key = await ttsCacheKey(doc.id, lineConfig, request, repeated ? pid : undefined);
      return { request, key, pacing: entry ? { entry, gap: 1 } : undefined };
    };
    const directed = async (d: LineDirection | null): Promise<Reading | null> => {
      const take = d && directedTtsRequest(text, paragraph.role, d.line, d.beat);
      if (!take || Array.from(take.request.text).length > TTS_MAX_TEXT_CHARS) return null;
      const request = { ...take.request, speed: directedSpeed(roleSpeed, take.request.text, take.pace) };
      return { request, key: await ttsCacheKey(doc.id, lineConfig, request), pacing: { entry: take.entry, gap: take.gap } };
    };
    const quick = await annotated();
    if (!quick) return c.json({ error: "这句没有可朗读的文字" }, 422);
    if (Array.from(quick.request.text).length > TTS_MAX_TEXT_CHARS) {
      return c.json({ error: "这句台词太长,无法朗读", code: "tts_text_too_long" }, 422);
    }
    const identity = c.get("identity");
    const limit = identity.isAdmin ? 0 : ttsConfig.dailyTtsLimit;
    const lookup = async (key: string): Promise<LineAudio | null> => {
      checkGeneration();
      const running = ttsJobs.running(store, key);
      if (running) return { job: running };
      const cached = ttsJobs.fallback(store, key) ?? await loadTtsAudio(store, key);
      return cached ? { audio: cached } : null;
    };
    const save = async (key: string, audio: TtsAudio): Promise<boolean> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await withCurrentScriptGeneration(store, generation, () => saveTtsAudio(store, key, lineConfig, audio));
          return true;
        } catch (error) {
          if (error instanceof ScriptUnavailableError) return false;
        }
      }
      console.warn("[tts] 缓存落盘失败，尝试短时内存交付", doc.id, pid);
      return ttsJobs.remember(generation, key, audio);
    };
    const open = (request: TtsRequest) => (signal: AbortSignal) => {
      checkGeneration();
      return openSpeechStream(lineConfig, request, deps.ttsFetch, signal);
    };

    // 只有普通对白才把突然出现的混响、电话滤镜当作瑕疵。
    const checkAmbience = (request: TtsRequest) => !request.crying &&
      !/电话|广播|混响|回声|对讲机|画外|远处|隔着|耳语|气声|音效/u.test(request.instructions + splitStageCues(text).cues.join("，"));

    // 冷场只把原有候选中的一遍留给导演。首版成功、排戏完成且有空位才补录；
    // 两版各有内容键，绝不改写已发出去的票据，也不追加扣费或挤占最后一路。
    const refine = async (planned: Promise<Reading | null>, original: SpeechFeatures) => {
      const take = await planned;
      if (!take || take.key === quick.key || !isCurrentScriptGeneration(store, generation)) return;
      // 每场常有好几句同时排完。两路套餐可依次补录；排队时不占用内容锁，点播仍能先走。
      const lanes = await ttsPlaybackConcurrency(lineConfig, deps.ttsFetch);
      if (lanes < 2) return;
      const controller = new AbortController();
      const release = await ttsGate.acquire(lanes, "refine", undefined, undefined, controller);
      try {
        if (ttsLocks.has(store, take.key)) return;
        await ttsLocks.run(store, take.key, async () => {
          if (await lookup(take.key)) return;
          const current = resolveTtsConfig(config, await getSettings(store));
          if (!current.ttsDirector || current.ttsCandidates < 2 || current.breezeApiKey !== lineConfig.breezeApiKey ||
            current.ttsModel !== lineConfig.ttsModel || !isAllowedVoice(current, lineConfig.ttsVoiceId)) return;
          controller.signal.throwIfAborted();
          const upstream = await open(take.request)(controller.signal);
          if (!isCurrentScriptGeneration(store, generation)) {
            void upstream.body.cancel().catch(() => {});
            return;
          }
          const job = relayTtsAudio(upstream.contentType, upstream.body, TTS_MAX_AUDIO_BYTES, async (audio) => {
            if (!audio || avoidDamagedTake(take.request.text, upstream.features(), original, checkAmbience(take.request))) return;
            await save(take.key, audio);
          });
          // 补录完成并保存前，播放器只能看到已经可用的首版。
          await job.done;
        });
      } finally {
        release();
      }
    };

    const signal = c.req.raw.signal;
    const refinementId = generation.epoch + "|" + quick.key;
    let reading = quick;
    const start = async (ready: Reading | null): Promise<LineAudio> => {
      checkGeneration();
      signal.throwIfAborted();
      const waitMs = checkTtsRateLimit(c);
      if (waitMs) throw new TtsRateLimitError(waitMs);

      // 必须先原子地占到额度再发起任何付费任务，包括后台排戏。任务接手前出错或命中缓存都退回。
      const quota = await consumeQuota(store, identity.slug, "tts", limit);
      if (!quota.ok) throw new TtsQuotaError(`今日示范朗读已达上限(${quota.limit} 句),明天再来`);
      const refund = async () => {
        if (quota.charged) await refundQuota(store, identity.slug, "tts", quota.day);
      };
      let handedOff = false;
      try {
        checkGeneration();
        signal.throwIfAborted();
        let plan: Promise<Reading | null> | undefined;
        if (ttsConfig.ttsDirector && !ready) {
          plan = director.forLine(doc, paragraph.index, directConfig, { generation, prefetch: false, live: true })
            .then(directed).catch(error => {
              if (!(error instanceof ScriptUnavailableError)) console.warn("[tts] 预排失败", doc.id, pid);
              return null;
            });
          // 排戏可能恰好已完成。只让出一轮事件循环，不等网络。
          const immediate = await Promise.race([plan, new Promise<undefined>(resolve => setTimeout(resolve, 0))]);
          if (immediate !== undefined) {
            reading = immediate ?? quick;
            plan = undefined;
          }
        }
        const { key, request } = reading;
        const synthesize = async (): Promise<LineAudio> => {
          checkGeneration();
          signal.throwIfAborted();
          const lanes = await ttsPlaybackConcurrency(lineConfig, deps.ttsFetch);
          const upstream = await openGatedSpeech(ttsGate, lanes, priority, open(request), undefined, signal);
          if (!isCurrentScriptGeneration(store, generation)) {
            void upstream.body.cancel().catch(() => {});
            throw new ScriptUnavailableError();
          }
          const spares = request.crying ? 0 : ttsConfig.ttsCandidates - 1;
          const reserved = plan && spares > 0 ? plan : undefined;
          const more = Array.from({ length: spares - (reserved ? 1 : 0) }, () => openGatedSpeech(ttsGate, lanes, "spare", open(request)));
          const choose = (takes: SpeechFeatures[]) =>
            chooseSteadiestTake(store, lineConfig.ttsVoiceId, request.text, takes, request.speed, checkAmbience(request));
          let original: SpeechFeatures | undefined;
          const job = relayTtsTakes(upstream, more, TTS_MAX_AUDIO_BYTES, choose, async (audio, error, selected) => {
            if (!audio) console.warn(`[tts] ${doc.id}/${pid} ${error instanceof Error ? error.message : String(error)}`);
            if (!audio || !await save(key, audio)) await refund();
            else if (reserved) original = selected?.features();
          });
          ttsJobs.track(store, key, job);
          handedOff = true;
          if (reserved) {
            refinements.add(refinementId);
            void job.done.then(() => original ? refine(reserved, original) : undefined)
              .catch(() => {}) // 可选的一遍失败不影响已交付的整句
              .finally(() => refinements.delete(refinementId));
          }
          if (reading !== quick && (!quota.charged || quota.used < quota.limit)) {
            director.prefetchNext(doc, paragraph.index, directConfig, generation);
          }
          return { job };
        };
        // 只有刚赶上本轮排戏的请求会在扣额后换键。重查新键，复用其他句子的合成。
        if (!ready && reading !== quick) {
          return await ttsLocks.run(store, key, async () => (await lookup(key)) ?? synthesize(), { signal });
        }
        return await synthesize();
      } finally {
        if (!handedOff) await refund();
      }
    };

    let line: LineAudio;
    try {
      // 在句锁内读导演状态。相同台词的首版和导演版共用这把锁，内容相同的导演版另按音频键去重。
      line = await lineLocks.run(store, refinementId, async () => {
        const ready = ttsConfig.ttsDirector
          ? await director.forLine(doc, paragraph.index, directConfig, { generation, cachedOnly: true, live: true }).then(directed)
          : null;
        if (ready) {
          const hit = await lookup(ready.key);
          if (hit) {
            reading = ready;
            return hit;
          }
        }
        const fallback = await lookup(quick.key);
        if (fallback) return fallback;
        if (!ready) return start(null);
        reading = ready;
        return ttsLocks.run(store, ready.key, async () => (await lookup(ready.key)) ?? start(ready), { signal });
      }, { signal });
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

    checkGeneration();
    // 新播放器要 JSON:换一张播放票据,交给 <audio src> 边下边播;老页面直接收音频
    if ((c.req.header("accept") ?? "").includes("application/json")) {
      // entry/gap:导演给的接话方式和段落停顿倍数,前端连读按它定句间停顿
      return c.json({
        src: `/api/tts/play/${ttsJobs.issueTicket(store, reading.key, Date.now(), generation)}`,
        cached: "audio" in line, streaming: "job" in line, refining: reading === quick && refinements.has(refinementId), ...reading.pacing,
      });
    }
    if ("audio" in line) return audioResponse(c, line.audio);
    return c.body(line.job.open(), 200, { "content-type": line.job.contentType, "cache-control": "no-store" });
  });

  /** 凭票据取音频(免登录头,见 TtsJobRegistry):合成中的边到边给,合成完的从缓存给并支持 Range */
  app.get("/play/:ticket", async (c) => {
    const ticket = ttsJobs.redeem(c.req.param("ticket"));
    const gone = () => c.json({ error: "音频链接已失效,请重新播放", code: "tts_expired" }, 404);
    if (!ticket || ticket.store !== store) return gone();
    const job = ttsJobs.running(ticket.store, ticket.key);
    if (job) return c.body(job.open(), 200, { "content-type": job.contentType, "cache-control": "no-store" });
    const audio = ttsJobs.fallback(store, ticket.key) ?? await loadTtsAudio(ticket.store, ticket.key);
    return audio && ttsJobs.redeem(c.req.param("ticket")) ? audioResponse(c, audio) : gone();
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
