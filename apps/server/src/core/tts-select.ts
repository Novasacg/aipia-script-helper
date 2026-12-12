import { getJson, putJson, type KVStore } from "../storage/types.ts";
import { ScopedSerialLock } from "./serial-lock.ts";

/**
 * 示范朗读「多合成一遍、挑稳的那遍」。Breeze 每句独立采样,同一请求合成两遍,
 * 音高中位数能差两个半音、语速差一成多(《宴行止》争执段实测:句间音高起伏有一半是这种随机),
 * 连读起来就是这句忽然尖、下句忽然沉,这句忽然赶、下句忽然拖。
 * 每句多合成一遍,两遍都量一下语速/音高/发声力度,存缓存的是离这个声音「常态」更近的那遍;
 * 常态 = 这个声音最近合成的几十遍的中位数(两遍都记进去,不偏向被挑中的)。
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

export interface SpeechFeatures {
  /** 说话时长(秒):首尾静音和超过 200ms 的停顿不算 */
  voicedSec: number;
  /** 音高中位数,以 100Hz 为 0 的半音数;没测出基频为 null */
  pitch: number | null;
  /** 发声力度:高频(一阶差分)对全频能量比的 dB 中位数,越大越"用力";响度拉平不影响它 */
  effort: number | null;
}

/** 边收 s16le 24kHz PCM 边降采样存下,收完一次算特征(句子短,存 8kHz 样本最多几百 KB) */
export class SpeechAnalyzer {
  private samples = new Float32Array(RATE * 8);
  private length = 0;
  private oddByte: number | null = null;
  private acc = 0;
  private accCount = 0;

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
    return analyzeSpeech(this.samples.subarray(0, this.length));
  }

  private add(sample: number): void {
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
  let gap = 0;
  for (let f = first; f <= last; f++) {
    if (voiced[f]) {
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
  return {
    voicedSec: speak / 100,
    pitch: pitches.length > 5 ? median(pitches) : null,
    effort: efforts.length ? median(efforts) : null,
  };
}

/** 要读的字数:汉字、字母数字串各算一个音节单位,标点和空格不算 */
export function speechUnits(text: string): number {
  return (text.match(/\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? []).length;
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

/**
 * 同一句合成的几遍里挑离这个声音常态最近的一遍,返回下标(第 0 遍是边合成边播出去的那遍);
 * 每遍都记进常态(最新的在后,只留最近 PROFILE_SIZE 遍)。
 */
export function chooseSteadiestTake(store: KVStore, voiceId: string, text: string, takes: SpeechFeatures[], speed = 1): Promise<number> {
  const points = takes.map((features) => speechPoint(text, features, speed));
  return profileLocks.run(store, voiceId, async () => {
    const profile = await loadVoiceProfile(store, voiceId);
    const pick = pickSteadiest(points, profile);
    const measured = points.filter((point) => point.some((value) => value !== null));
    if (measured.length) {
      profile.points = [...profile.points, ...measured].slice(-PROFILE_SIZE);
      await putJson(store, profileKey(voiceId), profile);
    }
    return pick;
  });
}

/**
 * 候选里挑离常态最近的,返回下标。第 0 个是边合成边播出去的那遍,别的要近出 SWITCH_MARGIN 才换;
 * 常态还没攒够就不挑,留第 0 个。
 */
export function pickSteadiest(candidates: SpeechPoint[], profile: VoiceProfile): number {
  if (candidates.length < 2 || profile.points.length < MIN_PROFILE) return 0;
  const center: (number | null)[] = [];
  const scale: number[] = [];
  for (let d = 0; d < 3; d++) {
    const values = profile.points.map((p) => p[d]).filter((v): v is number => v !== null);
    if (values.length < MIN_PROFILE) {
      center.push(null);
      scale.push(1);
      continue;
    }
    const m = median(values);
    center.push(m);
    scale.push(Math.max(1.4826 * median(values.map((v) => Math.abs(v - m))), SCALE_FLOOR[d]!));
  }
  // 一个维度都没量出来的(没声音、量不准)不算稳
  const distance = (p: SpeechPoint) => {
    let sum = 0;
    let measured = 0;
    for (let d = 0; d < 3; d++) {
      const c = center[d];
      const v = p[d];
      if (c === null || v === null) continue;
      sum += Math.abs(v - c) / scale[d]!;
      measured++;
    }
    return measured ? sum : Infinity;
  };
  let best = 0;
  let bestDistance = distance(candidates[0]!);
  for (let i = 1; i < candidates.length; i++) {
    const d = distance(candidates[i]!);
    if (d < bestDistance - SWITCH_MARGIN) {
      best = i;
      bestDistance = d;
    }
  }
  return best;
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
