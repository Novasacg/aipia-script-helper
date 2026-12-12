import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vite-plus/test";
import { putJson, type BlobStore } from "../src/storage/types.ts";
import { FsBlobStore } from "../src/storage/fs-blob-store.ts";
import { concatMp3, gainSteps, inspectMp3, msToFrames, parseMp3Strict } from "../src/core/mp3-frames.ts";
import {
  addTakes, captureStudioGeneration, cleanRoles, deleteStudioProject, emptyCanvas, exportBlobKey,
  getOrCreateProject, isProblem, jobKey, layeredParams, lineKey, loadLine, loadLines, loadProject, loadStudioContext,
  newProject, projectKey, resolveAll, resolveLine, storeTake, studioChanges, takeBlobKey, updateLine,
  type StudioEnv, type Take, type ResolvedLine,
} from "../src/core/studio.ts";
import { exportStudio, listExports, renderStudioAudio, STUDIO_KEEP_EXPORTS, timelineToSrt } from "../src/core/studio-export.ts";
import { fillLine, loadJob, regenerateLine, StudioRunner } from "../src/core/studio-runner.ts";
import { createSession, createUser } from "../src/core/users.ts";
import { TtsGate } from "../src/core/tts-gate.ts";
import { VoiceDirector } from "../src/core/voice-director.ts";
import { ScriptUnavailableError } from "../src/core/script-lifecycle.ts";
import { delayedAudio, dialogue, fixture, pcm } from "./voice-fixture.ts";

async function studio(fetch: typeof globalThis.fetch = async () => pcm(), count = 2) {
  const base = await fixture({ ttsFetch: fetch }, dialogue(count));
  const { store, blobs, config, doc } = base;
  const project = newProject(doc, "admin", {}, "annotation");
  await putJson(store, projectKey(doc.id), project);
  const env: StudioEnv = { store, blobs, config, ttsFetch: fetch, gate: new TtsGate(), director: new VoiceDirector(store) };
  const runner = new StudioRunner(env);
  const ctx = await loadStudioContext(env, doc, project);
  const token = await captureStudioGeneration(store, doc.id);
  const sl = ctx.lines[0];
  const eff = await resolveLine(ctx, sl, null, null);
  assert.ok(!isProblem(eff));
  return { ...base, project, env, runner, ctx, token, sl, eff };
}

// 自产格式的完整 MPEG-2 Layer III 帧，固定的非零增益字段便于逐字节比较。
function mp3(count = 3) {
  const bytes = new Uint8Array(count * 288);
  for (let i = 0; i < count; i++) bytes.set([0xff, 0xf3, 0xa4, 0xc0, 0, 0x11, 0, 1, 128], 288 * i);
  return bytes;
}

async function seed(f: Awaited<ReturnType<typeof studio>>, n = 1) {
  const takes: Take[] = [];
  for (let i = 0; i < n; i++) takes.push(await storeTake(f.env, "s4", f.eff, mp3(), "synth"));
  await updateLine(f.store, "s4", "p0", line => { addTakes(line, takes, 0); });
  return takes;
}

test("同一工程并发建 20 次只有一次 created，已有编辑不被覆盖", async () => {
  const { doc, store } = await fixture();
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    getOrCreateProject(store, newProject(doc, String(i), {}, "annotation"))));
  assert.equal(results.filter(r => r.created).length, 1);
  assert.equal(new Set(results.map(r => r.project.createdBy)).size, 1);
  assert.equal(results[0].project.v, 1);
});

test("删除并重建工程后，悬挂的单句重生成不能落行、写统计或遗留 Blob", async () => {
  const audio = delayedAudio();
  const f = await studio(audio.fetch);
  const pending = regenerateLine(f.env, f.ctx, f.sl, 1);
  await audio.entered;
  await deleteStudioProject(f.store, f.blobs, "s4");
  await getOrCreateProject(f.store, newProject(f.doc, "new", {}, "annotation"));
  audio.release();
  await assert.rejects(pending, ScriptUnavailableError);
  assert.equal((await loadProject(f.store, "s4"))?.stats.takes, 0);
  assert.equal(await loadLine(f.store, "s4", "p0"), null);
  assert.equal(f.blobs.data.size, 0);
});

test("硬删只清理旧文件，慢删除期间同本新工程及其版本不会被二次清除", async () => {
  const f = await studio();
  const [old] = await seed(f);
  const admin = await f.admin();
  const deleting = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const remove = f.blobs.delete.bind(f.blobs);
  f.blobs.delete = async key => { deleting.resolve(); await finish.promise; await remove(key); };
  const pending = admin("!/scripts/s4", "DELETE");
  await deleting.promise;
  await putJson(f.store, "script:s4", f.doc);
  const res = await admin("", "POST", { scriptId: "s4", source: "annotation" });
  assert.equal(res.status, 200);
  const [fresh] = await seed(f);
  finish.resolve();
  assert.equal((await pending).status, 200);
  assert.ok(await loadProject(f.store, "s4"));
  assert.equal((await loadLine(f.store, "s4", "p0"))?.selected, fresh.id);
  assert.ok(f.blobs.data.has(takeBlobKey("s4", fresh.id)));
  assert.ok(!f.blobs.data.has(takeBlobKey("s4", old.id)));
});

test("并发 start 二十次与 resumeAll 竞争，只有一个 runId 和一次付费请求", async () => {
  const audio = delayedAudio();
  const { runner, store } = await studio(audio.fetch);
  const jobs = await Promise.all(Array.from({ length: 20 }, () => runner.start("s4", "admin", ["p0"])));
  await audio.entered;
  assert.equal(new Set(jobs.map(j => j.runId)).size, 1);
  assert.deepEqual(await runner.resumeAll(), []);
  audio.release();
  await runner.settled("s4");
  assert.equal(audio.count(), 1);
  assert.equal((await loadJob(store, "s4"))?.state, "done");
  assert.equal((await loadLine(store, "s4", "p0"))?.takes.length, 1);
  assert.equal((await loadProject(store, "s4"))?.stats.takes, 1);
  assert.equal(runner.status("s4").running, false);
});

test("暂停立即持久化，旧进度不能覆盖，模拟进程恢复不再合成", async () => {
  const audio = delayedAudio();
  const { runner, store, env } = await studio(audio.fetch);
  await runner.start("s4", "admin");
  await audio.entered;
  await runner.pause("s4");
  const snapshot = await loadJob(store, "s4");
  assert.equal(snapshot?.pauseRequested, true);
  assert.equal(snapshot?.state, "running");
  audio.release();
  await runner.settled("s4");
  assert.equal((await loadJob(store, "s4"))?.pauseRequested, true);
  assert.equal((await loadJob(store, "s4"))?.state, "paused");
  await putJson(store, jobKey("s4"), snapshot);
  assert.deepEqual(await new StudioRunner(env).resumeAll(), []);
  assert.equal((await loadJob(store, "s4"))?.state, "paused");
  assert.equal(audio.count(), 1);
});

for (const key of ["studio-job:s4", "config:settings", "studio:s4"]) {
  test("循环预读 " + key + " 报错后持久化 failed，允许下一次启动", async () => {
    const { runner, store } = await studio();
    const get = store.get.bind(store);
    let thrown = false;
    store.get = async k => {
      if (k === key && store.data.has(jobKey("s4")) && !thrown) {
        thrown = true;
        throw new Error("预读异常");
      }
      return get(k);
    };
    await runner.start("s4", "admin", ["p0"]);
    await runner.settled("s4");
    assert.equal(thrown, true);
    assert.equal((await loadJob(store, "s4"))?.state, "failed");
    assert.equal(runner.status("s4").running, false);
    await runner.start("s4", "admin", ["p0"]);
    await runner.settled("s4");
    assert.equal((await loadJob(store, "s4"))?.state, "done");
  });
}

test("同范围去重复用，异范围返回 409，轻量轮询带进度和变化行", async () => {
  const audio = delayedAudio();
  const f = await studio(audio.fetch);
  const req = await f.admin();
  const submit = async (pids: string[]) => req("/s4/synthesize", "POST", { pids });
  const first = await (await submit(Array(3001).fill("p0"))).json() as { started: boolean };
  assert.equal(first.started, true);
  await audio.entered;
  const again = await (await submit(["p0"])).json() as { started: boolean; reused: boolean };
  assert.deepEqual([again.started, again.reused], [false, true]);
  assert.equal((await submit(["p1"])).status, 409);
  audio.release();
  await vi.waitFor(async () => assert.equal((await loadJob(f.store, "s4"))?.state, "done"));
  const status = await (await req("/s4/job?since=0")).json() as { changedPids: string[]; changeSeq: number; direction: unknown };
  assert.deepEqual(status.changedPids, ["p0"]);
  assert.equal(status.direction, null);
  assert.deepEqual(studioChanges(f.store, "s4", status.changeSeq).changedPids, []);
  assert.equal(audio.count(), 1);
  const view = await (await req()).json() as { job: { state: string }; lines: { status: string }[] };
  assert.equal(view.job.state, "done");
  assert.equal(view.lines[0].status, "ready");
});

test("损坏请求、非对象、非字符串或未知 pids 均不能清画布或触发全本", async () => {
  const fetch = vi.fn(async () => pcm());
  const { store, admin } = await studio(fetch);
  const req = await admin();
  const original = await store.get(projectKey("s4"));
  for (const bad of ["", "{", "null", "[]", "true", { canvas: null }, { canvas: [] }, { canvas: {} }]) {
    assert.equal((await req("/s4/canvas", "PUT", bad)).status, 400);
    assert.equal((await req("/s4/synthesize", "POST", bad)).status, 400);
  }
  for (const path of ["direct", "pause", "lines/p0/takes"]) {
    assert.equal((await req("/s4/" + path, "POST", "{")).status, 400);
  }
  for (const count of [false, [], 0, 1.2, 4]) {
    assert.equal((await req("/s4/lines/p0/takes", "POST", { count })).status, 400);
  }
  for (const pids of [true, "p0", [], [1], ["p0", null], ["p0", "wrong"]]) {
    assert.equal((await req("/s4/synthesize", "POST", { pids })).status, 400);
  }
  assert.equal(await store.get(projectKey("s4")), original);
  assert.equal(await loadJob(store, "s4"), null);
  assert.equal(fetch.mock.calls.length, 0);
});

test("拒绝超过节点、连线、场次、已知 PID 上限的完整提交", async () => {
  const f = await studio(undefined, 3001);
  const req = await f.admin();
  for (const extra of [{ nodes: Array(501).fill({}) }, { edges: Array(3001).fill({}) },
    { scenes: Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [i, { x: 0, y: 0 }])) }]) {
    const res = await req("/s4/canvas", "PUT", { canvas: { ...emptyCanvas(), ...extra } });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /最多/);
  }
  const res = await req("/s4/synthesize", "POST", { pids: f.doc.paragraphs.map(p => p.id) });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /3000/);
  assert.equal(await loadJob(f.store, "s4"), null);
});

test("旧工程默认修订 0，跨会话冲突返回最新画布和角色，最小视口更新不冲突", async () => {
  const f = await studio();
  const req = await f.admin();
  delete f.project.canvasRev;
  delete f.project.rolesRev;
  await putJson(f.store, projectKey("s4"), f.project);
  const canvas = emptyCanvas();
  canvas.nodes[0].x = 24;
  const put = (body: unknown) => req("/s4/canvas", "PUT", body);
  assert.equal((await put({ canvas, baseRevision: 0, clientSession: "a", clientSeq: 2 })).status, 200);
  const conflict = await put({ canvas: emptyCanvas(), baseRevision: 0, clientSession: "b", clientSeq: 1 });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as { canvas: typeof canvas }).canvas.nodes[0].x, 24);
  assert.equal((await put({ viewportOnly: true, baseRevision: 0, canvas: { viewport: { x: 5, y: 1, zoom: 2 } } })).status, 200);
  const project = await loadProject(f.store, "s4");
  assert.equal(project?.canvasRev, 1);
  assert.equal(project?.canvas.nodes[0].x, 24);
  assert.equal(project?.canvas.viewport.zoom, 2);
  const roles = { 甲: { speed: 1.3 } };
  assert.equal((await req("/s4", "PATCH", { roles, baseRevision: 0 })).status, 200);
  const stale = await req("/s4", "PATCH", { roles: {}, baseRevision: 0 });
  assert.equal(stale.status, 409);
  assert.deepEqual((await stale.json() as { project: typeof project })?.project?.roles, roles);
  assert.equal((await req("/s4", "PATCH", { roles: {} })).status, 200);
  await req("/s4", "DELETE");
  await req("", "POST", { scriptId: "s4" });
  await put({ canvas, clientSession: "a", clientSeq: 1 });
  assert.equal((await loadProject(f.store, "s4"))?.canvas.nodes[0].x, 24);
});

test("重生成期间人工选片和改词都保留，新版本只追加", async () => {
  const audio = delayedAudio();
  const f = await studio(audio.fetch);
  const takes = await seed(f, 2);
  await updateLine(f.store, "s4", "p0", l => { l.overrides.text = "已改词"; });
  const pending = regenerateLine(f.env, f.ctx, f.sl, 1);
  await audio.entered;
  await updateLine(f.store, "s4", "p0", l => { l.selected = takes[1].id; });
  audio.release();
  const { line } = await pending;
  assert.equal(line.selected, takes[1].id);
  assert.equal(line.takes.length, 3);
  assert.equal(line.takes[2].subtitleText, "已改词");
});

test("批量合成期间改角色语速，不自动选旧请求的版本", async () => {
  const audio = delayedAudio();
  const f = await studio(audio.fetch);
  const pending = fillLine(f.env, f.ctx, f.sl, f.token);
  await audio.entered;
  await (await f.admin())("/s4", "PATCH", { roles: { 甲: { speed: 1.3 } } });
  audio.release();
  await pending;
  const line = await loadLine(f.store, "s4", "p0");
  assert.equal(line?.selected, null);
  assert.equal(line?.takes.length, 1);
});

test("复用旧版本检查文件期间删片，提交时不产生悬空 selected", async () => {
  const f = await studio();
  const [take] = await seed(f);
  await updateLine(f.store, "s4", "p0", line => { line.selected = null; });
  const get = f.blobs.get.bind(f.blobs);
  f.blobs.get = async key => {
    const result = await get(key);
    await updateLine(f.store, "s4", "p0", line => { line.takes = []; });
    return result;
  };
  await fillLine(f.env, f.ctx, f.sl, f.token);
  const line = await loadLine(f.store, "s4", "p0");
  assert.equal(line?.selected, null);
  assert.ok(!line?.takes.some(t => t.id === take.id));
});

test("多候选部分写入失败和行提交失败，均回收未引用文件", async () => {
  const f = await studio();
  const put = f.blobs.put.bind(f.blobs);
  let n = 0;
  f.blobs.put = async (...args) => {
    if (++n === 2) throw new Error("第二遍失败");
    await Promise.resolve();
    await put(...args);
  };
  await assert.rejects(regenerateLine(f.env, f.ctx, f.sl, 3), /第二遍失败/);
  assert.equal(f.blobs.data.size, 0);
  const write = f.store.put.bind(f.store);
  f.store.put = async (key, value) => {
    if (key === lineKey("s4", "p0")) throw new Error("行写入失败");
    await write(key, value);
  };
  await assert.rejects(regenerateLine(f.env, f.ctx, f.sl, 1), /行写入失败/);
  assert.equal(f.blobs.data.size, 0);
});

test("长声音 ID、角色显式 1.3 倍速与原型同名角色都可用", async () => {
  const f = await studio();
  const voiceId = "v".repeat(81);
  f.ctx.ttsConfig.ttsVoiceLibrary = [{ voiceId, gender: "male", name: "测试", note: "", previewUrl: null }];
  f.ctx.project.roles = cleanRoles({ constructor: { voiceId, speed: 1.3 } }, ["constructor"]);
  const eff = await resolveLine(f.ctx, { ...f.sl, role: "constructor" }, null, null);
  assert.ok(!isProblem(eff));
  assert.equal(eff.voiceId, voiceId);
  assert.equal(eff.request.speed, 1.3);
  assert.deepEqual(Object.keys(cleanRoles({ 甲: { voiceId: "b".repeat(129) } }, ["甲"])), []);
});

test("场次、逐句、人工风格索引逐项符合原连线顺序", async () => {
  const f = await studio();
  const canvas = f.project.canvas;
  const params = [{ speed: 1.1, pauseScale: 2 }, { volumeDb: -3, speed: 1.2 }, { speed: 1.3, volumeDb: 3 }];
  params.forEach((p, i) => canvas.nodes.push({ id: "n" + i, type: "style", x: 0, y: 0, params: p, name: "" }));
  canvas.edges = [
    { id: "e0", from: "n1", to: { kind: "line", pid: "p0" } },
    { id: "e1", from: "n0", to: { kind: "scene", id: "p0" } },
    { id: "e2", from: "n2", to: { kind: "scene", id: "p0" } },
    { id: "e3", from: "n0", to: { kind: "line", pid: "p0" } },
  ];
  const ctx = await loadStudioContext(f.env, f.doc, f.project);
  for (const sl of ctx.lines) {
    for (const own of [{}, { speed: 0.8 }, { volumeDb: -6 }]) {
      const expected = {};
      for (const kind of ["scene", "line"]) for (const edge of canvas.edges) {
        if (edge.to.kind !== kind) continue;
        if (edge.to.kind === "line" && edge.to.pid !== sl.pid) continue;
        Object.assign(expected, params[Number(edge.from.slice(1))]);
      }
      Object.assign(expected, own);
      assert.deepEqual(layeredParams(ctx.project, sl.sceneId, sl.pid, own, ctx.indexes), expected);
    }
  }
});

test("MP3 严格诊断截断帧、跳过字节、变声道和变采样率，兼容标签", () => {
  const bytes = mp3();
  const changed = (pos: number, byte: number) => { const copy = bytes.slice(); copy[pos] = byte; return copy; };
  for (const [input, reason] of [
    [bytes.slice(0, -1), "truncated"], [changed(288, 0), "unexpected_bytes"],
    [changed(291, 0), "format_changed"], [changed(290, 0xa0), "format_changed"],
  ] as const) {
    const result = inspectMp3(input);
    assert.ok("error" in result);
    assert.equal(result.error, reason);
    assert.equal(parseMp3Strict(input), null);
  }
  const tagged = new Uint8Array(10 + bytes.length + 128);
  tagged.set([73, 68, 51], 0);
  tagged.set(bytes, 10);
  tagged.set([84, 65, 71], 10 + bytes.length);
  assert.equal(parseMp3Strict(tagged)?.frames.length, 3);
  assert.equal(parseMp3Strict(bytes, { bytes: bytes.length, frames: 30 }), null);
  assert.equal(parseMp3Strict(bytes, { bytes: 3, frames: 3 }), null);
});

test("丢失和截断版本导出记 missing，下一轮批量分别补齐", async () => {
  for (const broken of [null, mp3().slice(0, -1), mp3(2)]) {
    const f = await studio(undefined, 1);
    const [take] = await seed(f);
    const key = takeBlobKey("s4", take.id);
    if (broken) f.blobs.data.set(key, broken);
    else f.blobs.data.delete(key);
    const lines = await resolveAll(f.env, f.ctx, await loadLines(f.store, "s4"));
    assert.deepEqual((await renderStudioAudio(f.env, "s4", lines)).missing, ["p0"]);
    assert.equal(await fillLine(f.env, f.ctx, f.sl, f.token), "synthesized");
    assert.notEqual((await loadLine(f.store, "s4", "p0"))?.selected, take.id);
  }
});

test("旧版音频加改词失败，字幕取版本原文，历史版本按 key 回退，stale 独立于错误", async () => {
  const f = await studio(async () => new Response(null, { status: 503 }), 1);
  await seed(f);
  await updateLine(f.store, "s4", "p0", line => { line.overrides.text = "新台词"; });
  await assert.rejects(fillLine(f.env, f.ctx, f.sl, f.token));
  const lines = await resolveAll(f.env, f.ctx, await loadLines(f.store, "s4"));
  assert.equal(lines[0].status, "failed");
  const take = lines[0].line!.takes[0];
  take.text = "停连改写。";
  const result = await renderStudioAudio(f.env, "s4", lines);
  assert.deepEqual(result.stale, ["p0"]);
  assert.equal(result.timeline[0].text, "第0句。");
  assert.match(timelineToSrt(result.timeline), /甲:第0句。/);
  delete take.subtitleText;
  assert.equal((await renderStudioAudio(f.env, "s4", lines)).timeline[0].text, take.text);
  const eff = lines[0].eff;
  assert.ok(!isProblem(eff));
  take.key = eff.key;
  assert.equal((await renderStudioAudio(f.env, "s4", lines)).timeline[0].text, "新台词");
});

test("流式导出遵守写端背压，逐句增益、静音、时长和回退输出逐字节等价", async () => {
  const f = await studio(undefined, 1);
  const [take] = await seed(f);
  const [first] = await resolveAll(f.env, f.ctx, await loadLines(f.store, "s4"));
  const bytes = mp3();
  const parsed = parseMp3Strict(bytes)!;
  const lines: ResolvedLine[] = Array.from({ length: 40 }, (_, i) => ({
    ...first, pauseMs: i ? 72 : 500, eff: { ...f.eff, volumeDb: i % 2 ? -3 : 1.5 },
  }));
  const expected = concatMp3([
    ...lines.flatMap((r, i) => [
      { kind: "silence" as const, frames: msToFrames(parsed.info, r.pauseMs) },
      { kind: "audio" as const, bytes, parsed, gainSteps: gainSteps(i % 2 ? -3 : 1.5) },
    ]),
    { kind: "silence", frames: msToFrames(parsed.info, 500) },
  ]);
  const chunks: Uint8Array[] = [];
  let read = 0;
  let written = 0;
  const stream: BlobStore = {
    put: async () => assert.fail("不应整本写入"),
    delete: async () => {}, list: async () => [],
    get: async key => {
      assert.equal(key, takeBlobKey("s4", take.id));
      assert.equal(read, written, "接受此句音频后才能读下一句");
      read++;
      return { bytes, contentType: "audio/mpeg" };
    },
    putStream: async (_key, source) => {
      for await (const chunk of source) {
        assert.ok(chunk.length <= 65536);
        chunks.push(chunk);
        if (chunk.length === bytes.length && chunks.length % 2 === 0) written++;
      }
    },
  };
  const record = await exportStudio({ ...f.env, blobs: stream }, "s4", lines, "admin", f.token);
  assert.equal(read, lines.length);
  assert.deepEqual(new Uint8Array(Buffer.concat(chunks)), expected.bytes);
  assert.equal(record.bytes, expected.bytes.length);
  assert.equal(record.duration, expected.frames * 24 / 1000);
  const fallback = await renderStudioAudio(f.env, "s4", lines);
  assert.deepEqual(fallback.bytes, expected.bytes);
  assert.deepEqual(fallback.timeline, record.timeline);
});

test("同工程并发导出串行，时间完全相同也保护刚返回的成品", async () => {
  const f = await studio(undefined, 1);
  await seed(f);
  const lines = await resolveAll(f.env, f.ctx, await loadLines(f.store, "s4"));
  let active = 0;
  const put = f.blobs.put.bind(f.blobs);
  f.blobs.put = async (...args) => {
    assert.equal(++active, 1);
    await put(...args);
    active--;
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-12T12:00:00.000Z"));
  try {
    const exports = await Promise.all(Array.from({ length: 8 }, () => exportStudio(f.env, "s4", lines, "admin", f.token)));
    const kept = await listExports(f.env, "s4");
    assert.equal(kept.length, STUDIO_KEEP_EXPORTS);
    assert.equal((await f.blobs.list("studio/s4/exports/")).length, STUDIO_KEEP_EXPORTS);
    assert.ok(kept.some(x => x.id === exports.at(-1)!.id));
    assert.ok(await f.blobs.get(exportBlobKey("s4", exports.at(-1)!.id)));
  } finally { vi.useRealTimers(); }
});

test("导出落盘后工程删除或元数据写失败，均不残留未提交成品", async () => {
  for (const remove of [false, true]) {
    const f = await studio(undefined, 1);
    await seed(f);
    const lines = await resolveAll(f.env, f.ctx, await loadLines(f.store, "s4"));
    if (remove) {
      const put = f.blobs.put.bind(f.blobs);
      f.blobs.put = async (...args) => {
        await deleteStudioProject(f.store, f.blobs, "s4");
        await put(...args);
      };
    } else {
      const put = f.store.put.bind(f.store);
      f.store.put = async (key, value) => {
        if (key.startsWith("studio-export:")) throw new Error("元数据写入失败");
        await put(key, value);
      };
    }
    await assert.rejects(exportStudio(f.env, "s4", lines, "admin", f.token));
    assert.deepEqual(await f.blobs.list("studio/s4/exports/"), []);
    assert.deepEqual(await listExports(f.env, "s4"), []);
  }
});

test("FsBlobStore 流式写入失败保留旧文件且清理临时文件，流式下载字节完整", async t => {
  const dir = await mkdtemp(join(tmpdir(), "studio-w4-"));
  t.onTestFinished(() => rm(dir, { force: true, recursive: true }));
  const blobs = new FsBlobStore(dir);
  const bytes = mp3(300);
  await blobs.putStream("old.mp3", (async function* () { yield bytes; })(), "audio/mpeg");
  for (const writeFirst of [false, true]) {
    const chunks = (async function* () { if (writeFirst) yield mp3(); throw new Error("中断"); })();
    await assert.rejects(blobs.putStream("old.mp3", chunks, "audio/mpeg"), /中断/);
  }
  assert.deepEqual(await readdir(dir), ["old.mp3"]);
  const file = await blobs.getStream("old.mp3");
  assert.ok(file);
  assert.deepEqual(new Uint8Array(await new Response(file.stream).arrayBuffer()), bytes);
  assert.equal(await blobs.getStream("missing.mp3"), null);
});

test("管理鉴权矩阵覆盖读写、付费、成品下载和硬删，匿名、普通账号与共享身份不能产生副作用", async () => {
  const fetch = vi.fn(async () => pcm());
  const f = await studio(fetch);
  const user = await createUser(f.store, { name: "member", password: "fixture-only", isAdmin: false, dailyLimit: null });
  assert.ok(!("error" in user));
  const member = await createSession(f.store, user.slug, user);
  for (const [path, method] of [
    ["studio", "GET"], ["studio", "POST"], ["studio/s4", "GET"], ["studio/s4", "PATCH"],
    ["studio/s4/canvas", "PUT"], ["studio/s4/lines", "PATCH"], ["studio/s4/lines/p0/takes", "POST"],
    ["studio/s4/direct", "POST"], ["studio/s4/synthesize", "POST"], ["studio/s4/job", "GET"],
    ["studio/s4/pause", "POST"], ["studio/s4/export", "POST"], ["studio/s4/exports", "GET"],
    ["studio/s4/exports/20261212000000-abcdef/audio", "GET"], ["studio/s4/takes/0000000000000000", "GET"],
    ["tts/preview", "POST"], ["tts-preview", "POST"], ["tts-voices", "POST"], ["tts-sample", "POST"],
    ["tts", "PUT"], ["studio/s4", "DELETE"], ["scripts/s4", "DELETE"], ["scripts/delete", "POST"],
  ]) for (const token of ["", "reader", member]) {
    const response = await f.app.request("/api/admin/" + path, {
      method, headers: token ? { authorization: "Bearer " + token } : {},
    });
    assert.equal(response.status, 401, path);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
  assert.equal(fetch.mock.calls.length, 0);
  const admin = await f.admin();
  assert.equal((await admin()).status, 200);
  assert.equal((await admin("!/tts-preview", "POST", {})).status, 200);
  assert.equal(fetch.mock.calls.length, 1);
});

test("同一存储上的两个调度器共享启动、恢复和等待状态", async () => {
  const audio = delayedAudio();
  const { runner, env } = await studio(audio.fetch);
  const peer = new StudioRunner(env);
  const jobs = await Promise.all([runner, peer].map(r => r.startWithResult("s4", "admin", ["p0"])));
  await audio.entered;
  assert.equal(jobs.filter(result => result.started).length, 1);
  assert.equal(jobs[0].job.runId, jobs[1].job.runId);
  assert.deepEqual(await peer.resumeAll(), []);
  assert.ok(peer.status("s4").running);
  audio.release();
  await peer.settled("s4");
  assert.equal(runner.status("s4").running, false);
  assert.equal(audio.count(), 1);
});

test("合成中切换后台模型，提交按最新配置核对请求键", async () => {
  const audio = delayedAudio();
  const f = await studio(audio.fetch);
  const pending = fillLine(f.env, f.ctx, f.sl, f.token);
  await audio.entered;
  f.config.ttsModel = "changed-model";
  audio.release();
  await pending;
  const line = await loadLine(f.store, "s4", "p0");
  assert.equal(line?.takes[0]?.key, f.eff.key);
  assert.equal(line?.selected, null);
});

test("增量轮询只解析变化行，不扫描全本逐句文档", async () => {
  const f = await studio();
  const req = await f.admin();
  await updateLine(f.store, "s4", "p0", l => { l.locked = true; });
  const since = studioChanges(f.store, "s4").changeSeq;
  await updateLine(f.store, "s4", "p1", l => { l.locked = true; });
  const list = vi.spyOn(f.store, "list");
  const get = vi.spyOn(f.store, "get");
  const view = await (await req("/s4/job?lines=1&since=" + since)).json() as {
    changedPids: string[]; lines: { pid: string; locked: boolean }[];
  };
  assert.deepEqual(view.changedPids, ["p1"]);
  assert.deepEqual(view.lines.map(l => [l.pid, l.locked]), [["p1", true]]);
  assert.equal(list.mock.calls.some(([key]) => key.startsWith("studio-line:")), false);
  assert.equal(get.mock.calls.some(([key]) => key === "studio-line:s4:p0"), false);
});

test("管理端硬删主动暂停在跑的批次，等旧循环退出且不再合成下一句", async () => {
  const audio = delayedAudio();
  const f = await studio(audio.fetch);
  const admin = await f.admin();
  await f.runner.start("s4", "admin");
  await audio.entered;
  let finished = false;
  const deletion = Promise.resolve(admin("!/scripts/s4", "DELETE")).then(res => { finished = true; return res; });
  try {
    await vi.waitFor(() => assert.ok(!f.store.data.has(jobKey("s4"))));
    assert.ok(f.runner.status("s4").pausing);
    assert.equal(finished, false);
  } finally {
    audio.release();
  }
  assert.equal((await deletion).status, 200);
  assert.equal(f.runner.status("s4").running, false);
  assert.equal(audio.count(), 1);
  assert.equal(await loadJob(f.store, "s4"), null);
  assert.equal(await loadProject(f.store, "s4"), null);
  assert.equal((await loadLines(f.store, "s4")).size, 0);
  assert.equal(f.blobs.data.size, 0);
});

test("仅命中锁定句的 PATCH 不写入存储也不递增变更序号", async () => {
  const f = await studio();
  const req = await f.admin();
  await updateLine(f.store, "s4", "p0", l => { l.locked = true; });
  const beforeSeq = studioChanges(f.store, "s4").changeSeq;
  const puts = vi.spyOn(f.store, "put");
  const res = await req("/s4/lines", "PATCH", { pids: ["p0"], overrides: { text: "试图改锁定句" } });
  assert.equal(res.status, 200);
  const body = await res.json() as { skipped: string[] };
  assert.deepEqual(body.skipped, ["p0"]);
  assert.equal(puts.mock.calls.length, 0);
  assert.equal(studioChanges(f.store, "s4").changeSeq, beforeSeq);
});

test("合成途中同号正文被新内容替换时，旧音频不再自动设为选中", async () => {
  const audio = delayedAudio();
  const f = await studio(audio.fetch);
  const pending = fillLine(f.env, f.ctx, f.sl, f.token);
  await audio.entered;
  const updatedDoc = { ...f.doc, contentHash: "changed-hash-after-reingest" };
  await putJson(f.store, "script:s4", updatedDoc);
  audio.release();
  await pending;
  const line = await loadLine(f.store, "s4", "p0");
  assert.ok(line?.takes.length === 1);
  assert.equal(line?.selected, null);
});
