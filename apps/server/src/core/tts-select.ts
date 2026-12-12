import { getJson, putJson, type KVStore } from "../storage/types.ts";
import { ScopedSerialLock } from "./serial-lock.ts";

/**
 * 示范朗读「多合成一遍、挑稳的那遍」。Breeze 每句独立采样,同一请求合成两遍,
 * 音高中位数能差两个半音、语速差一成多(《宴行止》争执段实测:句间音高起伏有一半是这种随机),
 * 连读起来就是这句忽然尖、下句忽然沉,这句忽然赶、下句忽然拖。
 * 每句多合成一遍,两遍都量一下语速/音高/发声力度,存缓存的是离这个声音「常态」更近的那遍;
 * 常态 = 这个声音最近合成的几十遍的中位数(合格的几遍都记进去,不偏向被挑中的)。
 * 实测(18 句 × 12 遍模拟连读):同角色相邻句音高差 3.0 → 2.1 半音,相邻句语速差 26% → 22%;
 * 合成三遍再好一点(1.75 半音 / 20%),额度花三倍。
 */

/** 分析用 8kHz:24kHz 每 3 个样本取平均,基频和语速够用,计算量小 9 倍 */
const RATE = 8000;
const HOP = 80; // 10ms
const WIN = 320; // 40ms
const MIN_LAG = RATE / 500;
const MAX_LAG = Math.ceil(RATE / 70);
/** 比整句最响处低 35dB 以内算有声;停顿超过 200ms 不算说话时间 */
const VOICED_RANGE_DB = 35;
const VOICED_FLOOR_DB = -55;
const MAX_GAP_FRAMES = 20;
/** 自相关峰值够高才当作有基频的帧 */
const PITCH_CLARITY = 0.55;
/** 最多分析 60 秒(单句音频上限之内) */
const MAX_SAMPLES = RATE * 60;
/** 累计至少 1ms 满幅的原始 PCM 才算削波,避免一次触顶就排除情绪强烈的读法 */
const CLIP_SAMPLES = 24;

export interface SpeechFeatures {
  /** 说话时长(秒):首尾静音和超过 200ms 的停顿不算 */
  voicedSec: number;
  /** 音高中位数,以 100Hz 为 0 的半音数;没测出基频为 null */
  pitch: number | null;
  /** 发声力度:高频(一阶差分)对全频能量比的 dB 中位数,越大越"用力";响度拉平不影响它 */
  effort: number | null;
  /** 在拉平响度前已发生的数字削波,后级限幅无法还原 */
  clipped?: boolean;
  /** 连续说话期间最低的低频能量占比，短到无法测量时省略 */
  lowBandDb?: number;
  /** 至少两次停口后都有明显拖尾 */
  repeatedTails?: boolean;
  /** 起音到收声的跨度及其中超过 200ms 的空隙数，不算首尾空白 */
  spanSec?: number;
  pauses?: number;
}

/** 边收 s16le 24kHz PCM 边降采样存下,收完一次算特征(句子短,存 8kHz 样本最多几百 KB) */
export class SpeechAnalyzer {
  private samples = new Float32Array(RATE * 8);
  private length = 0;
  private oddByte: number | null = null;
  private acc = 0;
  private accCount = 0;
  private fullScale = 0;

  push(bytes: Uint8Array): void {
    let i = 0;
    if (this.oddByte !== null && bytes.length > 0) {
      this.add(toSample(this.oddByte, bytes[0]));
      this.oddByte = null;
      i = 1;
    }
    for (; i + 1 < bytes.length; i += 2) this.add(toSample(bytes[i], bytes[i + 1]));
    if (i < bytes.length) this.oddByte = bytes[i];
  }

  /** 原样透传 PCM、顺路分析的流 */
  stream(): TransformStream<Uint8Array, Uint8Array> {
    return new TransformStream({
      transform: (chunk, controller) => {
        this.push(chunk);
        controller.enqueue(chunk);
      },
    });
  }

  finish(): SpeechFeatures {
    const features = analyzeSpeech(this.samples.subarray(0, this.length));
    if (this.fullScale >= CLIP_SAMPLES) features.clipped = true;
    return features;
  }

  private add(sample: number): void {
    if (Math.abs(sample) >= 32767 / 32768) this.fullScale++;
    this.acc += sample;
    if (++this.accCount < 3) return;
    if (this.length < MAX_SAMPLES) {
      if (this.length === this.samples.length) {
        const grown = new Float32Array(Math.min(MAX_SAMPLES, this.samples.length * 2));
        grown.set(this.samples);
        this.samples = grown;
      }
      this.samples[this.length++] = this.acc / 3;
    }
    this.acc = 0;
    this.accCount = 0;
  }
}

/** 用 750ms 窗口看低频占比，按 10ms 滑动。12 点滑动平均代替 FFT，
 * 只看其中有 400ms 以上较响语音的窗口，避免把停顿中的叹气当成电话音。 */
function weakestLowBand(x: Float32Array, db: Float32Array, level: number): number | undefined {
  const window = 75, width = 12;
  if (db.length < window) return;
  const threshold = Math.max(level - 23, VOICED_FLOOR_DB);
  const bass = new Float64Array(window);
  const full = new Float64Array(window);
  let sum = 0, low = 0, total = 0, active = 0, weakest = Infinity;
  for (let f = 0; f < db.length; f++) {
    const slot = f % window;
    low -= bass[slot];
    total -= full[slot];
    bass[slot] = full[slot] = 0;
    for (let i = f * HOP; i < (f + 1) * HOP; i++) {
      sum += x[i] - (i >= width ? x[i - width] : 0);
      bass[slot] += sum * sum;
      full[slot] += x[i] * x[i];
    }
    low += bass[slot];
    total += full[slot];
    if (db[f] > threshold) active++;
    if (f >= window && db[f - window] > threshold) active--;
    if (f + 1 >= window && active >= 40 && total > 0) weakest = Math.min(weakest, low / total);
  }
  return Number.isFinite(weakest) ? 10 * Math.log10(Math.max(weakest / (width * width), 1e-12)) : undefined;
}

/** 对话停口后 100–300ms 仍有明显声音，300–500ms 缓慢衰减。要求至少两次，
 * 避免拿单次换气、拖长一个尾字、固定底噪或突然静音作判断。 */
function repeatedTails(db: Float32Array, level: number): boolean {
  let count = 0;
  for (let i = 0; i < db.length;) {
    const start = i++;
    if (db[start] >= level - 15) continue;
    while (i < db.length && db[i] < level - 15) i++;
    if (i - start < 40 || start < 10 || !db.subarray(Math.max(0, start - 30), start).some(v => v >= level - 10)) continue;
    const early = median([...db.subarray(start + 10, start + 30)]);
    const late = median([...db.subarray(start + 30, Math.min(i, start + 50))]);
    const drop = early - late;
    if (early > level - 29 && drop > 1 && drop < 12) count++;
    if (count >= 2) return true;
  }
  return false;
}

export function analyzeSpeech(x: Float32Array): SpeechFeatures {
  const frames = x.length >= WIN ? Math.floor((x.length - WIN) / HOP) + 1 : 0;
  const db = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * HOP; i < f * HOP + WIN; i++) sum += x[i] * x[i];
    db[f] = 10 * Math.log10(sum / WIN + 1e-12);
  }
  let maxDb = -Infinity;
  for (const v of db) maxDb = Math.max(maxDb, v);
  const threshold = Math.max(maxDb - VOICED_RANGE_DB, VOICED_FLOOR_DB);
  const voiced = Array.from(db, (v) => v > threshold);
  const first = voiced.indexOf(true);
  if (first < 0) return { voicedSec: 0, pitch: null, effort: null };
  const last = voiced.lastIndexOf(true);

  let speak = 0;
  let pauses = 0;
  let gap = 0;
  for (let f = first; f <= last; f++) {
    if (voiced[f]) {
      if (gap > MAX_GAP_FRAMES) pauses++;
      speak += 1 + (gap <= MAX_GAP_FRAMES ? gap : 0);
      gap = 0;
    } else gap++;
  }

  const pitches: number[] = [];
  const efforts: number[] = [];
  const frame = new Float32Array(WIN);
  for (let f = first; f <= last; f++) {
    if (!voiced[f]) continue;
    let mean = 0;
    for (let i = 0; i < WIN; i++) mean += x[f * HOP + i];
    mean /= WIN;
    let energy = 0;
    let diff = 0;
    for (let i = 0; i < WIN; i++) {
      frame[i] = x[f * HOP + i] - mean;
      energy += frame[i] * frame[i];
      if (i) diff += (frame[i] - frame[i - 1]) ** 2;
    }
    if (energy <= 0) continue;
    efforts.push(10 * Math.log10(diff / energy + 1e-12));
    let bestLag = 0;
    let best = -Infinity;
    for (let lag = MIN_LAG; lag < MAX_LAG; lag++) {
      let ac = 0;
      for (let i = 0; i + lag < WIN; i++) ac += frame[i] * frame[i + lag];
      if (ac > best) {
        best = ac;
        bestLag = lag;
      }
    }
    if (best / energy > PITCH_CLARITY) pitches.push(12 * Math.log2(RATE / bestLag / 100));
  }
  // 用第 95 百分位估计正常重读的响度，避免某一次爆破音抬高所有门限。
  const level = db.slice().sort()[Math.floor((frames - 1) * 0.95)];
  return {
    // 有直流偏移的平线也会超过能量门限,但去掉均值后整段没有交流分量。
    voicedSec: efforts.length ? speak / 100 : 0,
    pitch: pitches.length > 5 ? median(pitches) : null,
    effort: efforts.length ? median(efforts) : null,
    lowBandDb: weakestLowBand(x, db, level),
    repeatedTails: repeatedTails(db, level),
    spanSec: (last - first + 1) / 100, pauses,
  };
}

const VOICE_EVENT = /\[(?:笑|叹气|咳嗽|清嗓子)\]/gu;

/** 要读的字数:汉字、字母数字串各算一个音节单位,标点和 Breeze 声音事件不算 */
export function speechUnits(text: string): number {
  const words = text.replace(VOICE_EVENT, " ");
  return (words.match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? []).length;
}

/** 每秒字数(按 speechUnits 算) */
export function speechRate(text: string, features: SpeechFeatures): number | null {
  const units = speechUnits(text);
  return units && features.voicedSec > 0.3 ? units / features.voicedSec : null;
}

/** 一遍合成的三个维度:log(每秒字数)、音高(半音)、力度(dB) */
export type SpeechPoint = [logRate: number | null, pitch: number | null, effort: number | null];

/** speed 是请求的语速倍数:每秒字数折算回 1 倍速,各档语速合成的才能放进同一个声音常态里比 */
export function speechPoint(text: string, features: SpeechFeatures, speed = 1): SpeechPoint {
  const rate = speechRate(text, features);
  return [rate ? Math.log(rate / speed) : null, features.pitch, features.effort];
}

/** 声音常态:最近这么多遍的中位数;攒够 MIN_PROFILE 遍才拿来挑 */
const PROFILE_SIZE = 60;
const MIN_PROFILE = 8;
/** 各维度的尺度下限(中位数绝对偏差太小时),大致是"听得出差别"的量:语速 8%、音高 1 个半音、力度 1dB */
const SCALE_FLOOR: SpeechPoint = [0.08, 1, 1];
/** 换掉已经播过的那遍要明显更稳才换,免得来回差不多也换 */
const SWITCH_MARGIN = 0.3;

/** v3:每秒字数按 1 倍速折算(v2 是全剧固定 0.9 倍速时量的,留着会让挑选偏向快的那遍) */
const VOICE_PROFILE_VERSION = 3;

export interface VoiceProfile {
  v: typeof VOICE_PROFILE_VERSION;
  points: SpeechPoint[];
}

const profileKey = (voiceId: string) => `ttsprofile:${voiceId}`;
/** 同一个声音的常态读改写串行;跨进程(多实例)丢一两遍无所谓,常态只是个大概 */
const profileLocks = new ScopedSerialLock<KVStore, string>();

export async function loadVoiceProfile(store: KVStore, voiceId: string): Promise<VoiceProfile> {
  const hit = await getJson<VoiceProfile>(store, profileKey(voiceId));
  return hit?.v === VOICE_PROFILE_VERSION && Array.isArray(hit.points) ? hit : { v: VOICE_PROFILE_VERSION, points: [] };
}

/** 仅在同句同音色有可信对照时避开异常遍。低频要绝对偏弱且比对照低很多，
 * 如此不会单因儿童声线偏高或本来就带电话效果而换遍。 */
export function avoidDamagedTake(text: string, candidate: SpeechFeatures, reference: SpeechFeatures, checkAmbience = true): boolean {
  const units = speechUnits(text);
  const tooShort = (f: SpeechFeatures) => !f.voicedSec || (units >= 5 && f.voicedSec < Math.min(units / 18, 5));
  if (tooShort(reference) || reference.clipped) return false;
  if (tooShort(candidate) || candidate.clipped) return true;
  if (!checkAmbience || reference.repeatedTails || (reference.lowBandDb ?? 0) < -15) return false;
  if (candidate.repeatedTails) return true;
  if (candidate.lowBandDb !== undefined && reference.lowBandDb !== undefined &&
    candidate.lowBandDb < -15 && candidate.lowBandDb < reference.lowBandDb - 9) return true;
  const span = candidate.spanSec, base = reference.spanSec;
  if (text.search(VOICE_EVENT) >= 0) {
    // 短应答注明了叹气或咳嗽，某一遍却只有紧挨着的几个字。优先留下有独立动作、时长也充足的一遍。
    return span !== undefined && base !== undefined && candidate.pauses === 0 && (reference.pauses ?? 0) > 0 &&
      span < Math.min(units / 8 + 0.3, base * 0.6);
  }
  // 模型有时在普通对白里连添几口气。明确的留白、慢读和单次换气不因此扣分。
  const pauses = candidate.pauses ?? 0;
  const extra = pauses - (reference.pauses ?? 0);
  const fragmented = extra >= 3 || (extra > 0 && pauses >= 4 && units <= 3 * pauses);
  if (span && base && fragmented && span > base * 1.6 && span - base > 1.5 && !/…|\.{3}|——/u.test(text)) return true;
  // 连读过快且高频能量骤降时，轻声字容易听不清。只看有足够音节、且对照读得更清晰的句子。
  if (units >= 10 && units / candidate.voicedSec > 9 && candidate.voicedSec < reference.voicedSec &&
    candidate.effort !== null && reference.effort !== null && candidate.effort < reference.effort - 6) return true;
  return units >= 8 && candidate.voicedSec > Math.max(units / 2, 2 * reference.voicedSec);
}

/**
 * 同一句合成的几遍里挑离这个声音常态最近的一遍,返回下标(第 0 遍是边合成边播出去的那遍);
 * 先剔除无声、时长异常短或削波的异常遍,新声音也能选。时长判断只看够长的台词,留足快嘴和短促应答的空间。
 * 每个正常版本都记进常态(最新的在后,只留最近 PROFILE_SIZE 遍)。
 */
export function chooseSteadiestTake(store: KVStore, voiceId: string, text: string, takes: SpeechFeatures[], speed = 1, checkAmbience = true): Promise<number> {
  const units = speechUnits(text);
  // 折算回 1 倍速超过每秒 14 字才作可疑短片段处理。最多取开头 60 秒分析,对长独白保守地只检查前 5 秒。
  const minimumSec = units >= 5 ? Math.min(units / (14 * speed), 5) : 0;
  const audible = takes.map((features, index) => ({ features, index }))
    .filter(({ features }) => features.voicedSec > 0);
  if (!audible.length) return Promise.resolve(0);
  const complete = audible.filter(({ features }) => features.voicedSec >= minimumSec);
  if (!complete.length) return Promise.resolve(audible[0].index);
  const intact = complete.filter(({ features }) => !features.clipped);
  if (!intact.length) return Promise.resolve(complete[0].index);
  const clean = intact.filter(({ features }) =>
    !intact.some(other => other.features !== features && avoidDamagedTake(text, features, other.features, checkAmbience)));
  if (!clean.length) return Promise.resolve(intact[0].index);
  // 语音事件有意偏离平常音高、语速,不拿笑声或叹气训练说话基准,也不把更有表现力的那遍换掉。
  if (text.search(VOICE_EVENT) >= 0) return Promise.resolve(clean[0].index);
  const points = clean.map(({ features }) => speechPoint(text, features, speed));
  return profileLocks.run(store, voiceId, async () => {
    const profile = await loadVoiceProfile(store, voiceId);
    const pick = pickSteadiest(points, profile);
    const measured = points.filter((point) => point.some((value) => value !== null));
    if (measured.length) {
      profile.points = [...profile.points, ...measured].slice(-PROFILE_SIZE);
      await putJson(store, profileKey(voiceId), profile);
    }
    return clean[pick].index;
  });
}

/**
 * 候选里挑离常态最近的,返回下标。第 0 个是边合成边播出去的那遍,别的要近出 SWITCH_MARGIN 才换;
 * 常态还没攒够就保留测得有效特征的第一遍。
 */
export function pickSteadiest(candidates: SpeechPoint[], profile: VoiceProfile): number {
  const valid = candidates.map((point, index) => ({ point, index }))
    .filter(({ point }) => point.some(value => value !== null));
  if (valid.length < 2 || profile.points.length < MIN_PROFILE) return valid[0]?.index ?? 0;
  const center: (number | null)[] = [];
  const scale: number[] = [];
  for (let d = 0; d < 3; d++) {
    const values = profile.points.map((p) => p[d]).filter((v): v is number => v !== null);
    // 轻声台词可能量不出音高,短应答也常量不出语速。只比大家共有的维度,少测一项不该自动少一笔偏差。
    if (values.length < MIN_PROFILE || valid.some(({ point }) => point[d] === null)) {
      center.push(null);
      scale.push(1);
      continue;
    }
    const m = median(values);
    center.push(m);
    scale.push(Math.max(1.4826 * median(values.map((v) => Math.abs(v - m))), SCALE_FLOOR[d]!));
  }
  // 没有共同维度就保留首遍。
  const distance = (p: SpeechPoint) => {
    let sum = 0;
    for (let d = 0; d < 3; d++) {
      const c = center[d];
      const v = p[d];
      if (c === null || v === null) continue;
      sum += Math.abs(v - c) / scale[d]!;
    }
    return sum;
  };
  let best = valid[0];
  let bestDistance = distance(best.point);
  for (const candidate of valid.slice(1)) {
    const d = distance(candidate.point);
    if (d < bestDistance - SWITCH_MARGIN) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best.index;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function toSample(lo: number, hi: number): number {
  const v = lo | (hi << 8);
  return (v >= 0x8000 ? v - 0x10000 : v) / 32768;
}
