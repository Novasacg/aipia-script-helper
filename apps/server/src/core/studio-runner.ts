import { getJson, putJson } from "../storage/types.ts";
import type { ScriptDoc } from "../types.ts";
import { loadScript } from "./script-loader.ts";
import { captureScriptGeneration, ScriptUnavailableError, withCurrentScriptGeneration, type ScriptGenerationToken } from "./script-lifecycle.ts";
import { ScopedSerialLock } from "./serial-lock.ts";
import {
  addTakes,
  isProblem,
  jobKey,
  loadLine,
  loadProject,
  loadStudioContext,
  resolveLine,
  storeTake,
  StudioInputError,
  takeBlobKey,
  updateLine,
  updateProject,
  type EffectiveLine,
  type SpeakableLine,
  type StudioContext,
  type StudioEnv,
  type StudioLine,
  type Take,
} from "./studio.ts";
import { loadTtsAudio, openSpeechStream, TTS_MAX_AUDIO_BYTES, ttsEnabled, TtsUpstreamError, ttsUpstreamUserMessage, type SpeechTake } from "./tts.ts";
import { openGatedSpeech, ttsConcurrency, type TtsPriority } from "./tts-gate.ts";
import { chooseSteadiestTake, speechUnits, type SpeechFeatures } from "./tts-select.ts";
import type { KVStore } from "../storage/types.ts";

/**
 * 制作台的全本合成:后台任务,不绑在 HTTP 连接上。
 * 任务状态存在 `studio-job:{剧本}`,进度不另存:每句的版本和选中本来就在逐句文档里,
 * 续跑时重新算「还差哪些句」,所以暂停后再开始、服务重启后都从还差的句子接着跑。
 * 注册表在进程内存,单实例部署够用;多实例要改成共享锁。
 */

export type StudioJobState = "running" | "paused" | "done" | "failed";

export interface StudioJob {
  state: StudioJobState;
  startedBy: string;
  startedAt: string;
  updatedAt: string;
  /** 只合成这些句(合成本场 / 合成选中的句子);不填 = 全本 */
  pids?: string[];
  total: number;
  /** 已过了一遍的句数(含没改、跳过的) */
  done: number;
  /** 复用的:选回旧版本、从阅读器缓存复制,不花钱 */
  reused: number;
  synthesized: number;
  failed: number;
  lastError?: string;
}

/** 连续失败这么多句(多半是 Key 失效、额度用完)整个任务停下 */
export const STUDIO_MAX_CONSECUTIVE_FAILURES = 5;

const jobLocks = new ScopedSerialLock<KVStore, string>();

export async function loadJob(store: KVStore, id: string): Promise<StudioJob | null> {
  return getJson<StudioJob>(store, jobKey(id));
}

function saveJob(store: KVStore, id: string, generation: ScriptGenerationToken | null, job: StudioJob): Promise<void> {
  const write = () => jobLocks.run(store, id, () => putJson(store, jobKey(id), { ...job, updatedAt: new Date().toISOString() }));
  return generation ? withCurrentScriptGeneration(store, generation, write) : write();
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 给管理员看的失败原因:上游错误归类 + 状态码,其余照原文 */
function failureText(error: unknown): string {
  if (error instanceof TtsUpstreamError) return `${ttsUpstreamUserMessage(error.status)}(${error.status || "连不上"})`;
  return errorText(error).slice(0, 200);
}

/** 读完一遍合成的音频流;超过上限报错 */
async function readTake(take: SpeechTake): Promise<{ bytes: Uint8Array<ArrayBuffer>; features: SpeechFeatures }> {
  const reader = take.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > TTS_MAX_AUDIO_BYTES) throw new TtsUpstreamError(200, `语音服务返回的音频过大(超过 ${TTS_MAX_AUDIO_BYTES} 字节)`);
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error instanceof TtsUpstreamError ? error : new TtsUpstreamError(0, `语音流中断:${errorText(error)}`);
  }
  if (!size) throw new TtsUpstreamError(200, "语音服务返回了空音频");
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, features: take.features() };
}

/** 同一请求合成 count 遍(并发,排同一个闸门);成功几遍返回几遍,全失败抛第一个错误 */
export async function synthesizeTakes(
  env: StudioEnv,
  eff: EffectiveLine,
  count: number,
  priority: TtsPriority,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; features: SpeechFeatures }[]> {
  const lanes = await ttsConcurrency(eff.config, env.ttsFetch);
  const open = () => openSpeechStream(eff.config, eff.request, env.ttsFetch);
  const results = await Promise.allSettled(Array.from({ length: count }, async () => readTake(await openGatedSpeech(env.gate, lanes, priority, open))));
  const ok = results.flatMap((r) => r.status === "fulfilled" ? [r.value] : []);
  if (!ok.length) throw (results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason;
  for (const r of results) if (r.status === "rejected") console.warn(`[studio] 有一遍没合成:${errorText(r.reason)}`);
  return ok;
}

/** 合成 / 复用之后写进逐句文档;锁定了的句子只加版本不改选中。超出上限的旧版本删掉音频 */
async function commitTakes(env: StudioEnv, ctx: StudioContext, generation: ScriptGenerationToken, pid: string, takes: Take[], select: number): Promise<StudioLine> {
  let dropped: Take[] = [];
  let line: StudioLine;
  try {
    line = await withCurrentScriptGeneration(env.store, generation, () => updateLine(env.store, ctx.doc.id, pid, (l) => {
      dropped = addTakes(l, takes, l.locked ? -1 : select);
      delete l.error;
    }));
  } catch (error) {
    // 剧本在合成途中被删了:刚写的音频文件没人认领,一起删掉
    for (const take of takes) await env.blobs.delete(takeBlobKey(ctx.doc.id, take.id)).catch(() => {});
    throw error;
  }
  for (const take of dropped) await env.blobs.delete(takeBlobKey(ctx.doc.id, take.id)).catch(() => {});
  return line;
}

async function recordStats(env: StudioEnv, generation: ScriptGenerationToken, id: string, text: string, takes: number): Promise<void> {
  if (!takes) return;
  await withCurrentScriptGeneration(env.store, generation, () => updateProject(env.store, id, (p) => {
    p.stats.takes += takes;
    p.stats.units += speechUnits(text) * takes;
  }));
}

/** 这句的导演说戏:工程按导演读才要;全本合成不设超时,人在等的(重生成)按阅读器的超时 */
function directionFor(env: StudioEnv, ctx: StudioContext, sl: SpeakableLine, batch: boolean) {
  return ctx.directed ? env.director.forLine(ctx.doc, sl.index, ctx.directConfig, batch ? { waitMs: Infinity } : {}) : Promise.resolve(null);
}

export type LineOutcome = "skipped" | "reused" | "synthesized" | "locked" | "invalid";

/**
 * 全本合成里的一句,没改的不花钱:
 * 选中版本就是当前键 → 跳过;已有版本是当前键 → 选它;阅读器的 tts: 里有 → 复制进来;都没有才合成。
 * 合成「每句几遍」(要哭的只一遍),挑离声音常态最近的那遍当选中,其余留着可以换。
 */
export async function fillLine(env: StudioEnv, ctx: StudioContext, sl: SpeakableLine, generation: ScriptGenerationToken): Promise<LineOutcome> {
  const id = ctx.doc.id;
  const line = await loadLine(env.store, id, sl.pid);
  if (line?.locked) return "locked";
  const eff = await resolveLine(ctx, sl, line, await directionFor(env, ctx, sl, true));
  if (isProblem(eff)) {
    await withCurrentScriptGeneration(env.store, generation, () => updateLine(env.store, id, sl.pid, (l) => {
      if (l.error === eff.problem) return false;
      l.error = eff.problem;
    }));
    return "invalid";
  }
  const selected = line?.takes.find((take) => take.id === line.selected);
  if (selected?.key === eff.key) return "skipped";
  const existing = line?.takes.findLast((take) => take.key === eff.key);
  if (existing) {
    await withCurrentScriptGeneration(env.store, generation, () => updateLine(env.store, id, sl.pid, (l) => {
      if (!l.locked) l.selected = existing.id;
      delete l.error;
    }));
    return "reused";
  }
  const cached = await loadTtsAudio(env.store, eff.key);
  if (cached) {
    await commitTakes(env, ctx, generation, sl.pid, [await storeTake(env, id, eff, cached.bytes, "cache")], 0);
    return "reused";
  }
  const count = eff.request.crying ? 1 : ctx.ttsConfig.ttsCandidates;
  const audios = await synthesizeTakes(env, eff, count, "batch");
  const takes = await Promise.all(audios.map((a) => storeTake(env, id, eff, a.bytes, "synth", a.features)));
  const pick = takes.length > 1
    ? await chooseSteadiestTake(env.store, eff.voiceId, eff.request.text, audios.map((a) => a.features), eff.request.speed).catch(() => 0)
    : 0;
  await commitTakes(env, ctx, generation, sl.pid, takes, pick);
  await recordStats(env, generation, id, eff.request.text, takes.length);
  return "synthesized";
}

/**
 * 手动重生成:按当前设置再合成 count 遍,新版本并列留着给人挑。
 * 选中版本还是当前设置的就不动;不是(没合成过或改了设置)就选新的里最稳的那遍。
 */
export async function regenerateLine(env: StudioEnv, ctx: StudioContext, sl: SpeakableLine, count: number): Promise<{ line: StudioLine; added: string[] }> {
  const id = ctx.doc.id;
  const generation = await captureScriptGeneration(env.store, id);
  const line = await loadLine(env.store, id, sl.pid);
  if (line?.locked) throw new StudioInputError("这句已锁定,先解锁再重生成");
  const eff = await resolveLine(ctx, sl, line, await directionFor(env, ctx, sl, false));
  if (isProblem(eff)) throw new StudioInputError(eff.problem);
  const audios = await synthesizeTakes(env, eff, count, "prefetch");
  const takes = await Promise.all(audios.map((a) => storeTake(env, id, eff, a.bytes, "synth", a.features)));
  const current = line?.takes.find((take) => take.id === line.selected)?.key === eff.key;
  let pick = -1;
  if (!current) {
    pick = takes.length > 1
      ? await chooseSteadiestTake(env.store, eff.voiceId, eff.request.text, audios.map((a) => a.features), eff.request.speed).catch(() => 0)
      : 0;
  }
  const saved = await commitTakes(env, ctx, generation, sl.pid, takes, pick);
  await recordStats(env, generation, id, eff.request.text, takes.length);
  return { line: saved, added: takes.map((take) => take.id) };
}

interface Run {
  pause: boolean;
  inflight: Set<string>;
}

export class StudioRunner {
  private readonly env: StudioEnv;
  private readonly runs = new Map<string, Run>();
  private readonly finished = new Map<string, Promise<void>>();

  constructor(env: StudioEnv) {
    this.env = env;
  }

  /** 正在合成的句子 */
  inflight(id: string): ReadonlySet<string> {
    return this.runs.get(id)?.inflight ?? new Set();
  }

  /** 进程里有没有在跑;pausing = 点了暂停、正在合成的句子还没落盘 */
  status(id: string): { running: boolean; pausing: boolean } {
    const run = this.runs.get(id);
    return { running: Boolean(run), pausing: Boolean(run?.pause) };
  }

  /** 测试用:等这个工程的任务跑完 */
  settled(id: string): Promise<void> {
    return this.finished.get(id) ?? Promise.resolve();
  }

  /** 开始(或接着)合成;已经在跑就原样返回 */
  async start(id: string, by: string, pids?: string[]): Promise<StudioJob> {
    const running = this.runs.get(id);
    if (running && !running.pause) return (await loadJob(this.env.store, id))!;
    // 正在暂停(合成中的句子还没落盘):等它停稳再重新开始
    if (running) await this.settled(id);
    const now = new Date().toISOString();
    const job: StudioJob = {
      state: "running",
      startedBy: by,
      startedAt: now,
      updatedAt: now,
      ...(pids?.length ? { pids } : {}),
      total: 0,
      done: 0,
      reused: 0,
      synthesized: 0,
      failed: 0,
    };
    await saveJob(this.env.store, id, null, job);
    this.launch(id);
    return job;
  }

  /** 暂停:正在合成的句子落了盘再停;进程里没在跑(比如上次没收尾)直接标暂停 */
  async pause(id: string): Promise<StudioJob | null> {
    const run = this.runs.get(id);
    if (run) {
      run.pause = true;
      return loadJob(this.env.store, id);
    }
    const job = await loadJob(this.env.store, id);
    if (job?.state === "running") {
      job.state = "paused";
      await saveJob(this.env.store, id, null, job);
    }
    return job;
  }

  /** 服务启动时:上次没跑完(state 还是 running)的任务接着跑 */
  async resumeAll(): Promise<string[]> {
    const resumed: string[] = [];
    for (const key of await this.env.store.list("studio-job:")) {
      const id = key.slice("studio-job:".length);
      const job = await loadJob(this.env.store, id);
      if (job?.state !== "running" || this.runs.has(id)) continue;
      this.launch(id);
      resumed.push(id);
    }
    if (resumed.length) console.log(`[studio] 接着跑上次没跑完的全本合成:${resumed.join(", ")}`);
    return resumed;
  }

  private launch(id: string): void {
    const run: Run = { pause: false, inflight: new Set() };
    this.runs.set(id, run);
    const done = this.loop(id, run)
      .catch((error) => console.warn(`[studio] ${id} 全本合成出错:${errorText(error)}`))
      .finally(() => {
        if (this.runs.get(id) === run) this.runs.delete(id);
      });
    this.finished.set(id, done);
  }

  private async loop(id: string, run: Run): Promise<void> {
    const store = this.env.store;
    const job = await loadJob(store, id);
    if (!job) return;
    const fail = async (message: string) => {
      await saveJob(store, id, null, { ...job, state: "failed", lastError: message }).catch(() => {});
    };
    let generation: ScriptGenerationToken;
    let doc: ScriptDoc | null;
    try {
      generation = await captureScriptGeneration(store, id);
      doc = await loadScript(store, id);
    } catch (error) {
      return fail(errorText(error));
    }
    const project = doc ? await loadProject(store, id) : null;
    if (!doc || !project) return fail(doc ? "工程不在了" : "剧本不在了");
    const ctx = await loadStudioContext(this.env, doc, project);
    if (!ttsEnabled(ctx.ttsConfig)) return fail("示范朗读未开启(没有 Breeze 密钥或声音)");

    const wanted = job.pids?.length ? new Set(job.pids) : null;
    const targets = ctx.lines.filter((sl) => !wanted || wanted.has(sl.pid));
    Object.assign(job, { total: targets.length, done: 0, reused: 0, synthesized: 0, failed: 0 });
    delete job.lastError;
    // 总数先存下:第一句要合成好几秒,这期间进度别显示 0/0
    try {
      await saveJob(store, id, generation, job);
    } catch (error) {
      if (error instanceof ScriptUnavailableError) return;
    }
    // 给阅读器留一路
    const workers = Math.max(1, (await ttsConcurrency(ctx.ttsConfig, this.env.ttsFetch)) - 1);
    let next = 0;
    let consecutive = 0;
    let stopped: "failed" | "gone" | null = null;

    const worker = async () => {
      while (!stopped && !run.pause && next < targets.length) {
        const sl = targets[next++]!;
        run.inflight.add(sl.pid);
        try {
          const outcome = await fillLine(this.env, ctx, sl, generation);
          if (outcome === "reused") job.reused++;
          if (outcome === "synthesized") job.synthesized++;
          if (outcome === "invalid") job.failed++;
          consecutive = 0;
        } catch (error) {
          if (error instanceof ScriptUnavailableError) {
            stopped = "gone";
            return;
          }
          const message = failureText(error);
          console.warn(`[studio] ${id}/${sl.pid} ${errorText(error)}`);
          job.failed++;
          job.lastError = message;
          await withCurrentScriptGeneration(store, generation, () => updateLine(store, id, sl.pid, (l) => {
            l.error = message;
          })).catch(() => {});
          if (++consecutive >= STUDIO_MAX_CONSECUTIVE_FAILURES) stopped = "failed";
        } finally {
          run.inflight.delete(sl.pid);
        }
        job.done++;
        await saveJob(store, id, generation, job).catch((error) => {
          if (error instanceof ScriptUnavailableError) stopped = "gone";
        });
      }
    };
    await Promise.all(Array.from({ length: workers }, worker));
    if (stopped === "gone") return; // 剧本被彻底删了:任务文档也删了,不再写回
    job.state = stopped === "failed" ? "failed" : run.pause && job.done < job.total ? "paused" : "done";
    await saveJob(store, id, generation, job).catch(() => {});
    console.log(`[studio] ${id} 全本合成${job.state === "done" ? "完成" : job.state === "paused" ? "暂停" : "停下"}:${job.done}/${job.total},合成 ${job.synthesized},复用 ${job.reused},失败 ${job.failed}`);
  }
}
