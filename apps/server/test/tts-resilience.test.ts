import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { TTS_RATE_LIMIT } from "../src/routes/tts.ts";
import { deleteScript } from "../src/core/script-service.ts";
import { consumeQuota, getUsedToday } from "../src/core/quota.ts";
import { captureScriptGeneration } from "../src/core/script-lifecycle.ts";
import { TtsJobRegistry } from "../src/core/tts-jobs.ts";
import { MAX_HOLD_MS, openGatedSpeech, TtsGate } from "../src/core/tts-gate.ts";
import { SpeechLeveler, SilenceTrimmer } from "../src/core/tts-level.ts";
import {
  buildTtsRequest, cachedVoiceInfo, fetchVoiceSample, lineSpeed, listBreezeVoicesCached, saveTtsAudio,
  synthesizeSpeech, TTS_MAX_AUDIO_BYTES, TTS_MAX_PCM_BYTES, ttsCacheKey, TtsUpstreamError,
} from "../src/core/tts.ts";
import { speechUnits } from "../src/core/tts-select.ts";
import { directedTtsRequest, parseDirection, VoiceDirector } from "../src/core/voice-director.ts";
import { putJson } from "../src/storage/types.ts";
import { dialogue, fixture, pcm, reply } from "./voice-fixture.ts";

function scenes() {
  const doc = dialogue(3);
  doc.paragraphs[1] = { id: "p1", index: 1, type: "bgm", text: "换场" };
  return doc;
}

test("导演在排戏、首版尚未拿到合成空位时硬删并同号重建，旧请求不预排、不合成、不写缓存", async (t) => {
  const first = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const synth = vi.fn(async () => pcm());
  const complete = vi.fn(async () => { first.resolve(); await go.promise; return reply(0); });
  const { post, config, store, doc } = await fixture({ ttsFetch: synth, directorClient: () => ({ complete }) }, scenes());
  config.ttsDirector = true;
  // 两个任务并行。人为占住语音槽位，精确控制删除发生在发出首个语音请求之前。
  const queue = vi.spyOn(TtsGate.prototype, "acquire").mockImplementationOnce(async () => {
    await go.promise;
    return () => {};
  });
  t.onTestFinished(() => { go.resolve(); queue.mockRestore(); });
  const pending = post();
  await first.promise;
  await deleteScript(store, doc.id);
  await putJson(store, "script:s4", doc);
  go.resolve();
  assert.equal((await pending).status, 404);
  assert.equal(complete.mock.calls.length, 1);
  assert.equal(synth.mock.calls.length, 0);
  assert.equal(await getUsedToday(store, "__shared__", "tts"), 0);
  assert.deepEqual(await store.list("tts:"), []);
  assert.deepEqual(await store.list("vdir:"), []);
});

test("directAll 硬删后立即终止，首块补句和后续场次均不再付费", async () => {
  const { doc, store, config } = await fixture({}, scenes());
  const complete = vi.fn(async () => { await deleteScript(store, doc.id); return reply(); });
  const director = new VoiceDirector(store, { clientFor: () => ({ complete }) });
  await director.directAll(doc, config);
  assert.equal(complete.mock.calls.length, 1);
  assert.deepEqual(await store.list("vdir:"), []);
});

test("合成中删除剧本撤销票据并拒绝晚到的音频，恢复原剧本也不可兑换", async () => {
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const { store, post, app, doc } = await fixture({ ttsFetch: async () =>
    new Response(input.readable, { headers: { "content-type": "audio/pcm" } }) });
  const { src } = await (await post()).json() as { src: string };
  const stream = await app.request(src);
  assert.equal(stream.status, 200);
  await deleteScript(store, doc.id);
  await putJson(store, "script:s4", doc);
  const writer = input.writable.getWriter();
  await writer.write(new Uint8Array(2000));
  await writer.close();
  await stream.arrayBuffer();
  assert.equal((await app.request(src)).status, 404);
  assert.deepEqual(await store.list("tts:"), []);
  assert.equal(await getUsedToday(store, "__shared__", "tts"), 0);
});

test("耗尽额度不触发导演或预取，已缓存的标注版仍免费播放", async () => {
  const complete = vi.fn(async () => reply(0));
  const { config, store, post, app, doc } = await fixture({ directorClient: () => ({ complete }) }, scenes());
  config.ttsDirector = true;
  await consumeQuota(store, "__shared__", "tts", 1);
  assert.equal((await post()).status, 429);
  const request = buildTtsRequest(doc.paragraphs[0].text)!;
  const key = await ttsCacheKey(doc.id, config, request);
  await saveTtsAudio(store, key, config, { bytes: Uint8Array.of(1, 2), contentType: "audio/mpeg" });
  const { src, cached } = await (await post()).json() as { src: string; cached: boolean };
  assert.equal(cached, true);
  assert.deepEqual(new Uint8Array(await (await app.request(src)).arrayBuffer()), Uint8Array.of(1, 2));
  assert.equal(complete.mock.calls.length, 0);
  assert.equal(await getUsedToday(store, "__shared__", "tts"), 1);
});

for (const size of [0, 1, 4801]) {
  test("原始 PCM " + size + " 字节被拒绝，候选全失败只退一次且不缓存", async () => {
    const fetch = async () => pcm(new Uint8Array(size));
    const { store, config, post } = await fixture({ ttsFetch: fetch });
    await assert.rejects(synthesizeSpeech(config, { text: "好", instructions: "" }, fetch), TtsUpstreamError);
    const res = await post("s4/p0", false);
    await assert.rejects(res.arrayBuffer());
    assert.equal(await getUsedToday(store, "__shared__", "tts"), 0);
    assert.deepEqual(await store.list("tts:"), []);
  });
}

test("KV 连续写失败时旧票据可从内存读取完整音频和 Range，重播不重复计费", async () => {
  const { store, post, app } = await fixture();
  const put = store.put.bind(store);
  let attempts = 0;
  store.put = async (key, value) => {
    if (key.startsWith("tts:")) { attempts++; throw new Error("磁盘忙"); }
    return put(key, value);
  };
  const { src } = await (await post()).json() as { src: string };
  const bytes = await (await app.request(src)).arrayBuffer();
  assert.ok(bytes.byteLength > 0);
  assert.equal(attempts, 3);
  const range = await app.request(src, { headers: { range: "bytes=0-1" } });
  assert.equal(range.status, 206);
  assert.deepEqual(await range.arrayBuffer(), bytes.slice(0, 2));
  assert.equal((await post()).status, 200);
  assert.equal(await getUsedToday(store, "__shared__", "tts"), 1);
  assert.deepEqual(await store.list("tts:"), []);
});

test("已完成回退音频按字节预算拒绝溢出，过期或代际变化立即失效", async () => {
  const { store } = await fixture();
  const token = await captureScriptGeneration(store, "s4");
  const registry = new TtsJobRegistry();
  const audio = { contentType: "audio/mpeg", bytes: new Uint8Array(TTS_MAX_AUDIO_BYTES) };
  for (let i = 0; i < 6; i++) assert.ok(registry.remember(token, String(i), audio, 0));
  assert.equal(registry.remember(token, "overflow", audio, 0), false);
  assert.equal(registry.fallback(store, "0", 120001), null);
  const ticket = registry.issueTicket(store, "0", 0, token);
  await deleteScript(store, "s4");
  assert.equal(registry.redeem(ticket, 1), null);
});

test("千字原句停连回退、指导按码点截断、超长响应给稳定错误码", async () => {
  const text = "好".repeat(1000);
  const result = buildTtsRequest(text, { performance: "甲".repeat(499) + "🎶乙", phrasing: "好/好" })!;
  assert.equal(result.text, text);
  assert.equal(Array.from(result.instructions).length, 500);
  assert.ok(result.instructions.endsWith("🎶"));
  const doc = dialogue();
  doc.paragraphs[0].text = text + "好";
  const { post } = await fixture({}, doc);
  const res = await post();
  assert.equal(res.status, 422);
  assert.equal((await res.json() as { code: string }).code, "tts_text_too_long");
});

test("中英数字混排按汉字逐个、非汉字连续段逐段计数", () => {
  assert.equal(speechUnits("A" + "汉".repeat(24)), 25);
  assert.equal(speechUnits("ABC12你34好，𠀀x"), 6);
  assert.equal(lineSpeed(1, "9" + "汉".repeat(24)), 0.9);
});

test("PCM 大块与跨奇数字节的小分块完全等价，连续静音只保留有限窗口", () => {
  const input = Uint8Array.from({ length: 240000 }, (_, i) => (i * 19 + 123) % 256);
  const run = (size: number) => {
    const level = new SpeechLeveler();
    const trim = new SilenceTrimmer();
    const parts: Buffer[] = [];
    const record = (samples: Int16Array) => parts.push(Buffer.from(samples.buffer));
    for (let i = 0; i < input.length; i += size) record(trim.push(level.push(input.subarray(i, i + size))));
    record(trim.push(level.flush()));
    record(trim.flush());
    return Buffer.concat(parts);
  };
  const large = run(input.length);
  assert.ok(large.length > 10000);
  assert.deepEqual(run(271), large);
  const trim = new SilenceTrimmer();
  trim.push(new Int16Array(240000));
  assert.ok(trim.flush().length <= 1200);
});

test("正式目录与临时密钥按摘要隔离，并发同源样音只下载一次", async () => {
  const fetch = vi.fn(async () => new Response(Uint8Array.of(1), { headers: { "content-type": "audio/mpeg" } }));
  const { store, post, config } = await fixture({ ttsFetch: fetch });
  const catalog = (name: string) => async () => Response.json({ voices: [
    { voice_id: "voice", name, preview_url: "https://example.invalid/sample" },
  ] });
  await listBreezeVoicesCached(store, config.breezeApiKey, { fetchImpl: catalog("正式") });
  await listBreezeVoicesCached(store, "draft-key", { draft: true, fetchImpl: catalog("草稿") });
  assert.equal((await cachedVoiceInfo(store, config.breezeApiKey)).get("voice")?.name, "正式");
  assert.equal((await cachedVoiceInfo(store, "draft-key")).get("voice")?.name, "草稿");
  assert.equal((await cachedVoiceInfo(store, "other-key")).size, 0);
  await Promise.all(Array.from({ length: 8 }, async () => post("voices/voice/sample")));
  assert.equal(fetch.mock.calls.length, 1);
  config.breezeApiKey = "draft-key";
  await post("voices/voice/sample");
  assert.equal(fetch.mock.calls.length, 2);
});

test("样音实时超限与 PCM 声明超限都取消上游", async () => {
  const { store, config } = await fixture();
  let cancelled = 0;
  const response = (type: string, headers: Record<string, string>) => async () =>
    new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(TTS_MAX_AUDIO_BYTES + 1)); }, cancel() { cancelled++; } }),
      { headers: { "content-type": type, ...headers } });
  await assert.rejects(fetchVoiceSample(store, "key", "voice", response("audio/mpeg", {}), "https://example.invalid/sample"), TtsUpstreamError);
  await assert.rejects(synthesizeSpeech(config, { text: "好", instructions: "" },
    response("audio/pcm", { "content-length": String(TTS_MAX_PCM_BYTES + 1) })), TtsUpstreamError);
  assert.equal(cancelled, 2);
});

test("429 退避被取消后不再请求，槽位归还", async () => {
  const gate = new TtsGate();
  const controller = new AbortController();
  const open = vi.fn(async () => { throw new TtsUpstreamError(429, "busy"); });
  await assert.rejects(openGatedSpeech(gate, 2, "play", open, async () => controller.abort(), controller.signal), { name: "AbortError" });
  assert.equal(open.mock.calls.length, 1);
  assert.equal(gate.inFlight, 0);
});

test("批量同时最多占 limit - 1 路，阅读器不被等待中的批量挡住", async () => {
  const gate = new TtsGate();
  const first = await gate.acquire(3, "batch");
  const second = await gate.acquire(3, "batch");
  const queued = gate.acquire(3, "batch");
  assert.equal(gate.inFlight, 2);
  const play = await gate.acquire(3, "play");
  assert.equal(gate.inFlight, 3);
  first();
  (await queued)();
  second();
  play();
  assert.equal(gate.inFlight, 0);
});

test("槽位超时先中止上游再放行下一路", async () => {
  vi.useFakeTimers();
  try {
    const gate = new TtsGate();
    let atAbort = 0;
    const pending = openGatedSpeech(gate, 1, "batch", async signal => new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => { atAbort = gate.inFlight; reject(signal.reason); });
    }));
    const rejected = assert.rejects(pending, { name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(MAX_HOLD_MS);
    await rejected;
    assert.equal(atAbort, 1);
    assert.equal(gate.inFlight, 0);
  } finally { vi.useRealTimers(); }
});

test("导演只接受安全整数行号，constructor 和 toString 不继承原型底色", () => {
  const bad = [null, "", false, true, [], "1", 0.1, 2 ** 53];
  const parsed = parseDirection(JSON.stringify({ lines: [...bad, 0].map(index => ({ index, voice: String(index) })) }), [0, 1, ...bad.filter(v => typeof v === "number")]);
  assert.deepEqual([...parsed.lines.keys()], [0]);
  assert.equal(parsed.lines.get(0)?.voice, "0");
  for (const name of ["constructor", "toString", "__proto__"]) {
    assert.ok(directedTtsRequest("你好", name, parsed.lines.get(0)!, { from: 0, energy: "mid", tones: {} }));
  }
});

test("导演部分成功保留已排句，后续只请求遗漏句并合并完成", async () => {
  const { store, doc, config } = await fixture();
  const inputs: string[] = [];
  const director = new VoiceDirector(store, { clientFor: () => ({ complete: async req => {
    inputs.push(req.instruction);
    return inputs.length === 1 ? reply(0) : inputs.length === 2 ? reply() : reply(1);
  } }) });
  await director.directAll(doc, config);
  const progress = await director.progress(doc, config);
  assert.equal(progress.done, 0);
  assert.deepEqual(progress.missingLines, [1]);
  await director.forLine(doc, 1, config);
  assert.doesNotMatch(inputs[2], /#0 甲/);
  assert.match(inputs[2], /#1 甲/);
  assert.equal((await director.progress(doc, config)).done, 1);
  assert.equal((await director.cachedDirections(doc, config)).size, 2);
});

test("用完当日最后一句只排本场，命中导演版音频也不再预排", async () => {
  const complete = vi.fn(async () => reply(0));
  const { config, store, post } = await fixture({ directorClient: () => ({ complete }) }, scenes());
  config.ttsDirector = true;
  await (await post("s4/p0", false)).arrayBuffer();
  assert.equal(await getUsedToday(store, "__shared__", "tts"), 1);
  assert.equal(((await (await post()).json()) as { cached: boolean }).cached, true);
  assert.equal((await post("s4/p2")).status, 429);
  assert.equal(complete.mock.calls.length, 1);
  assert.equal((await store.list("vdir:")).length, 1);
});

test("KV 和短时交付都不可用时只退本次消耗的一句", async () => {
  const { store, config, post } = await fixture();
  config.dailyTtsLimit = 2;
  await consumeQuota(store, "__shared__", "tts", 2);
  const put = store.put.bind(store);
  store.put = async (key, value) => {
    if (key.startsWith("tts:")) throw new Error("模拟磁盘满");
    await put(key, value);
  };
  const remember = vi.spyOn(TtsJobRegistry.prototype, "remember").mockReturnValue(false);
  try {
    await (await post("s4/p0", false)).arrayBuffer();
    assert.equal(remember.mock.calls.length, 1);
    assert.equal(await getUsedToday(store, "__shared__", "tts"), 1);
  } finally {
    remember.mockRestore();
  }
});

test("后台试听和阅读器共用一路时，试听必须等到在播的流结束", async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const fetch = vi.fn(async (url: Parameters<typeof globalThis.fetch>[0]) => (url instanceof Request ? url.url : String(url)).includes("/stream?")
    ? new Response(stream.readable, { headers: { "content-type": "audio/pcm" } }) : pcm());
  const { config, post, admin } = await fixture({ ttsFetch: fetch });
  config.ttsConcurrency = 1;
  const req = await admin();
  const acquire = vi.spyOn(TtsGate.prototype, "acquire");
  try {
    const audio = await post("s4/p0", false);
    const preview = req("!/tts-preview", "POST", {});
    await vi.waitFor(() => assert.equal(acquire.mock.calls.length, 2));
    assert.equal(fetch.mock.calls.length, 1);
    const writer = stream.writable.getWriter();
    await writer.write(new Uint8Array(4800));
    await writer.close();
    await audio.arrayBuffer();
    assert.equal((await preview).status, 200);
    assert.equal(fetch.mock.calls.length, 2);
  } finally {
    acquire.mockRestore();
  }
});

test("恢复每日额度后仍受短时限流保护，冷场不能调用付费导演", async () => {
  const complete = vi.fn(async () => reply(0));
  const { config, store, post } = await fixture({ directorClient: () => ({ complete }) }, scenes());
  config.ttsDirector = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await consumeQuota(store, "__shared__", "tts", 1);
    for (let i = 0; i < TTS_RATE_LIMIT.perUser; i++) {
      assert.equal((await post()).status, 429);
    }
    config.dailyTtsLimit = 2;
    const blocked = await post();
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json() as { code: string }).code, "rate_limited");
    assert.equal(complete.mock.calls.length, 0);
    assert.equal(await getUsedToday(store, "__shared__", "tts"), 1);
  } finally {
    vi.useRealTimers();
  }
});
