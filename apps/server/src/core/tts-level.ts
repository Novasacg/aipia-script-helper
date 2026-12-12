import { TtsUpstreamError } from "./tts-error.ts";
import { Mp3Encoder } from "@breezystack/lamejs";

/**
 * 示范朗读的响度拉平。Breeze 每句单独合成,单句响度差得很大:同一段戏实测 −44 到 −12 LUFS,
 * 不给任何指导也有近 20 dB 起伏(模型自己从文字里猜情绪),连读起来忽大忽小。
 * 这里对每句的 PCM 做因果处理,所以能边合成边播:
 *   1. 估计这句话的说话响度(只看有声的块,停顿不算),拉到目标响度;
 *   2. 预读少量音频估计首字增益,不会先响一下再压下去;
 *   3. 峰值限幅,放大后的句子不爆音;
 *   4. 有声部分满 2 秒后锁定这句的基准电平,之后不再跟着每一小段调,段内的渐强渐弱留下来(见 SETTLE_BLOCKS)。
 * 喊和耳语的音色还在,只是音量不再差几十 dB——广播剧对白混音也是这么做的。
 * 有意的远近差别由调用方按标注的 distance 给目标偏移(见 tts.ts 的 LEVEL_BY_DISTANCE)。
 * 《宴行止》42 句实测:句间响度从 −44~−12 收到 −25~−17 LUFS,相邻句最大差 22 dB → 5 dB。
 */
export const LEVEL_SAMPLE_RATE = 24000;
/** 输出 MP3 码率:24kHz 单声道人声,96kbps 足够(Breeze 自己的 mp3 是 128kbps) */
const MP3_KBPS = 96;
const BLOCK = 240; // 10ms
const LOOKAHEAD_BLOCKS = 12; // 120ms,够看清第一个字的起音,再留一块给限幅
/** 低于这个电平的块当停顿,不参与响度估计 */
const GATE_DB = -50;
/** 说话后按实际音量升高门限,避免把底噪和尾音越抬越响 */
const RELATIVE_GATE_DB = 22;
/** 攒够这么多有声块(100ms)才开始估计,单个 10ms 块太抖 */
const INIT_BLOCKS = 10;
/** 开头 300ms 语音累积均方,边发边修正首字估计,不用等这段攒满 */
const ONSET_BLOCKS = 30;
/** 只有很低的底噪或极轻的起音时多等一点,避免前导底噪放大后又骤然消失 */
const QUIET_ONSET_DB = -32;
const QUIET_LOOKAHEAD_BLOCKS = 25;
/**
 * 响度估计变大跟得快(喊出来要马上压),变小跟得慢(句尾放轻不该被立刻抬上去)。
 * 试过 0.5/2s、1/3s:句子大多一两秒,估计跟不上,句间反而更不齐。
 */
const RISE_ALPHA = 1 - Math.exp(-0.01 / 0.3);
const FALL_ALPHA = 1 - Math.exp(-0.01 / 0.7);
/**
 * 长句保留起伏:有声部分攒满这么多块(2 秒)后,把这段的平均电平定为这句的基准,增益从此跟着基准走——
 * 短时电平离基准 HOLD_DB 以内原样保留(越说越响、越说越轻都在),超出的部分按 HOLD_RATIO 压,再交给限幅。
 * 一直跟踪的话,长句里慢慢推上去的情绪会被当成音量飘了抹平:程玉台独白(47 秒)原始音频末尾比开头响 1–5 dB,
 * 拉平后反而低 1 dB。76 遍实测:长句段内起伏保留 50% → 87%,各句开头的电平一致性不变(标准差 1.8 dB),
 * 句尾不再被拉回同一音量(标准差 2.0 → 3.1 dB)。2 秒以内的短句和原来一样。
 */
const SETTLE_BLOCKS = 200;
const HOLD_DB = 4;
const HOLD_RATIO = 3;
/** 从跟踪切到基准时平滑过渡,不跳 */
const HOLD_ALPHA = 1 - Math.exp(-0.01 / 0.5);
const CEILING = 0.89; // −1 dBFS
/** 限幅后每块最多回升 0.5 dB */
const LIMIT_RECOVERY = 10 ** (0.5 / 20);

export interface LevelOptions {
  /** 目标说话电平(dBFS,有声块的均方根) */
  targetDb: number;
  /** 0–1:往目标拉多少,1 = 全拉平 */
  strength: number;
  maxBoostDb: number;
  maxCutDb: number;
}

/** 力度 0.8 时 42 句仍有 13.5 dB 起伏、两处相邻差超过 6 dB,所以全拉平;加到 20 dB 是为了耳语那种 −44 LUFS 的句子 */
export const DEFAULT_LEVEL: LevelOptions = { targetDb: -20, strength: 1, maxBoostDb: 20, maxCutDb: 12 };

export class SpeechLeveler {
  private readonly opts: LevelOptions;
  private carry = new Float32Array(BLOCK);
  private used = 0;
  private samples = 0;
  private hasSignal = false;
  private oddByte: number | null = null;
  /** 待输出的块(延迟线) */
  private queue: Float32Array[] = [];
  private estimateDb: number | null = null;
  private voiced = 0; // 已见的有声块数
  private settleSum = 0; // 锁定基准前有声块均方之和
  private anchorDb: number | null = null; // 这句的基准电平
  private holdDb: number | null = null; // 锁定后实际拿去算增益的电平
  private gain = 1; // 上一块末尾的拉平增益(线性)
  private limit = 1; // 上一块末尾的限幅增益
  private pending: Float32Array | null = null; // 已拉平、等下一块定限幅的块
  private hpPrevIn = 0;
  private hpPrevOut = 0;

  constructor(opts: LevelOptions = DEFAULT_LEVEL) {
    this.opts = opts;
  }

  /** 喂入 s16le PCM 字节(任意切分),返回已处理好的样本 */
  push(bytes: Uint8Array): Int16Array {
    const out: Float32Array[] = [];
    const append = (sample: number) => {
      this.samples++;
      if (sample !== 0) this.hasSignal = true;
      this.carry[this.used++] = sample;
      if (this.used === BLOCK) {
        this.enqueue(this.carry, out);
        this.carry = new Float32Array(BLOCK);
        this.used = 0;
      }
    };
    let i = 0;
    if (this.oddByte !== null && bytes.length > 0) {
      append(toSample(this.oddByte, bytes[0]));
      this.oddByte = null;
      i = 1;
    }
    for (; i + 1 < bytes.length; i += 2) append(toSample(bytes[i], bytes[i + 1]));
    if (i < bytes.length) this.oddByte = bytes[i];
    return toInt16(out);
  }

  assertComplete(): void {
    if (this.oddByte !== null) throw new TtsUpstreamError(200, "PCM 末尾样本截断");
    if (!this.samples) throw new TtsUpstreamError(200, "语音服务返回了空 PCM");
    if (!this.hasSignal && this.samples >= LEVEL_SAMPLE_RATE / 2) throw new TtsUpstreamError(200, "语音服务返回了整段静音");
  }

  /** 输入结束:把延迟线里剩下的都吐出来 */
  flush(): Int16Array {
    const out: Float32Array[] = [];
    if (this.used) this.enqueue(this.carry.slice(0, this.used), out);
    this.used = 0;
    // 整句不到 100ms 有声:只在已确认结束时使用不足一窗的估计,否则很容易把句首底噪抬高 20dB。
    if (this.estimateDb === null && this.voiced) this.estimateDb = 10 * Math.log10(this.settleSum / this.voiced);
    while (this.queue.length) this.release(this.queue.shift()!, out);
    if (this.pending) this.emit(this.pending, null, out);
    this.pending = null;
    return toInt16(out);
  }

  private enqueue(block: Float32Array, out: Float32Array[]): void {
    this.detect(block);
    this.queue.push(block);
    const quiet = this.voiced <= ONSET_BLOCKS && this.estimateDb !== null && this.estimateDb < QUIET_ONSET_DB;
    const keep = quiet ? QUIET_LOOKAHEAD_BLOCKS : LOOKAHEAD_BLOCKS;
    while (this.queue.length > keep) this.release(this.queue.shift()!, out);
  }

  /** 检测电平(去掉 100Hz 以下)并更新这句话的响度估计 */
  private detect(block: Float32Array): void {
    const a = 0.974; // 一阶高通,约 100Hz @ 24kHz
    let sum = 0;
    for (const x of block) {
      const y = a * (this.hpPrevOut + x - this.hpPrevIn);
      this.hpPrevIn = x;
      this.hpPrevOut = y;
      sum += y * y;
    }
    const ms = sum / block.length;
    const db = 10 * Math.log10(ms + 1e-12);
    if (db >= GATE_DB && (this.estimateDb === null || db >= this.estimateDb - RELATIVE_GATE_DB)) {
      this.voiced++;
      if (this.anchorDb === null) {
        this.settleSum += ms;
        if (this.voiced >= SETTLE_BLOCKS) this.anchorDb = 10 * Math.log10(this.settleSum / this.voiced);
      }
      if (this.estimateDb === null || this.voiced <= ONSET_BLOCKS) {
        if (this.voiced >= INIT_BLOCKS) this.estimateDb = 10 * Math.log10(this.settleSum / this.voiced);
      } else if (db > this.estimateDb) {
        // 弱辅音接强元音时按能量跟进,在短预读内就能收住增益。直接平均分贝会一直被开头的弱音拖住。
        this.estimateDb = 10 * Math.log10((1 - RISE_ALPHA) * 10 ** (this.estimateDb / 10) + RISE_ALPHA * ms);
      } else {
        this.estimateDb += (db - this.estimateDb) * FALL_ALPHA;
      }
    }
    if (this.anchorDb === null || this.estimateDb === null) return;
    const off = this.estimateDb - this.anchorDb;
    const over = Math.sign(off) * Math.max(0, Math.abs(off) - HOLD_DB);
    const want = this.anchorDb + over * (1 - 1 / HOLD_RATIO);
    // 锁定那一刻从跟踪的估计出发,往基准平滑过渡
    this.holdDb = (this.holdDb ?? this.estimateDb) + (want - (this.holdDb ?? this.estimateDb)) * HOLD_ALPHA;
  }

  private targetGain(): number {
    const est = this.holdDb ?? this.estimateDb;
    if (est === null) return this.gain;
    const { targetDb, strength, maxBoostDb, maxCutDb } = this.opts;
    const db = Math.max(-maxCutDb, Math.min(maxBoostDb, (targetDb - est) * strength));
    return 10 ** (db / 20);
  }

  /** 块离开延迟线:按此刻的估计拉平,增益在块内线性过渡 */
  private release(block: Float32Array, out: Float32Array[]): void {
    const to = this.targetGain();
    const from = this.pending ? this.gain : to;
    const leveled = new Float32Array(block.length);
    for (let k = 0; k < block.length; k++) leveled[k] = block[k] * (from + ((to - from) * (k + 1)) / block.length);
    this.gain = to;
    if (this.pending) this.emit(this.pending, leveled, out);
    this.pending = leveled;
  }

  /** 限幅:看本块和下一块的峰值,增益只在块内线性变化,所以整块都不超过上限 */
  private emit(block: Float32Array, next: Float32Array | null, out: Float32Array[]): void {
    const need = (b: Float32Array | null) => {
      if (!b) return 1;
      let peak = 0;
      for (const x of b) peak = Math.max(peak, Math.abs(x));
      return peak > CEILING ? CEILING / peak : 1;
    };
    const needHere = need(block);
    const target = Math.min(needHere, need(next), this.limit * LIMIT_RECOVERY, 1);
    const from = Math.min(this.limit, needHere);
    const result = new Float32Array(block.length);
    for (let k = 0; k < block.length; k++) result[k] = block[k] * (from + ((target - from) * (k + 1)) / block.length);
    this.limit = target;
    out.push(result);
  }
}

/**
 * 剪齐空白。句内哪里停、哪里连由标注的停连稿改标点决定(tts-phrasing.ts),停多久用 Breeze 自己的,这里不动;
 * 只管两头和极端值:
 *   - 句首句尾的空白剪到固定长度:Breeze 句尾空白 0~1.67s 不等,不剪的话句与句之间停多久全看运气,
 *     剪齐了才由播放器按「抢话/正常接/过一拍」来定;
 *   - 句内静音只剪超出上限的部分。普通对白的上限比省略号、作者指定的停顿短。
 *   - 句尾多出来的那口气剪掉:最后一个字说完、停了 BREATH_GAP_S 以上才冒出来、之后再没说话的一段声音,
 *     既没有浊音、也不比说话响,是 Breeze 自己添的呼气吸气(100 遍实验里 4 遍,《师父这是什么意思?》说完
 *     停 0.5–1.4 秒再来一口 0.7 秒的气)。句首句中的气声不动:后面还有话,是换气。
 *     普通话句尾字常常清化(气、思、十、了),所以不看紧挨着最后一个字的部分,只看停过之后的;
 *     停过之后压着气轻声说的字(「我若只是讨厌你,倒好了」的「倒好了」)也没有浊音,但比目标响 6–8 dB,
 *     气声最响也就 +1 dB,按 SPEECH_ABOVE_TARGET_DB 分开。台词或说戏写了叹气、喘、笑、哭的,句尾的气留着。
 * 接在拉平之后:静音按相对目标电平判断,不受原句响度影响。只在静音段和停顿后还没确认是说话的那一小段里
 * 攒数据(一般 0.1 秒内就碰到浊音;长独白里换气、停、再换气时最多攒 HOLD_MAX_S),其余说话部分不加延迟。
 */
const PAUSE_MAX_S = 1.2;
const LEAD_KEEP_S = 0.05;
const TAIL_KEEP_S = 0.1;
/** 比目标说话电平低这么多算静音(拉平后的底噪、句尾余音都在这以下) */
const SILENCE_BELOW_TARGET_DB = 28;
/** 停了这么久之后的声音才可能被当成句尾气声;更短的停顿多半是最后一个字的塞音成阻 */
const BREATH_GAP_S = 0.3;
/**
 * 停顿之后攒了这么久(连同其间的静音)还没碰到说话,就不再当句尾气声、照常放出去:
 * 实测句尾那口气连同它后面的静音不超过 1.04 秒;长独白里换气、停、再换气能攒到 3.5 秒,
 * Breeze 短句合成只比实时快一点,攒太久播放会卡。
 */
const HOLD_MAX_S = 1.5;
/** 比目标响这么多的块当说话:压着气说出的字没有浊音,但比气声响得多 */
const SPEECH_ABOVE_TARGET_DB = 3;
/** 有浊音:40ms 窗(降到 8kHz)自相关的周期性超过这个值,且不比目标轻 VOICED_BELOW_TARGET_DB 以上 */
const VOICED_CLARITY = 0.55;
const VOICED_BELOW_TARGET_DB = 26;
const VOICING_WINDOW = 320;
/** 自相关找周期的范围:2–14ms(500–70Hz) */
const VOICING_MIN_LAG = 16;
const VOICING_MAX_LAG = 115;

export interface TrimOptions {
  /** 只缩短纯静音，保留换气、轻声、音节本身。 */
  pauseMaxSec?: number;
  /** 句尾的气声留着:台词或说戏里写了叹气、喘、笑、哭 */
  keepTailBreath?: boolean;
}

interface HeldBlock {
  block: Int16Array;
  silent: boolean;
  /** 有浊音或够响,确认是说话 */
  speech: boolean;
}

export class SilenceTrimmer {
  private readonly silenceMs: number;
  private readonly speechMs: number;
  private readonly voicedMinMs: number;
  private readonly trimTailBreath: boolean;
  private readonly pauseBlocks: number;
  private carry = new Int16Array(BLOCK);
  private used = 0;
  /** 正在攒的一段静音(10ms 块) */
  private silent: Int16Array[] = [];
  /** 停顿之后、还没确认是说话的声音(连同其间的静音):说到句尾也没确认就整段剪掉 */
  private held: HeldBlock[] = [];
  /** 最近 40ms 降到 8kHz 的样本,判断有没有浊音 */
  private readonly recent = new Float32Array(VOICING_WINDOW);
  private started = false;

  constructor(targetDb: number = DEFAULT_LEVEL.targetDb, options: TrimOptions = {}) {
    this.silenceMs = 10 ** ((targetDb - SILENCE_BELOW_TARGET_DB) / 10);
    this.speechMs = 10 ** ((targetDb + SPEECH_ABOVE_TARGET_DB) / 10);
    this.voicedMinMs = 10 ** ((targetDb - VOICED_BELOW_TARGET_DB) / 10);
    this.trimTailBreath = !options.keepTailBreath;
    this.pauseBlocks = Math.round(Math.max(BREATH_GAP_S, Math.min(options.pauseMaxSec ?? PAUSE_MAX_S, PAUSE_MAX_S)) * 100);
  }

  push(samples: Int16Array): Int16Array {
    const out: Int16Array[] = [];
    for (let i = 0; i < samples.length;) {
      const n = Math.min(BLOCK - this.used, samples.length - i);
      this.carry.set(samples.subarray(i, i + n), this.used);
      this.used += n;
      i += n;
      if (this.used === BLOCK) {
        this.take(this.carry, out);
        this.carry = new Int16Array(BLOCK);
        this.used = 0;
      }
    }
    return concat(out);
  }

  flush(): Int16Array {
    const out: Int16Array[] = [];
    if (this.used) this.take(this.carry.slice(0, this.used), out);
    this.used = 0;
    // 停顿后那段声音到句尾也没确认是说话:是句尾的气,连同它后面的静音一起剪掉,停顿按句尾空白留
    this.held = [];
    // 整句都没出声:吐出保留的窗口,不凭空剪成空音频
    if (!this.started) out.push(...this.silent);
    else out.push(...fadeOut(this.silent.slice(0, Math.round(TAIL_KEEP_S * 100))));
    this.silent = [];
    return concat(out);
  }

  private take(block: Int16Array, out: Int16Array[]): void {
    this.listen(block);
    let sum = 0;
    for (const x of block) sum += (x / 32768) ** 2;
    const ms = sum / block.length;
    const silent = ms < this.silenceMs;
    // 只有停顿之后(或已经在攒)才用得上「是不是说话」,其余时候不算自相关
    const speech = !silent && (this.held.length > 0 || this.mayHold())
      && (ms > this.speechMs || (ms > this.voicedMinMs && this.voiced()));
    this.place({ block, silent, speech }, out);
  }

  private place(entry: HeldBlock, out: Int16Array[]): void {
    if (this.held.length) {
      this.held.push(entry);
      if (entry.speech || this.held.length > Math.round(HOLD_MAX_S * 100)) this.release(out);
      return;
    }
    if (entry.silent) {
      // 只保留接缝两端和一块交叉淡化余量，句首只需最近的窗口。
      const keep = this.started ? this.pauseBlocks : Math.round(LEAD_KEEP_S * 100);
      if (this.started && this.silent.length > keep) this.silent.splice(Math.ceil(keep / 2), 1);
      if (!this.started && this.silent.length === keep) this.silent.shift();
      this.silent.push(entry.block);
      return;
    }
    if (this.mayHold() && !entry.speech) {
      this.held.push(entry);
      return;
    }
    if (this.silent.length) {
      // 句首只留紧挨着开口的那一点;句内太长的掐掉中间,留下停顿两头的余音和吸气
      out.push(...(this.started ? capPause(this.silent, this.pauseBlocks) : this.silent.slice(-Math.round(LEAD_KEEP_S * 100))));
      this.silent = [];
    }
    this.started = true;
    out.push(entry.block);
  }

  /** 已经开口、刚停了够久:接下来的声音先攒着,看是说话还是句尾的气 */
  private mayHold(): boolean {
    return this.trimTailBreath && this.started && this.silent.length >= Math.round(BREATH_GAP_S * 100);
  }

  /** 后面还有话:攒着的照常放出去(其间再有长停顿后的气声,照样再攒) */
  private release(out: Int16Array[]): void {
    const held = this.held;
    this.held = [];
    out.push(...capPause(this.silent, this.pauseBlocks));
    this.silent = [];
    for (const entry of held) this.place(entry, out);
  }

  private listen(block: Int16Array): void {
    const n = Math.floor(block.length / 3);
    this.recent.copyWithin(0, n);
    for (let i = 0; i < n; i++) {
      this.recent[VOICING_WINDOW - n + i] = (block[3 * i] + block[3 * i + 1] + block[3 * i + 2]) / 3 / 32768;
    }
  }

  private voiced(): boolean {
    const x = this.recent;
    let mean = 0;
    for (const v of x) mean += v;
    mean /= x.length;
    let energy = 0;
    for (const v of x) energy += (v - mean) ** 2;
    if (energy <= 0) return false;
    for (let lag = VOICING_MIN_LAG; lag < VOICING_MAX_LAG; lag++) {
      let ac = 0;
      for (let i = 0; i + lag < x.length; i++) ac += (x[i] - mean) * (x[i + lag] - mean);
      if (ac / energy > VOICED_CLARITY) return true;
    }
    return false;
  }
}

function capPause(blocks: Int16Array[], keep: number): Int16Array[] {
  if (blocks.length <= keep) return blocks;
  const head = blocks.slice(0, Math.ceil(keep / 2));
  const tail = blocks.slice(blocks.length - (keep - head.length) - 1);
  // 接缝处交叉淡化一块:两边都是静音,也不留一点咔哒
  const a = head.pop()!, b = tail.shift()!;
  const joint = new Int16Array(a.length);
  for (let k = 0; k < a.length; k++) joint[k] = Math.round(a[k] + ((b[k] ?? 0) - a[k]) * (k + 1) / a.length);
  return [...head, joint, ...tail];
}

function fadeOut(blocks: Int16Array[]): Int16Array[] {
  const last = blocks.at(-1);
  if (!last) return blocks;
  const faded = last.map((x, k) => Math.round(x * (1 - (k + 1) / last.length)));
  return [...blocks.slice(0, -1), faded];
}

function concat(parts: Int16Array[]): Int16Array {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/**
 * Breeze 的 PCM 流(s16le、24kHz 单声道)→ 拉平 → 剪齐空白 → MP3 流。
 * targetOffsetDb:这句相对标准对白电平的偏移(耳语放低、隔远喊抬高)。
 * 纯 JS 编码(lamejs),不依赖 Node 专属 API。
 */
export function levelPcmToMp3(targetOffsetDb = 0, trim: TrimOptions = {}): TransformStream<Uint8Array, Uint8Array<ArrayBuffer>> {
  const targetDb = DEFAULT_LEVEL.targetDb + targetOffsetDb;
  const leveler = new SpeechLeveler({ ...DEFAULT_LEVEL, targetDb });
  const trimmer = new SilenceTrimmer(targetDb, trim);
  const encoder = new Mp3Encoder(1, LEVEL_SAMPLE_RATE, MP3_KBPS);
  const send = (mp3: Int8Array | Uint8Array, controller: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>) => {
    if (mp3.length) controller.enqueue(new Uint8Array(mp3.buffer as ArrayBuffer, mp3.byteOffset, mp3.length));
  };
  return new TransformStream({
    transform(chunk, controller) {
      const samples = trimmer.push(leveler.push(chunk));
      if (samples.length) send(encoder.encodeBuffer(samples), controller);
    },
    flush(controller) {
      leveler.assertComplete();
      const samples = concat([trimmer.push(leveler.flush()), trimmer.flush()]);
      if (samples.length) send(encoder.encodeBuffer(samples), controller);
      send(encoder.flush(), controller);
    },
  });
}

function toSample(lo: number, hi: number): number {
  const v = lo | (hi << 8);
  return (v >= 0x8000 ? v - 0x10000 : v) / 32768;
}

function toInt16(blocks: Float32Array[]): Int16Array {
  const total = blocks.reduce((n, b) => n + b.length, 0);
  const samples = new Int16Array(total);
  let o = 0;
  for (const b of blocks) {
    for (const x of b) samples[o++] = Math.max(-32768, Math.min(32767, Math.round(x * 32768)));
  }
  return samples;
}
