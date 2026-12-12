import { getJson, putJson } from "../storage/types.ts";
import { parseMp3Strict } from "./mp3-frames.ts";
import { getSettings, resolveTaskConfig, resolveTtsConfig } from "./settings.ts";
import { loadScript } from "./script-loader.ts";
import { readCachedScriptDoc, scriptSnapshotEpoch, ScriptUnavailableError, type ScriptGenerationToken } from "./script-lifecycle.ts";
import {
  addTakes,
  assertStudioCurrent,
  captureStudioGeneration,
  contextGeneration,
  removeStudioData,
  studioControl,
  withStudioGeneration,
  type StudioGeneration,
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
import { loadTtsAudio, openSpeechStream, readAudioBytes, ttsEnabled, TtsUpstreamError, ttsUpstreamUserMessage } from "./tts.ts";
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
  runId?: string;
  pauseRequested?: boolean;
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

export async function loadJob(store: KVStore, id: string): Promise<StudioJob | null> {
  return getJson<StudioJob>(store, jobKey(id));
}

function saveJob(store: KVStore, id: string, job: StudioJob) {
  job.updatedAt = new Date().toISOString();
  return putJson(store, jobKey(id), job);
}

export class StudioJobConflict extends Error {}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 给管理员看的失败原因:上游错误归类 + 状态码,其余照原文 */
function failureText(error: unknown): string {
  if (error instanceof TtsUpstreamError) return `${ttsUpstreamUserMessage(error.status)}(${error.status || "连不上"})`;
  return errorText(error).slice(0, 200);
}

/** 同一请求合成 count 遍(并发,排同一个闸门);成功几遍返回几遍,全失败抛第一个错误 */
export async function synthesizeTakes(
  env: StudioEnv,
  eff: EffectiveLine,
  count: number,
  priority: TtsPriority,
  generation?: StudioGeneration,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; features: SpeechFeatures }[]> {
  const lanes = await ttsConcurrency(eff.config, env.ttsFetch);
  const open = (slot: AbortSignal) => {
    if (generation) assertStudioCurrent(env.store, generation);
    return openSpeechStream(eff.config, eff.request, env.ttsFetch, slot);
  };
  const results = await Promise.allSettled(Array.from({ length: count }, async () => {
    const take = await openGatedSpeech(env.gate, lanes, priority, open, undefined, signal);
    const bytes = await readAudioBytes(take.body);
    return { bytes, features: take.features() };
  }));
  const ok = results.flatMap((r) => r.status === "fulfilled" ? [r.value] : []);
  if (!ok.length) throw (results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason;
  for (const r of results) if (r.status === "rejected") console.warn(`[studio] 有一遍没合成:${errorText(r.reason)}`);
  return ok;
}

interface LineSnapshot {
  sl: SpeakableLine;
  eff: EffectiveLine;
  selected: string | null;
  revision: number;
}

async function stillCurrent(env: StudioEnv, ctx: StudioContext, before: LineSnapshot, line: StudioLine) {
  if (line.locked || line.selected !== before.selected || (line.revision ?? 0) !== before.revision) return false;
  // 校验最新正文快照：同 ID 剧本刷新/换版后，旧台词生成的音频保留历史记录但不得自动选中。
  const currentDoc = await readCachedScriptDoc(env.store, ctx.doc.id);
  if (
    !currentDoc ||
    currentDoc.id !== ctx.doc.id ||
    currentDoc.contentHash !== ctx.doc.contentHash ||
    scriptSnapshotEpoch(currentDoc) !== scriptSnapshotEpoch(ctx.doc)
  ) {
    return false;
  }
  const project = await loadProject(env.store, ctx.doc.id);
  if (!project || project.source !== ctx.project.source ||
      (project.rolesRev ?? 0) !== (ctx.project.rolesRev ?? 0) ||
      (project.canvasRev ?? 0) !== (ctx.project.canvasRev ?? 0)) return false;
  // 后台也可能在合成期间切换音色或模型。画布修订一致，沿用已建好的连线索引。
  const settings = await getSettings(env.store);
  const ttsConfig = resolveTtsConfig(env.config, settings);
  const directed = project.source === "director" && ttsConfig.ttsDirector;
  const directConfig = resolveTaskConfig(env.config, settings, "direct");
  const direction = directed
    ? await env.director.forLine(ctx.doc, before.sl.index, directConfig, { cachedOnly: true, generation: ctx.generation }) : null;
  const current = await resolveLine({ ...ctx, project, ttsConfig, directed, directConfig }, before.sl, line, direction);
  return !isProblem(current) && current.key === before.eff.key;
}

function clearError(line: StudioLine, key: string) {
  if (line.errorKey && line.errorKey !== key) return;
  delete line.error;
  delete line.errorKey;
}

async function discard(env: StudioEnv, id: string, takes: Take[]) {
  await Promise.all(takes.map(t => env.blobs.delete(takeBlobKey(id, t.id)).catch(() => {})));
}

/** 先等所有 Blob 写完，整组版本才可提交。失败时没有尚在写入的兄弟任务。 */
async function commitTakes(
  env: StudioEnv, ctx: StudioContext, token: StudioGeneration, before: LineSnapshot,
  audios: { bytes: Uint8Array; features?: SpeechFeatures }[], origin: Take["origin"], select: number,
) {
  const { id } = token;
  assertStudioCurrent(env.store, token);
  const results = await Promise.allSettled(audios.map(a => storeTake(env, id, before.eff, a.bytes, origin, a.features)));
  const takes = results.flatMap(r => r.status === "fulfilled" ? [r.value] : []);
  let dropped: Take[] = [];
  let line: StudioLine;
  try {
    const failure = results.find(r => r.status === "rejected");
    if (failure) throw failure.reason;
    line = await updateLine(env.store, id, before.sl.pid, async l => {
      const current = await stillCurrent(env, ctx, before, l);
      dropped = addTakes(l, takes, current ? select : -1);
      if (current) clearError(l, before.eff.key);
    }, token);
  } catch (error) {
    await discard(env, id, takes);
    throw error;
  }
  await discard(env, id, dropped);
  if (origin === "synth") await updateProject(env.store, id, p => {
    p.stats.takes += takes.length;
    p.stats.units += speechUnits(before.eff.request.text) * takes.length;
  }, token);
  return { line, added: takes.map(t => t.id) };
}

async function synthesizeLine(
  env: StudioEnv, ctx: StudioContext, token: StudioGeneration, before: LineSnapshot, count: number,
  batch: boolean, select: boolean, signal?: AbortSignal,
) {
  const { eff } = before;
  const audios = await synthesizeTakes(env, eff, count, batch ? "batch" : "prefetch", token, signal);
  assertStudioCurrent(env.store, token);
  const pick = !select ? -1 : audios.length === 1 ? 0 :
    await chooseSteadiestTake(env.store, eff.voiceId, eff.request.text, audios.map(a => a.features), eff.request.speed).catch(() => 0);
  return commitTakes(env, ctx, token, before, audios, "synth", pick);
}

async function prepareLine(env: StudioEnv, ctx: StudioContext, sl: SpeakableLine, token: StudioGeneration, batch: boolean) {
  assertStudioCurrent(env.store, token);
  const line = await loadLine(env.store, token.id, sl.pid);
  if (line?.locked) return null;
  const direction = ctx.directed ? await env.director.forLine(ctx.doc, sl.index, ctx.directConfig, {
    generation: token, waitMs: batch ? Infinity : undefined, prefetch: false,
  }) : null;
  assertStudioCurrent(env.store, token);
  const eff = await resolveLine(ctx, sl, line, direction);
  const revision = line?.revision ?? 0;
  return { line, eff, revision, selected: line?.selected ?? null, sl };
}

export type LineOutcome = "skipped" | "reused" | "synthesized" | "locked" | "invalid";

export async function fillLine(
  env: StudioEnv, ctx: StudioContext, sl: SpeakableLine, generation: ScriptGenerationToken, signal?: AbortSignal,
): Promise<LineOutcome> {
  const { store } = env;
  const token = contextGeneration(store, ctx);
  if (generation.store !== store || generation.id !== token.id || generation.epoch !== token.epoch ||
      ("projectEpoch" in generation && generation.projectEpoch !== token.projectEpoch)) throw new ScriptUnavailableError();
  const { id } = token;
  const prepared = await prepareLine(env, ctx, sl, token, true);
  if (!prepared) return "locked";
  const { line, eff, revision } = prepared;
  if (isProblem(eff)) {
    await updateLine(store, id, sl.pid, l => {
      if (l.locked || (l.revision ?? 0) !== revision || l.error === eff.problem) return false;
      l.error = eff.problem;
      l.errorKey = "invalid";
    }, token);
    return "invalid";
  }
  const before = { ...prepared, eff };
  try {
    // 选中的优先，其次是最近的完好版本。文件丢失、帧损坏都要继续找或重新生成。
    const matching = (line?.takes ?? []).filter(t => t.key === eff.key).reverse()
      .sort((a, b) => Number(b.id === line?.selected) - Number(a.id === line?.selected));
    for (const take of matching) {
      const audio = await env.blobs.get(takeBlobKey(id, take.id));
      if (!audio || !parseMp3Strict(audio.bytes, take)) continue;
      if (take.id === line?.selected) return "skipped";
      let reused = false;
      await updateLine(store, id, sl.pid, async l => {
        if (!l.takes.some(t => t.id === take.id && t.key === eff.key) || !await stillCurrent(env, ctx, before, l)) return false;
        l.selected = take.id;
        clearError(l, eff.key);
        reused = true;
      }, token);
      return reused ? "reused" : "skipped";
    }
    const cached = await loadTtsAudio(store, eff.key);
    if (cached && parseMp3Strict(cached.bytes)) {
      await commitTakes(env, ctx, token, before, [cached], "cache", 0);
      return "reused";
    }
    const count = eff.request.crying ? 1 : ctx.ttsConfig.ttsCandidates;
    await synthesizeLine(env, ctx, token, before, count, true, true, signal);
    return "synthesized";
  } catch (error) {
    if (!(error instanceof ScriptUnavailableError) && !signal?.aborted) {
      await updateLine(store, id, sl.pid, async l => {
        if (!await stillCurrent(env, ctx, before, l)) return false;
        l.error = failureText(error);
        l.errorKey = eff.key;
      }, token);
    }
    throw error;
  }
}

/** 手动重生成保留已有的同键选片，设置过期时才尝试自动选择。 */
export async function regenerateLine(env: StudioEnv, ctx: StudioContext, sl: SpeakableLine, count: number): Promise<{ line: StudioLine; added: string[] }> {
  const token = contextGeneration(env.store, ctx);
  const prepared = await prepareLine(env, ctx, sl, token, false);
  if (!prepared) throw new StudioInputError("这句已锁定,先解锁再重生成");
  const { line, eff } = prepared;
  if (isProblem(eff)) throw new StudioInputError(eff.problem);
  const current = line?.takes.find(t => t.id === line.selected)?.key === eff.key;
  return synthesizeLine(env, ctx, token, { ...prepared, eff }, count, false, !current);
}

interface Run {
  token: StudioGeneration;
  job: StudioJob;
  controller: AbortController;
  pause: boolean;
  inflight: Set<string>;
}

// 注册表与调度锁使用相同的作用域，避免同进程重建路由时重复启动仍在执行的任务。
interface RunRegistry {
  runs: Map<string, Run>;
  finished: Map<string, Promise<void>>;
}
const registries = new WeakMap<KVStore, RunRegistry>();

export class StudioRunner {
  private readonly env: StudioEnv;
  private readonly runs: RunRegistry["runs"];
  private readonly finished: RunRegistry["finished"];

  constructor(env: StudioEnv) {
    this.env = env;
    let registry = registries.get(env.store);
    if (!registry) {
      registry = { runs: new Map(), finished: new Map() };
      registries.set(env.store, registry);
    }
    this.runs = registry.runs;
    this.finished = registry.finished;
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

  /** 旧调用方仍直接拿 StudioJob，HTTP 层额外需要是否新启动的信息。 */
  async start(id: string, by: string, pids?: string[]): Promise<StudioJob> {
    return (await this.startWithResult(id, by, pids)).job;
  }

  async startWithResult(id: string, by: string, pids?: string[], generation?: StudioGeneration) {
    const { store } = this.env;
    const token = generation ?? await captureStudioGeneration(store, id);
    if (token.id !== id) throw new ScriptUnavailableError();
    const scope = pids ? [...new Set(pids)] : undefined;
    if (scope && !scope.length) throw new StudioInputError("要合成的句子不对");
    return studioControl.run(store, id, async () => {
      if (this.runs.get(id)?.pause) await this.settled(id);
      return withStudioGeneration(store, token, async () => {
        const running = this.runs.get(id);
        if (running) {
          const active = new Set(running.job.pids);
          if ((scope?.length ?? 0) !== active.size || scope?.some(pid => !active.has(pid))) {
            throw new StudioJobConflict("已有进行中的合成任务，请等待完成或先暂停再更换范围");
          }
          return { job: { ...running.job }, started: false, reused: true };
        }
        if (!await loadProject(store, id)) throw new ScriptUnavailableError();
        const now = new Date().toISOString();
        const job: StudioJob = {
          state: "running", runId: crypto.randomUUID(), startedBy: by, startedAt: now, updatedAt: now,
          ...(scope ? { pids: scope } : {}), total: 0, done: 0, reused: 0, synthesized: 0, failed: 0,
        };
        await saveJob(store, id, job);
        this.launch(id, token, job);
        return { job: { ...job }, started: true, reused: false };
      });
    });
  }

  private pauseLocked(id: string, token: StudioGeneration) {
    const { store } = this.env;
    return withStudioGeneration(store, token, async () => {
      const run = this.runs.get(id);
      const job = await loadJob(store, id);
      if (job?.state !== "running") return job;
      job.pauseRequested = true;
      if (!run) job.state = "paused";
      await saveJob(store, id, job);
      if (run) {
        run.pause = true;
        run.job.pauseRequested = true;
        run.controller.abort(); // 取消排队和退避，已经开始的音频照常落盘
      }
      return job;
    });
  }

  async pause(id: string): Promise<StudioJob | null> {
    const token = await captureStudioGeneration(this.env.store, id);
    return studioControl.run(this.env.store, id, () => this.pauseLocked(id, token));
  }

  /** 和启动/恢复互斥，等待旧循环时不占用剧本锁。硬删传入已有的剧本清理函数。 */
  async remove(id: string, purge?: () => Promise<void>) {
    const { store, blobs } = this.env;
    const token = await captureStudioGeneration(store, id);
    const { project, files } = await studioControl.run(store, id, async () => {
      const project = await loadProject(store, id);
      if (!project && !purge) return { project, files: [] };
      await this.pauseLocked(id, token);
      const files = await removeStudioData(store, blobs, id, token, purge);
      await this.settled(id);
      return { project, files };
    });
    for (const key of files) await blobs.delete(key);
    return project;
  }

  async resumeAll(): Promise<string[]> {
    const { store } = this.env;
    const resumed: string[] = [];
    for (const key of await store.list("studio-job:")) {
      const id = key.slice("studio-job:".length);
      try {
        await studioControl.run(store, id, async () => {
          const token = await captureStudioGeneration(store, id);
          await withStudioGeneration(store, token, async () => {
            if (this.runs.has(id)) return;
            const job = await loadJob(store, id);
            if (job?.state !== "running") return;
            if (job.pauseRequested) {
              await saveJob(store, id, { ...job, state: "paused" });
              return;
            }
            job.runId = crypto.randomUUID();
            await saveJob(store, id, job);
            this.launch(id, token, job);
            resumed.push(id);
          });
        });
      } catch (error) {
        if (!(error instanceof ScriptUnavailableError)) console.warn("[studio] 任务恢复失败", id, error);
      }
    }
    return resumed;
  }

  private launch(id: string, token: StudioGeneration, job: StudioJob): void {
    const run: Run = { token, job, pause: false, inflight: new Set(), controller: new AbortController() };
    this.runs.set(id, run);
    const done = this.loop(id, run).catch(async error => {
      if (error instanceof ScriptUnavailableError) return;
      job.state = "failed";
      job.lastError = failureText(error);
      await this.progress(id, run).catch(err => console.warn("[studio] 任务失败状态写入失败", id, err));
    }).finally(() => {
      if (this.runs.get(id) === run) this.runs.delete(id);
      if (this.finished.get(id) === done) this.finished.delete(id);
    });
    this.finished.set(id, done);
  }

  private progress(id: string, run: Run) {
    const { store } = this.env;
    return withStudioGeneration(store, run.token, async () => {
      const current = await loadJob(store, id);
      if (this.runs.get(id) !== run || current?.runId !== run.job.runId) throw new ScriptUnavailableError();
      if (current?.pauseRequested || run.pause) {
        run.pause = true;
        run.job.pauseRequested = true;
      }
      await saveJob(store, id, run.job);
    });
  }

  private async loop(id: string, run: Run): Promise<void> {
    const { store } = this.env;
    const { job, token } = run;
    const saved = await loadJob(store, id);
    if (!saved || saved.runId !== job.runId) return;
    const doc = await loadScript(store, id);
    const project = await loadProject(store, id);
    if (!doc || !project) throw new Error(doc ? "工程不在了" : "剧本不在了");
    const ctx = await loadStudioContext(this.env, doc, project, token);
    if (!ttsEnabled(ctx.ttsConfig)) throw new Error("示范朗读未开启(没有 Breeze 密钥或声音)");
    const wanted = job.pids?.length ? new Set(job.pids) : null;
    const targets = ctx.lines.filter(sl => !wanted || wanted.has(sl.pid));
    Object.assign(job, { total: targets.length, done: 0, reused: 0, synthesized: 0, failed: 0 });
    delete job.lastError;
    await this.progress(id, run);
    const workers = run.pause ? 0 : Math.max(1, (await ttsConcurrency(ctx.ttsConfig, this.env.ttsFetch)) - 1);
    let next = 0;
    let consecutive = 0;
    let stopped = false;
    const worker = async () => {
      while (!stopped && !run.pause && next < targets.length) {
        const sl = targets[next++]!;
        run.inflight.add(sl.pid);
        try {
          const outcome = await fillLine(this.env, ctx, sl, token, run.controller.signal);
          if (outcome === "reused") job.reused++;
          if (outcome === "synthesized") job.synthesized++;
          if (outcome === "invalid") job.failed++;
          consecutive = 0;
        } catch (error) {
          if (error instanceof ScriptUnavailableError || run.pause) return;
          job.failed++;
          job.lastError = failureText(error);
          if (++consecutive >= STUDIO_MAX_CONSECUTIVE_FAILURES) stopped = true;
        } finally {
          run.inflight.delete(sl.pid);
        }
        job.done++;
        try { await this.progress(id, run); }
        catch (error) { stopped = true; throw error; }
      }
    };
    const results = await Promise.allSettled(Array.from({ length: Math.min(workers, targets.length) }, worker));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
    job.state = stopped ? "failed" : run.pause && job.done < job.total ? "paused" : "done";
    await this.progress(id, run);
  }
}
