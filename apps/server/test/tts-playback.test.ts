import assert from "node:assert/strict";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { test, vi } from "vite-plus/test";
import { parseMp3Strict } from "../src/core/mp3-frames.ts";
import { getUsedToday } from "../src/core/quota.ts";
import { TtsJobRegistry } from "../src/core/tts-jobs.ts";
import { VoiceDirector } from "../src/core/voice-director.ts";
import { dialogue, fixture, pcm, reply } from "./voice-fixture.ts";

type Reader = Awaited<ReturnType<typeof fixture>>;
type Ticket = { src: string; cached: boolean; refining?: boolean };

function tone(hz: number) {
  const samples = Int16Array.from({ length: 12000 }, (_, i) => Math.round(6000 * Math.sin(2 * Math.PI * hz * i / 24000)));
  return new Uint8Array(samples.buffer);
}

async function ticket(reader: Reader, index = 0): Promise<Ticket> {
  const response = await reader.post("s4/p" + index);
  assert.equal(response.status, 200);
  return await response.json() as Ticket;
}

async function play(reader: Reader, { src }: Ticket): Promise<Uint8Array> {
  const response = await reader.app.request(src);
  assert.equal(response.status, 200);
  const bytes = new Uint8Array(await response.arrayBuffer());
  assert.ok(parseMp3Strict(bytes));
  return bytes;
}

// 上游由测试显式放行。这里的上限只防测试死锁，不拿机器速度作性能断言。
async function whileBlocked<T>(operation: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error("播放器仍在等待挂起的上游")), 2000);
  });
  try { return await Promise.race([operation, deadline]); }
  finally { clearTimeout(timeout); }
}

test("导演和套餐查询都挂起时，首句在 PCM 尾包到来前已有完整 MP3 帧", async () => {
  const gate = Promise.withResolvers<void>();
  const pcmStream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = pcmStream.writable.getWriter();
  const complete = vi.fn(async () => { await gate.promise; return reply(0, 1); });
  const entitlements = vi.fn(async () => {
    await gate.promise;
    return Response.json({ max_concurrent_generations: 4 });
  });
  const reader = await fixture({
    directorClient: () => ({ complete }),
    ttsFetch: async url => (url instanceof Request ? url.url : String(url)).endsWith("/entitlements") ? entitlements()
      : new Response(pcmStream.readable, { headers: { "content-type": "audio/pcm" } }),
  });
  Object.assign(reader.config, { ttsDirector: true, ttsConcurrency: 0, breezeApiKey: crypto.randomUUID() });
  try {
    const { src } = await whileBlocked(ticket(reader));
    const audio = await reader.app.request(src);
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get("content-type"), "audio/mpeg");
    const stream = audio.body!.getReader();
    const first = stream.read();
    await whileBlocked(writer.write(tone(200)));
    const { value } = await whileBlocked(first);
    assert.ok(value && parseMp3Strict(value)?.frames.length);
    await vi.waitFor(() => {
      assert.equal(complete.mock.calls.length, 1);
      assert.equal(entitlements.mock.calls.length, 1);
    });
    assert.deepEqual(await reader.store.list("tts:"), []);
    await writer.close();
    const chunks = [value];
    for (;;) {
      const next = await stream.read();
      if (next.done) break;
      chunks.push(next.value);
    }
    assert.ok(parseMp3Strict(Buffer.concat(chunks)));
  } finally {
    gate.resolve();
    await writer.abort().catch(() => {});
  }
});

test("最后 1 句额度并发点三场，拒绝的两场不发付费导演请求", async (t) => {
  const doc = dialogue(5);
  for (const index of [1, 3]) doc.paragraphs[index] = { id: "p" + index, index, type: "bgm", text: "换场" };
  const gate = Promise.withResolvers<void>();
  const complete = vi.fn(async () => { await gate.promise; return reply(0, 2, 4); });
  const synth = vi.fn(async () => pcm());
  const lookup = vi.spyOn(VoiceDirector.prototype, "forLine");
  t.onTestFinished(() => lookup.mockRestore());
  const reader = await fixture({ directorClient: () => ({ complete }), ttsFetch: synth }, doc);
  reader.config.ttsDirector = true;
  const requests = [0, 2, 4].map(i => Promise.resolve(reader.post("s4/p" + i)));
  try {
    const responses = await whileBlocked(Promise.all(requests));
    assert.deepEqual(responses.map(r => r.status).sort((a, b) => a - b), [200, 429, 429]);
    for (const response of responses) {
      if (response.ok) await play(reader, await response.json() as Ticket);
      else assert.equal((await response.json() as { code: string }).code, "quota_exceeded");
    }
  } finally {
    gate.resolve();
  }
  // 预热闸门会串行放行后面的场次，等所有已经发起的排戏结束再计数。
  await Promise.all(lookup.mock.results.map(r => r.value));
  assert.equal(await getUsedToday(reader.store, "__shared__", "tts"), 1);
  assert.equal(synth.mock.calls.length, 1);
  assert.equal(complete.mock.calls.length, 1);
  assert.equal((await reader.store.list("vdir:")).length, 1);
});

test("同句重叠请求遇到导演由冷转热，慢到的旧快照不重复扣费", async () => {
  const synth = vi.fn(async () => pcm());
  const reader = await fixture({ ttsFetch: synth });
  const { config, store, doc } = reader;
  Object.assign(config, { ttsDirector: true, dailyTtsLimit: 3 });
  const snapshot = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first = true;
  let slowDisk = false;
  const get = store.get.bind(store);
  store.get = async key => {
    const result = await get(key);
    if (key.startsWith("vdir:") && first) {
      first = false;
      snapshot.resolve();
      await release.promise;
    } else if (key.startsWith("vdir:") && slowDisk) {
      // 模拟真实 KV 查询跨事件循环，不能将未及时返回误判为空缓存。
      await delay(8);
    }
    return result;
  };
  const stale = ticket(reader);
  let fresh: Promise<Ticket>;
  try {
    await whileBlocked(snapshot.promise);
    await new VoiceDirector(store, { clientFor: () => ({ complete: async () => reply(0, 1) }) }).directAll(doc, config);
    // 若新请求能先完成，重现旧读晚归；若已串行，模拟旧读 50ms 后返回，放行两个请求。
    fresh = ticket(reader);
    await Promise.race([fresh, delay(50)]);
    slowDisk = true;
  } finally { release.resolve(); }
  const [firstTicket, nextTicket] = await Promise.all([stale, fresh]);
  assert.deepEqual(await play(reader, firstTicket), await play(reader, nextTicket));
  assert.equal(synth.mock.calls.length, 1);
  assert.equal(await getUsedToday(store, "__shared__", "tts"), 1);
});

test("后台补录仅收到响应头时，重播仍立即使用已完成首版，补录失败也不影响旧票", async (t) => {
  const gate = Promise.withResolvers<void>();
  t.onTestFinished(() => gate.resolve());
  const pending = new TransformStream<Uint8Array, Uint8Array>();
  const second = Promise.withResolvers<void>();
  const synth = vi.fn(async () => {
    if (synth.mock.calls.length === 1) return pcm();
    second.resolve();
    return new Response(pending.readable, { headers: { "content-type": "audio/pcm" } });
  });
  const reader = await fixture({
    directorClient: () => ({ complete: async () => { await gate.promise; return reply(0, 1); } }),
    ttsFetch: synth,
  });
  Object.assign(reader.config, { ttsDirector: true, ttsCandidates: 2 });
  const original = await whileBlocked(ticket(reader));
  const bytes = await play(reader, original);
  gate.resolve();
  try {
    await whileBlocked(second.promise);
    await nextTurn();
    const replay = await whileBlocked(ticket(reader));
    assert.equal(replay.cached, true);
    assert.deepEqual(await whileBlocked(play(reader, replay)), bytes);
  } finally {
    await pending.writable.abort(new Error("可选补录中断")).catch(() => {});
  }
  await nextTurn();
  assert.deepEqual(await play(reader, original), bytes);
  assert.deepEqual(await play(reader, await ticket(reader)), bytes);
  assert.equal(await getUsedToday(reader.store, "__shared__", "tts"), 1);
  assert.equal(synth.mock.calls.length, 2);
});

test("补录成功只用原来的两遍预算。新票拿到导演版，旧票仍是首版，重播不扣第二句", async (t) => {
  const gate = Promise.withResolvers<void>();
  t.onTestFinished(() => gate.resolve());
  const instructions: string[] = [];
  const reader = await fixture({
    directorClient: () => ({ complete: async () => { await gate.promise; return reply(0, 1); } }),
    ttsFetch: async (_, init) => {
      assert.ok(typeof init?.body === "string");
      instructions.push(JSON.parse(init.body).instructions);
      return pcm(tone(instructions.length === 1 ? 180 : 310));
    },
  });
  Object.assign(reader.config, { ttsDirector: true, ttsCandidates: 2 });
  const original = await whileBlocked(ticket(reader));
  const first = await play(reader, original);
  assert.equal(original.refining, true);
  assert.equal(instructions.length, 1);
  gate.resolve();
  await vi.waitFor(async () => assert.equal((await reader.store.list("tts:")).length, 2));
  const updated = await ticket(reader);
  assert.equal(updated.cached, true);
  const second = await play(reader, updated);
  assert.notDeepEqual(first, second);
  assert.deepEqual(await play(reader, original), first);
  assert.deepEqual(await play(reader, await ticket(reader)), second);
  assert.equal(instructions.length, 2);
  assert.doesNotMatch(instructions[0], /平静作答0/u);
  assert.match(instructions[1], /平静作答0/u);
  assert.equal(await getUsedToday(reader.store, "__shared__", "tts"), 1);
});

test("导演补录传输正常但已削波时，重播仍保留清晰的首版", async (t) => {
  const gate = Promise.withResolvers<void>();
  t.onTestFinished(() => gate.resolve());
  const synth = vi.fn(async () => pcm(tone(180)));
  const clipped = tone(180);
  new Int16Array(clipped.buffer).fill(32767, 500, 1000);
  synth.mockResolvedValueOnce(pcm(tone(180))).mockResolvedValueOnce(pcm(clipped));
  const reader = await fixture({
    directorClient: () => ({ complete: async () => { await gate.promise; return reply(0, 1); } }),
    ttsFetch: synth,
  });
  Object.assign(reader.config, { ttsDirector: true, ttsCandidates: 2 });
  const original = await whileBlocked(ticket(reader));
  const first = await play(reader, original);
  gate.resolve();
  await vi.waitFor(async () => assert.equal((await ticket(reader)).refining, false));
  assert.equal(synth.mock.calls.length, 2);
  assert.equal((await reader.store.list("tts:")).length, 1);
  assert.deepEqual(await play(reader, await ticket(reader)), first);
  assert.equal(await getUsedToday(reader.store, "__shared__", "tts"), 1);
});

test("两处同音色的“好。”意图不同，后一句已就绪的说戏不被前一句的快读缓存遮住", async () => {
  const doc = dialogue(4);
  const text = ["今年陪我回家吧。", "好。", "从今往后，我们两不相欠。", "好。"];
  doc.paragraphs.forEach((p, i) => { p.role = i % 2 ? "乙" : "甲"; p.text = text[i]; });
  const gate = Promise.withResolvers<void>();
  const voices = ["邀请", "欣然答应", "冷淡回绝", "强忍委屈，冷冷应下"];
  const instructions: string[] = [];
  const reader = await fixture({
    directorClient: () => ({
      complete: async () => {
        await gate.promise;
        return { ...reply(), text: JSON.stringify({
          beats: [{ from: 0, energy: "low", tones: [] }],
          lines: voices.map((voice, index) => ({ index, voice })),
        }) };
      },
    }),
    ttsFetch: async (_, init) => {
      assert.ok(typeof init?.body === "string");
      instructions.push(JSON.parse(init.body).instructions);
      return pcm();
    },
  }, doc);
  Object.assign(reader.config, { ttsDirector: true, dailyTtsLimit: 4 });
  try { await play(reader, await whileBlocked(ticket(reader, 1))); }
  finally { gate.resolve(); }
  await vi.waitFor(async () => assert.equal((await reader.store.list("vdir:")).length, 1));
  await play(reader, await ticket(reader, 3));
  await play(reader, await ticket(reader, 3));
  assert.equal(instructions.length, 2);
  assert.match(instructions[1], /强忍委屈/u);
  assert.equal(await getUsedToday(reader.store, "__shared__", "tts"), 2);
});

test("首版落盘和内存交付均失败已退款，不继续付费补录", async (t) => {
  const gate = Promise.withResolvers<void>();
  const synth = vi.fn(async () => pcm());
  const reader = await fixture({
    directorClient: () => ({ complete: async () => { await gate.promise; return reply(0, 1); } }),
    ttsFetch: synth,
  });
  Object.assign(reader.config, { ttsDirector: true, ttsCandidates: 2 });
  const remember = vi.spyOn(TtsJobRegistry.prototype, "remember").mockReturnValue(false);
  t.onTestFinished(() => remember.mockRestore());
  const put = reader.store.put.bind(reader.store);
  reader.store.put = async (key, value) => {
    if (key.startsWith("tts:")) throw new Error("磁盘空间不足");
    await put(key, value);
  };
  try { await (await whileBlocked(Promise.resolve(reader.post("s4/p0", false)))).arrayBuffer(); }
  finally { gate.resolve(); }
  assert.equal(await getUsedToday(reader.store, "__shared__", "tts"), 0);
  await vi.waitFor(async () => assert.equal((await reader.store.list("vdir:")).length, 1));
  await nextTurn();
  assert.equal(remember.mock.calls.length, 1);
  assert.equal(synth.mock.calls.length, 1);
});
