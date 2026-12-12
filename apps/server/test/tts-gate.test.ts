import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { loadConfig } from "../src/config.ts";
import { FALLBACK_TTS_CONCURRENCY, openGatedSpeech, ttsConcurrency, TtsGate, ttsPlaybackConcurrency } from "../src/core/tts-gate.ts";
import { TtsBusyError } from "../src/core/tts.ts";
import { fixture, pcm } from "./voice-fixture.ts";

test("单路始终跳过备用遍，双路播放或全满时不排队补发", async () => {
  const gate = new TtsGate();
  const open = vi.fn(async (): Promise<never> => { throw new Error("不应请求备用合成"); });
  const spare = (limit: number) => openGatedSpeech(gate, limit, "spare", open);
  await assert.rejects(spare(1), TtsBusyError);
  const first = await gate.acquire(2, "play");
  await assert.rejects(spare(2), TtsBusyError);
  const next = await gate.acquire(2, "prefetch");
  const full = spare(2);
  first();
  next();
  await assert.rejects(full, TtsBusyError);
  assert.equal(open.mock.calls.length, 0);
  assert.equal(gate.inFlight, 0);
});

test("三路并发只允许一遍备用，批量任务也不占下句预留位置", async () => {
  const gate = new TtsGate();
  const first = await gate.acquire(3, "play");
  const [extra, skipped] = await Promise.allSettled([gate.acquire(3, "spare"), gate.acquire(3, "spare")]);
  assert.equal(extra.status, "fulfilled");
  assert.equal(skipped.status, "rejected");
  assert.ok(skipped.reason instanceof TtsBusyError);
  const batch = gate.acquire(3, "batch");
  assert.equal(gate.inFlight, 2);
  const next = await gate.acquire(3, "prefetch");
  extra.value();
  first();
  (await batch)();
  next();
  assert.equal(gate.inFlight, 0);
});

test("上调并发时先唤醒已经等待的点播，不被新增的备用遍插队", async () => {
  const gate = new TtsGate();
  const batch = await gate.acquire(1, "batch");
  const play = gate.acquire(1, "play");
  await assert.rejects(gate.acquire(3, "spare"), TtsBusyError);
  assert.equal(gate.inFlight, 2);
  (await play)();
  batch();
});

test("点播和预取不等套餐，制作台等待同一次探测，显式配置不发请求", async () => {
  const config = { ...loadConfig({}), breezeApiKey: "gate-playback-test" };
  const pending = Promise.withResolvers<Response>();
  const probe = vi.fn(() => pending.promise);
  const manual = { ...config, ttsConcurrency: 1 };
  assert.equal(await ttsPlaybackConcurrency(manual, probe), 1);
  assert.equal(await ttsConcurrency(manual, probe), 1);
  assert.equal(probe.mock.calls.length, 0);
  assert.equal(await ttsPlaybackConcurrency(config, probe), FALLBACK_TTS_CONCURRENCY);
  assert.equal(await ttsPlaybackConcurrency(config, probe), FALLBACK_TTS_CONCURRENCY);
  assert.equal(probe.mock.calls.length, 1);
  const studio = ttsConcurrency(config, probe);
  pending.resolve(Response.json({ max_concurrent_generations: 6 }));
  assert.equal(await studio, 6);
  assert.equal(await ttsPlaybackConcurrency(config, probe), 6);
  assert.equal(probe.mock.calls.length, 1);
});

test("双路连读且设定三遍时，第一句未收完就能发第二句，只合成实际要播的两句", async () => {
  const body = new TransformStream<Uint8Array, Uint8Array>();
  const fetch = vi.fn(async () => pcm());
  fetch.mockResolvedValueOnce(new Response(body.readable, { headers: { "Content-Type": "audio/pcm" } }));
  const { app, config, post } = await fixture({ ttsFetch: fetch });
  config.ttsCandidates = 3;
  config.dailyTtsLimit = 2;
  const first = await post("s4/p0", false);
  const second = await app.request("/api/tts/s4/p1", {
    method: "POST", headers: { authorization: "Bearer reader", accept: "audio/mpeg" },
    body: JSON.stringify({ prefetch: true }),
  });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.ok((await second.arrayBuffer()).byteLength > 0);
  const writer = body.writable.getWriter();
  await writer.write(new Uint8Array(4800).fill(21));
  await writer.close();
  assert.ok((await first.arrayBuffer()).byteLength > 0);
  assert.equal(fetch.mock.calls.length, 2);
});

test("双路的导演补录可以依次排队，玩家随时能插入下一句，单路不排队", async () => {
  const gate = new TtsGate();
  await assert.rejects(gate.acquire(1, "refine"), TtsBusyError);
  const original = await gate.acquire(2, "play");
  const wait1 = gate.acquire(2, "refine");
  const wait2 = gate.acquire(2, "refine");
  assert.equal(gate.inFlight, 1);
  const next = await gate.acquire(2, "play");
  original();
  assert.equal(gate.inFlight, 1);
  next();
  const release = await wait1;
  assert.equal(gate.inFlight, 1);
  const another = await gate.acquire(2, "play");
  release();
  assert.equal(gate.inFlight, 1);
  another();
  (await wait2)();
  assert.equal(gate.inFlight, 0);
});
