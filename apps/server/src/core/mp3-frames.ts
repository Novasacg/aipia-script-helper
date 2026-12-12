/**
 * MP3 帧级处理(制作台导出用):不解码、不重编码,直接按帧拼接。
 * 示范朗读流水线出来的每一句都是同一套参数(lamejs:MPEG-2 Layer III、24 kHz 单声道、96 kbps,
 * 每帧 576 个样本 = 24 ms、288 字节,不带 Xing 头,main_data_begin 实测都是 0),
 * 所以「静音帧 + 这句的帧 + 静音帧 + 下一句的帧……」直接接起来就是一条完整的 MP3:
 * 没有二次压缩的音质损失,拼一本几乎不花 CPU;时长按帧数算,精确到一帧。
 * 音量改每帧 side info 里的 global_gain(mp3gain 的做法):一档 = 2^(1/4) 倍振幅 ≈ 1.5 dB。
 */

export interface Mp3Info {
  /** 1 = MPEG-1,2 = MPEG-2,2.5 = MPEG-2.5 */
  version: 1 | 2 | 2.5;
  sampleRate: number;
  channels: 1 | 2;
  samplesPerFrame: number;
}

export interface Mp3Frame {
  offset: number;
  length: number;
}

export interface ParsedMp3 {
  info: Mp3Info;
  frames: Mp3Frame[];
}

/** global_gain 一档的分贝数(20·log10(2^0.25)) */
export const GAIN_STEP_DB = 1.5;

const BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const SAMPLE_RATES: Record<string, number[]> = {
  "1": [44100, 48000, 32000],
  "2": [22050, 24000, 16000],
  "2.5": [11025, 12000, 8000],
};

interface FrameHeader extends Mp3Info {
  length: number;
  crc: boolean;
}

/** 解析一个 Layer III 帧头;不是合法帧头返回 null */
function readHeader(bytes: Uint8Array, at: number): FrameHeader | null {
  if (at + 4 > bytes.length) return null;
  const b1 = bytes[at + 1]!, b2 = bytes[at + 2]!, b3 = bytes[at + 3]!;
  if (bytes[at] !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const versionBits = (b1 >> 3) & 3;
  if (versionBits === 1 || ((b1 >> 1) & 3) !== 1) return null; // 保留版本 / 不是 Layer III
  const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
  const bitrateIndex = b2 >> 4;
  const rateIndex = (b2 >> 2) & 3;
  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null; // 自由码率 / 非法
  const bitrate = (version === 1 ? BITRATES_V1 : BITRATES_V2)[bitrateIndex]! * 1000;
  const sampleRate = SAMPLE_RATES[String(version)]![rateIndex]!;
  const padding = (b2 >> 1) & 1;
  const samplesPerFrame = version === 1 ? 1152 : 576;
  const length = Math.floor((samplesPerFrame / 8) * bitrate / sampleRate) + padding;
  return { version, sampleRate, channels: b3 >> 6 === 3 ? 1 : 2, samplesPerFrame, length, crc: (b1 & 1) === 0 };
}

/** side info 字节数 */
function sideInfoBytes(h: Pick<Mp3Info, "version" | "channels">): number {
  if (h.version === 1) return h.channels === 1 ? 17 : 32;
  return h.channels === 1 ? 9 : 17;
}

/** Xing / Info / VBRI 头帧:只装元数据,拼接后数字全错,丢掉 */
function isTagFrame(bytes: Uint8Array, at: number, h: FrameHeader): boolean {
  const body = at + 4 + (h.crc ? 2 : 0) + sideInfoBytes(h);
  const tag = String.fromCharCode(...bytes.subarray(body, body + 4));
  const vbri = String.fromCharCode(...bytes.subarray(at + 36, at + 40));
  return tag === "Xing" || tag === "Info" || vbri === "VBRI";
}

function id3v2Size(bytes: Uint8Array): number {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  const size = ((bytes[6]! & 0x7f) << 21) | ((bytes[7]! & 0x7f) << 14) | ((bytes[8]! & 0x7f) << 7) | (bytes[9]! & 0x7f);
  return 10 + size + ((bytes[5]! & 0x10) ? 10 : 0);
}

/**
 * 找出所有音频帧。开头的 ID3v2、Xing 头帧、帧之间的杂字节(ID3v1 尾巴之类)都跳过。
 * 采样率或声道数中途变了的帧不要(拼不到一条流里);一帧都没有返回 null。
 */
export function parseMp3(bytes: Uint8Array): ParsedMp3 | null {
  const frames: Mp3Frame[] = [];
  let info: Mp3Info | null = null;
  let at = id3v2Size(bytes);
  while (at + 4 <= bytes.length) {
    const h = readHeader(bytes, at);
    if (!h || at + h.length > bytes.length) {
      at++;
      continue;
    }
    // 不是在上一帧末尾紧接着的帧头,要后面也接得上才认,免得把音频数据里碰巧像帧头的字节当成帧
    const contiguous = frames.length > 0 && frames.at(-1)!.offset + frames.at(-1)!.length === at;
    if (!contiguous && at + h.length + 4 <= bytes.length && !readHeader(bytes, at + h.length)) {
      at++;
      continue;
    }
    if (!info) {
      if (isTagFrame(bytes, at, h)) {
        at += h.length;
        continue;
      }
      info = { version: h.version, sampleRate: h.sampleRate, channels: h.channels, samplesPerFrame: h.samplesPerFrame };
    } else if (h.sampleRate !== info.sampleRate || h.channels !== info.channels || h.version !== info.version) {
      at += h.length;
      continue;
    }
    frames.push({ offset: at, length: h.length });
    at += h.length;
  }
  return info && frames.length ? { info, frames } : null;
}

/** 制作台只接受连续完整的帧。保留 parseMp3 的宽容扫描给旧调用者。 */
export function inspectMp3(bytes: Uint8Array): ParsedMp3 | { error: "truncated" | "unexpected_bytes" | "format_changed" | "empty"; offset: number } {
  let at = id3v2Size(bytes);
  if (at > bytes.length) return { error: "truncated", offset: 0 };
  const frames: Mp3Frame[] = [];
  let info: Mp3Info | null = null;
  while (at < bytes.length) {
    if (bytes.length - at === 128 && String.fromCharCode(...bytes.subarray(at, at + 3)) === "TAG") break;
    const h = readHeader(bytes, at);
    if (!h) return { error: bytes[at] === 0xff && at + 4 > bytes.length ? "truncated" : "unexpected_bytes", offset: at };
    if (at + h.length > bytes.length) return { error: "truncated", offset: at };
    if (info && (info.version !== h.version || info.sampleRate !== h.sampleRate || info.channels !== h.channels)) {
      return { error: "format_changed", offset: at };
    }
    if (info || !isTagFrame(bytes, at, h)) {
      info ??= { version: h.version, channels: h.channels, sampleRate: h.sampleRate, samplesPerFrame: h.samplesPerFrame };
      frames.push({ offset: at, length: h.length });
    }
    at += h.length;
  }
  return info ? { info, frames } : { error: "empty", offset: at };
}

export function parseMp3Strict(bytes: Uint8Array, expected?: { bytes: number; frames: number }): ParsedMp3 | null {
  if (expected && bytes.length !== expected.bytes) return null;
  const result = inspectMp3(bytes);
  if ("error" in result || (expected && result.frames.length !== expected.frames)) return null;
  return result;
}

/** 帧数 → 秒 */
export function framesToSeconds(info: Pick<Mp3Info, "sampleRate" | "samplesPerFrame">, count: number): number {
  return count * info.samplesPerFrame / info.sampleRate;
}

/** 毫秒 → 最接近的帧数(静音按帧取整) */
export function msToFrames(info: Pick<Mp3Info, "sampleRate" | "samplesPerFrame">, ms: number): number {
  return Math.max(0, Math.round(ms / 1000 * info.sampleRate / info.samplesPerFrame));
}

function readBits(bytes: Uint8Array, bitOffset: number, count: number): number {
  let value = 0;
  for (let i = 0; i < count; i++) {
    const bit = bitOffset + i;
    value = (value << 1) | ((bytes[bit >> 3]! >> (7 - (bit & 7))) & 1);
  }
  return value;
}

function writeBits(bytes: Uint8Array, bitOffset: number, count: number, value: number): void {
  for (let i = 0; i < count; i++) {
    const bit = bitOffset + i;
    const mask = 1 << (7 - (bit & 7));
    if ((value >> (count - 1 - i)) & 1) bytes[bit >> 3]! |= mask;
    else bytes[bit >> 3]! &= ~mask;
  }
}

/** 这一帧里每个(颗粒, 声道)的 global_gain 在帧内的比特位置 */
function gainBitOffsets(h: FrameHeader): number[] {
  const side = (4 + (h.crc ? 2 : 0)) * 8;
  const mono = h.channels === 1;
  const head = h.version === 1 ? (mono ? 18 : 20) : (mono ? 9 : 10);
  const granuleBits = h.version === 1 ? 59 : 63;
  const granules = h.version === 1 ? 2 : 1;
  const offsets: number[] = [];
  for (let gr = 0; gr < granules; gr++) {
    for (let ch = 0; ch < h.channels; ch++) {
      // part2_3_length(12) + big_values(9) 之后是 global_gain(8)
      offsets.push(side + head + (gr * h.channels + ch) * granuleBits + 21);
    }
  }
  return offsets;
}

/** dB → global_gain 档数(四舍五入到 1.5 dB) */
export function gainSteps(db: number): number {
  return Math.round(db / GAIN_STEP_DB);
}

/**
 * 把一帧原样抄进 out[at…],顺手把 global_gain 加 steps 档(夹在 0–255)。
 * 改了 global_gain 就不能再用帧头的 CRC 了,带 CRC 的帧不改音量。
 */
function copyFrame(src: Uint8Array, frame: Mp3Frame, out: Uint8Array, at: number, steps: number): void {
  out.set(src.subarray(frame.offset, frame.offset + frame.length), at);
  if (!steps) return;
  const h = readHeader(out, at);
  if (!h || h.crc) return;
  const view = out.subarray(at, at + frame.length);
  for (const bit of gainBitOffsets(h)) {
    // part2_3_length = 0 的颗粒没有音频数据,不用动
    if (!readBits(view, bit - 21, 12)) continue;
    writeBits(view, bit, 8, Math.min(255, Math.max(0, readBits(view, bit, 8) + steps)));
  }
}

/**
 * 一个静音帧:沿用参考帧的版本、码率、采样率、声道,去掉填充位和 CRC,side info 和数据全是 0
 * (part2_3_length = 0,解码出来就是静音)。
 */
export function silentFrame(src: Uint8Array, reference: Mp3Frame): Uint8Array {
  const header = new Uint8Array(src.subarray(reference.offset, reference.offset + 4));
  header[1]! |= 0x01; // 不带 CRC
  header[2]! &= ~0x02; // 不填充
  const h = readHeader(header, 0);
  if (!h) throw new Error("参考帧不是合法的 MP3 帧");
  const frame = new Uint8Array(h.length);
  frame.set(header, 0);
  return frame;
}

/** 逐帧调增益，聚合后再交给写入端；不保留前一句的原始字节。 */
export function* mp3Chunks(bytes: Uint8Array, parsed: ParsedMp3, steps: number): Generator<Uint8Array> {
  let chunk = new Uint8Array(64 * 1024);
  let at = 0;
  for (const frame of parsed.frames) {
    if (at + frame.length > chunk.length) {
      yield chunk.subarray(0, at);
      chunk = new Uint8Array(64 * 1024);
      at = 0;
    }
    copyFrame(bytes, frame, chunk, at, steps);
    at += frame.length;
  }
  if (at) yield chunk.slice(0, at);
}

/** 拼接的一段:一句的音频(可调音量),或若干帧静音 */
export type Mp3Part =
  | { kind: "audio"; bytes: Uint8Array; parsed: ParsedMp3; gainSteps?: number }
  | { kind: "silence"; frames: number };

export class Mp3FormatMismatchError extends Error {}

/**
 * 按顺序拼成一条 MP3,返回字节和总帧数。
 * 所有音频段要同一采样率、声道、版本(不然播放器会乱);静音帧照第一段音频的帧头做。
 */
export function concatMp3(parts: Mp3Part[]): { bytes: Uint8Array<ArrayBuffer>; frames: number; info: Mp3Info | null } {
  const first = parts.find((part): part is Extract<Mp3Part, { kind: "audio" }> => part.kind === "audio");
  if (!first) return { bytes: new Uint8Array(0), frames: 0, info: null };
  const info = first.parsed.info;
  const silence = silentFrame(first.bytes, first.parsed.frames[0]!);
  let total = 0;
  let frames = 0;
  for (const part of parts) {
    if (part.kind === "silence") {
      total += part.frames * silence.length;
      frames += part.frames;
      continue;
    }
    const p = part.parsed.info;
    if (p.sampleRate !== info.sampleRate || p.channels !== info.channels || p.version !== info.version) {
      throw new Mp3FormatMismatchError(`音频格式不一致:${p.sampleRate}Hz/${p.channels} 声道,应为 ${info.sampleRate}Hz/${info.channels} 声道`);
    }
    for (const frame of part.parsed.frames) total += frame.length;
    frames += part.parsed.frames.length;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    if (part.kind === "silence") {
      for (let i = 0; i < part.frames; i++) {
        out.set(silence, at);
        at += silence.length;
      }
      continue;
    }
    for (const frame of part.parsed.frames) {
      copyFrame(part.bytes, frame, out, at, part.gainSteps ?? 0);
      at += frame.length;
    }
  }
  return { bytes: out, frames, info };
}
