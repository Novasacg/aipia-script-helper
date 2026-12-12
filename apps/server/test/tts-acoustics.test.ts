import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { framesToSeconds, parseMp3Strict } from "../src/core/mp3-frames.ts";
import { getUsedToday } from "../src/core/quota.ts";
import { levelPcmToMp3, LEVEL_SAMPLE_RATE, SilenceTrimmer, SpeechLeveler } from "../src/core/tts-level.ts";
import { avoidDamagedTake, chooseSteadiestTake, loadVoiceProfile, pickSteadiest, SpeechAnalyzer, speechUnits, type SpeechFeatures } from "../src/core/tts-select.ts";
import { lineSpeed, TtsUpstreamError } from "../src/core/tts.ts";
import { MemoryStore } from "./memory-store.ts";
import { fixture, pcm as pcmResponse } from "./voice-fixture.ts";

const perMs = LEVEL_SAMPLE_RATE / 1000;
const silence = (ms: number) => new Int16Array(perMs * ms);
const tone = (ms: number, peak = 0.15, hz = 200) =>
  Int16Array.from({ length: perMs * ms }, (_, i) =>
    Math.round(32767 * peak * Math.sin(2 * Math.PI * hz * i / LEVEL_SAMPLE_RATE)));
const join = (...parts: Int16Array[]) => new Int16Array(parts.flatMap(p => Array.from(p)));
const pcm = (data: Int16Array) => new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
const rms = (data: Int16Array) => 10 * Math.log10(data.reduce((sum, x) => sum + (x / 32768) ** 2, 0) / data.length);

async function encode(samples: Int16Array) {
  const stream = levelPcmToMp3();
  const writer = stream.writable.getWriter();
  const parts: Uint8Array[] = [];
  let fedMs = 0;
  let firstMs = Infinity;
  const drain = stream.readable.pipeTo(new WritableStream({
    write(value) {
      if (!parts.length) firstMs = fedMs;
      parts.push(value);
    },
  }));
  for (let i = 0; i < samples.length; i += 10 * perMs) {
    fedMs += 10;
    await writer.write(pcm(samples.subarray(i, i + 10 * perMs)));
  }
  await Promise.all([writer.close(), drain]);
  return { firstMs, mp3: Buffer.concat(parts) };
}

test("流式首个 MP3 帧不等到句尾，普通起音 200ms 内可取，前导空白不叠加整段预读", async () => {
  for (const lead of [0, 120]) {
    const { firstMs, mp3 } = await encode(join(silence(lead), tone(950)));
    assert.ok(firstMs <= lead + 200, "首次输出前已收到 " + firstMs + "ms");
    const parsed = parseMp3Strict(mp3);
    assert.ok(parsed);
    assert.equal(parsed.info.sampleRate, LEVEL_SAMPLE_RATE);
    const seconds = framesToSeconds(parsed.info, parsed.frames.length);
    assert.ok(seconds >= 0.95 && seconds < 1.13, "保留整句，含编码延迟和至多 50ms 前导");
  }
});

function level(input: Int16Array) {
  const leveler = new SpeechLeveler();
  return join(leveler.push(pcm(input)), leveler.flush());
}

test("弱辅音接响元音不把底噪骤然放大，强起音不削波，低声短句能听清", () => {
  const output = level(join(tone(180, 0.01, 1300), tone(600, 0.2)));
  assert.ok(rms(output.slice(0, 180 * perMs)) < -30);
  assert.ok(rms(output.slice(180 * perMs, 280 * perMs)) < -14);
  const peak = level(join(tone(300, 0.01), tone(500, 0.98)));
  assert.equal(peak.length, 800 * perMs);
  assert.ok(peak.every(x => Math.abs(x) <= Math.round(0.89 * 32768)));
  const whisper = level(tone(80, 0.01));
  assert.ok(rms(whisper) > -25);
});

test("锁定对白基准后仍保留同句渐强，停顿后的轻声尾字也能保留", () => {
  const output = level(join(tone(3000, 0.12), tone(500, 0.18)));
  assert.ok(rms(output.slice(-300 * perMs)) - rms(output.slice(2400 * perMs, 2700 * perMs)) > 2.5);
  const trimmer = new SilenceTrimmer();
  const quiet = tone(160, 0.009);
  const kept = join(trimmer.push(join(tone(500), silence(450), quiet)), trimmer.flush());
  assert.deepEqual(kept.slice(-quiet.length), quiet);
});

test("持续全零的上游 PCM 不能进入缓存，句首长停顿后有声音仍可编码", async () => {
  await assert.rejects(encode(silence(600)), TtsUpstreamError);
  const { mp3 } = await encode(join(silence(800), tone(200)));
  assert.ok(parseMp3Strict(mp3));
  const { post, store } = await fixture({ ttsFetch: async () => pcmResponse(new Uint8Array(28800)) });
  await assert.rejects((await post("s4/p0", false)).arrayBuffer());
  assert.deepEqual(await store.list("tts:"), []);
  assert.equal(await getUsedToday(store, "__shared__", "tts"), 0);
});

test("声音事件不计入每秒字数，不误吞普通方括号文字或粘连英文", () => {
  assert.equal(speechUnits("[笑]好[咳嗽]了[清嗓子][叹气]"), 2);
  assert.equal(speechUnits("OK[笑]yes，笑[台词]"), 5);
  assert.equal(lineSpeed(1, "话".repeat(14) + "[清嗓子]"), 1);
});

const normal: SpeechFeatures = { voicedSec: 1.1, pitch: 12, effort: -9 };

function analyze(samples: Int16Array) {
  const analyzer = new SpeechAnalyzer();
  analyzer.push(pcm(samples));
  return analyzer.finish();
}

test("只在同句对照正常时避开半句突变的窄带声，保留高音、短促气音和指定的效果", async () => {
  const text = "你怎么回来了？不是说好在门口等我吗？";
  const clear = analyze(tone(2400));
  const phone = analyze(join(tone(1000), silence(200), tone(1200, 0.12, 700)));
  const high = analyze(tone(2400, 0.1, 420));
  const breath = analyze(join(tone(1000), silence(300), tone(140, 0.05, 1000), tone(1000)));
  assert.ok(avoidDamagedTake(text, phone, clear));
  assert.ok(!avoidDamagedTake(text, phone, phone));
  assert.ok(!avoidDamagedTake(text, high, clear));
  assert.ok(!avoidDamagedTake(text, breath, clear));
  assert.ok(!avoidDamagedTake(text, phone, clear, false));
  const pick = (takes: SpeechFeatures[], ambience = true) =>
    chooseSteadiestTake(new MemoryStore(), "voice", text, takes, 1, ambience);
  assert.equal(await pick([phone, clear]), 1);
  assert.equal(await pick([phone, clear], false), 0);
  assert.equal(await pick([phone]), 0);
});

test("连续两次明显混响拖尾才换遍，单次拖尾、纯停顿和固定底噪不算", async () => {
  const text = "别急，慢慢说，我听着。";
  const tail = tone(600).map((v, i) => Math.round(v * 10 ** ((-17 - i / perMs * 0.025) / 20)));
  const room = tone(600, 0.01);
  const sample = (a: Int16Array, b: Int16Array) => analyze(join(tone(460), a, tone(460), b, tone(460)));
  const clear = sample(silence(600), silence(600));
  const echo = sample(tail, tail);
  assert.ok(echo.repeatedTails);
  assert.ok(!sample(tail, silence(600)).repeatedTails);
  assert.ok(!sample(room, room).repeatedTails);
  assert.ok(!clear.repeatedTails);
  assert.ok(avoidDamagedTake(text, echo, clear));
  assert.ok(!avoidDamagedTake(text, echo, clear, false));
  assert.ok(!avoidDamagedTake(text, echo, echo));
  assert.equal(await chooseSteadiestTake(new MemoryStore(), "voice", text, [echo, clear]), 1);
});

test("后补版本明显缺句、削波或比正常对照拖慢一倍才回退，保留有意的停连和声音事件", () => {
  const text = "车票钥匙钱包都在。";
  const clear = { ...normal, voicedSec: 2.4 };
  const slow = { ...normal, voicedSec: 6 };
  assert.ok(avoidDamagedTake(text, slow, clear));
  assert.ok(!avoidDamagedTake(text, slow, { ...normal, voicedSec: 4 }));
  assert.ok(!avoidDamagedTake("[叹气]" + text, slow, clear));
  assert.ok(!avoidDamagedTake("嗯……", slow, clear));
  assert.ok(avoidDamagedTake(text, { ...clear, clipped: true }, clear, false));
  assert.ok(avoidDamagedTake(text, { ...clear, voicedSec: 0.13 }, clear));
  assert.ok(!avoidDamagedTake(text, { ...clear, clipped: true }, { ...clear, clipped: true }));
});

test("应答过短丢了独立声音事件、普通对话无故多次断开或高速含混时优先清晰对照", () => {
  const sigh = analyze(join(tone(320), silence(450), tone(560)));
  const compact = analyze(tone(530));
  assert.equal(sigh.pauses, 1);
  assert.ok(avoidDamagedTake("[叹气]你再想想。", compact, sigh));
  assert.ok(!avoidDamagedTake("你再想想。", compact, sigh));
  const extra = { ...normal, spanSec: 5, pauses: 5 };
  const ordinary = { ...normal, spanSec: 2.2, pauses: 1 };
  assert.ok(avoidDamagedTake("今年还回家吗？", extra, ordinary));
  assert.ok(!avoidDamagedTake("今年……还回家吗？", extra, ordinary));
  const fast = { ...normal, voicedSec: 1, effort: -16 };
  const text = "我们不是早就说好了明天见吗？";
  assert.ok(avoidDamagedTake(text, fast, ordinary));
  assert.ok(!avoidDamagedTake(text, fast, ordinary, false));
  assert.ok(!avoidDamagedTake(text, { ...fast, effort: -10 }, ordinary));
});

test("音色初用即可排除无声、明显缺句和削波的候选，不写入声音常态", async () => {
  const store = new MemoryStore();
  const analyzer = new SpeechAnalyzer();
  const clipped = tone(1100);
  clipped.fill(32767, 40, 120);
  const bytes = pcm(clipped);
  for (let i = 0; i < bytes.length; i += 271) analyzer.push(bytes.subarray(i, i + 271));
  const damaged = analyzer.finish();
  assert.equal(damaged.clipped, true);
  const absent = { voicedSec: 0, pitch: null, effort: null };
  const short = { ...normal, voicedSec: 0.12 };
  const choose = (takes: SpeechFeatures[]) => chooseSteadiestTake(store, "voice", "你又回来啦", takes);
  assert.equal(await choose([absent, normal]), 1);
  assert.equal(await choose([short, damaged, normal]), 2);
  assert.equal(await choose([damaged, normal]), 1);
  assert.equal(await choose([absent, damaged]), 1);
  const profile = await loadVoiceProfile(store, "voice");
  assert.equal(profile.points.length, 3);
  assert.ok(profile.points.every(point => point[1] === normal.pitch));
});

test("声音事件的音高起伏不进入常态，异常版本仍可排除", async () => {
  const store = new MemoryStore();
  const lively = { ...normal, pitch: 21 };
  const flat = new SpeechAnalyzer();
  flat.push(pcm(new Int16Array(24000).fill(5000)));
  assert.equal(flat.finish().voicedSec, 0);
  assert.equal(await chooseSteadiestTake(store, "voice", "[笑]好吧", [flat.finish(), lively, normal]), 1);
  assert.equal((await loadVoiceProfile(store, "voice")).points.length, 0);
});

test("音高测不出不会让气声自动胜出，确实更稳定的候选仍能选中", async () => {
  const profile = await loadVoiceProfile(new MemoryStore(), "voice");
  assert.equal(pickSteadiest([[null, null, null], [1.6, 14, -9]], profile), 1);
  profile.points = Array.from({ length: 8 }, () => [1.6, 12, -9]);
  assert.equal(pickSteadiest([[1.6, 14, -9], [1.6, null, -9]], profile), 0);
  assert.equal(pickSteadiest([[1.6, 14, -9], [1.6, 12, -9]], profile), 1);
});
