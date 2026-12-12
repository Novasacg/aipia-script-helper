import { getJson, putJson } from "../storage/types.ts";
import { mp3Chunks, framesToSeconds, gainSteps, msToFrames, parseMp3Strict, silentFrame, type Mp3Info } from "./mp3-frames.ts";
import { ScopedSerialLock } from "./serial-lock.ts";
import type { KVStore } from "../storage/types.ts";
import { type ScriptGenerationToken, ScriptUnavailableError } from "./script-lifecycle.ts";
import {
  assertStudioCurrent,
  studioProjectEpoch,
  withStudioGeneration,
  type StudioGeneration,
  exportBlobKey,
  exportKey,
  exportPrefix,
  FIRST_LINE_MS,
  isProblem,
  randomId,
  takeBlobKey,
  type ResolvedLine,
  type StudioEnv,
} from "./studio.ts";
import { splitStageCues } from "./tts.ts";

/**
 * 导出 = 把画布渲染成一条时间轴:按剧本顺序走句子,套上风格节点和逐句给的音量、句前停顿,
 * 在 MP3 帧上直接拼成整本(见 mp3-frames.ts)。以后 BGM / 音效节点按连线锚点落到这条时间轴上,再交给混音。
 */

export interface TimelineEntry {
  pid: string;
  index: number;
  role: string;
  text: string;
  /** 秒 */
  start: number;
  end: number;
}

export interface StudioExport {
  id: string;
  createdAt: string;
  createdBy: string;
  /** 商用确认:两项都勾了才导出,连同确认人和时间存档 */
  confirm: { breezeCommercial: true; authorGranted: true; by: string; at: string };
  duration: number;
  bytes: number;
  lines: number;
  /** 没有可用版本、跳过了的句子 */
  missing: string[];
  /** 选中版本是按旧设置合成的(照样导出了) */
  stale: string[];
  timeline: TimelineEntry[];
}

/** 只留最近几份导出 */
export const STUDIO_KEEP_EXPORTS = 3;
/** 整本最后留一点空白,播放器不会把最后一个字吞掉 */
const TAIL_MS = FIRST_LINE_MS;

const seconds = (value: number) => Math.round(value * 1000) / 1000;

const CJK = "\\p{Script=Han}\\u3000-\\u303f\\uff00-\\uffef…—“”‘’";
const CJK_GAP_RE = new RegExp(`(?<=[${CJK}])\\s+(?=[${CJK}])`, "gu");

/** 字幕文字:提示和注音摘掉后,两个汉字(或中文标点)之间留下的空格也去掉——「首重(四声)藏(二声)势」不该显示成「首重 藏 势」 */
export function subtitleText(text: string): string {
  return splitStageCues(text).spoken.replace(CJK_GAP_RE, "");
}

export function exportId(now = new Date()): string {
  return `${now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}-${randomId(3)}`;
}

type Render = Pick<StudioExport, "bytes" | "duration" | "timeline" | "missing" | "stale">;
const emptyRender = (): Render => ({ bytes: 0, duration: 0, timeline: [], missing: [], stale: [] });

function* silenceChunks(frame: Uint8Array, count: number) {
  while (count > 0) {
    const n = Math.min(count, Math.floor(65536 / frame.length));
    const chunk = new Uint8Array(n * frame.length);
    for (let i = 0; i < n; i++) chunk.set(frame, i * frame.length);
    yield chunk;
    count -= n;
  }
}

async function* renderChunks(
  env: Pick<StudioEnv, "blobs">, scriptId: string, resolved: ResolvedLine[], out: Render, check?: () => void,
): AsyncGenerator<Uint8Array> {
  let info: Mp3Info | null = null;
  let quiet: Uint8Array | undefined;
  let frames = 0;
  for (const r of resolved) {
    check?.();
    const take = r.line?.takes.find(t => t.id === r.line?.selected);
    const blob = take ? await env.blobs.get(takeBlobKey(scriptId, take.id)) : null;
    const parsed = blob && take ? parseMp3Strict(blob.bytes, take) : null;
    if (!take || !blob || !parsed || (info && (parsed.info.sampleRate !== info.sampleRate || parsed.info.channels !== info.channels || parsed.info.version !== info.version))) {
      out.missing.push(r.sl.pid);
      continue;
    }
    info ??= parsed.info;
    quiet ??= silentFrame(blob.bytes, parsed.frames[0]!);
    const stale = isProblem(r.eff) || take.key !== r.eff.key;
    if (stale) out.stale.push(r.sl.pid);
    const silence = msToFrames(info, r.pauseMs);
    yield* silenceChunks(quiet, silence);
    out.bytes += silence * quiet.length;
    frames += silence;
    const start = framesToSeconds(info, frames);
    const volumeDb = isProblem(r.eff) ? (r.line?.overrides.volumeDb ?? 0) : r.eff.volumeDb;
    for (const chunk of mp3Chunks(blob.bytes, parsed, gainSteps(volumeDb))) {
      out.bytes += chunk.length;
      yield chunk;
    }
    frames += parsed.frames.length;
    const text = take.subtitleText ?? (stale ? take.text : r.line?.overrides.text ?? r.sl.text);
    out.timeline.push({
      pid: r.sl.pid, index: r.sl.index, role: r.sl.role, text: subtitleText(text),
      start: seconds(start), end: seconds(framesToSeconds(info, frames)),
    });
  }
  if (info && quiet) {
    const tail = msToFrames(info, TAIL_MS);
    yield* silenceChunks(quiet, tail);
    out.bytes += quiet.length * tail;
    out.duration = seconds(framesToSeconds(info, frames + tail));
  }
}

async function collect(chunks: AsyncIterable<Uint8Array>) {
  const all: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) { all.push(chunk); size += chunk.length; }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of all) { bytes.set(chunk, at); at += chunk.length; }
  return bytes;
}

/** 兼容显式请求整段字节的调用者。文件导出走下面的流式路径。 */
export async function renderStudioAudio(env: Pick<StudioEnv, "blobs">, scriptId: string, resolved: ResolvedLine[]) {
  const out = emptyRender();
  const bytes = await collect(renderChunks(env, scriptId, resolved, out));
  return { ...out, bytes };
}

const exportLocks = new ScopedSerialLock<KVStore, string>();

export async function exportStudio(
  env: Pick<StudioEnv, "store" | "blobs">,
  scriptId: string,
  resolved: ResolvedLine[],
  by: string,
  generation: ScriptGenerationToken | StudioGeneration,
): Promise<StudioExport> {
  const { store, blobs } = env;
  if (scriptId !== generation.id) throw new ScriptUnavailableError();
  const token = "projectEpoch" in generation ? generation : { ...generation, projectEpoch: studioProjectEpoch(store, scriptId) };
  return exportLocks.run(store, scriptId, async () => {
    const check = () => assertStudioCurrent(store, token);
    check();
    const out = emptyRender();
    const chunks = renderChunks(env, scriptId, resolved, out, check);
    const id = exportId();
    const file = exportBlobKey(scriptId, id);
    let record: StudioExport;
    try {
      if (blobs.putStream) await blobs.putStream(file, chunks, "audio/mpeg");
      else {
        const bytes = await collect(chunks);
        if (bytes.length) await blobs.put(file, bytes, "audio/mpeg");
      }
      if (!out.timeline.length) throw new Error("还没有可导出的句子:先合成");
      const createdAt = new Date().toISOString();
      record = { ...out, id, createdAt, createdBy: by, lines: out.timeline.length,
        confirm: { breezeCommercial: true, authorGranted: true, by, at: createdAt } };
      await withStudioGeneration(store, token, () => putJson(store, exportKey(scriptId, id), record));
    } catch (error) {
      await blobs.delete(file).catch(() => {});
      throw error;
    }
    // 清理失败不能回滚已经提交的成品。时间相同时显式保护这次的新 ID。
    const obsolete = await withStudioGeneration(store, token, async () => {
      const others = (await listExports(env, scriptId)).filter(item => item.id !== id);
      const expired = others.slice(STUDIO_KEEP_EXPORTS - 1);
      for (const item of expired) await store.delete(exportKey(scriptId, item.id));
      return expired;
    });
    for (const item of obsolete) await blobs.delete(exportBlobKey(scriptId, item.id)).catch(() => {});
    return record;
  });
}

export async function listExports(env: Pick<StudioEnv, "store">, scriptId: string): Promise<StudioExport[]> {
  const out: StudioExport[] = [];
  for (const key of (await env.store.list(exportPrefix(scriptId))).reverse()) {
    const record = await getJson<StudioExport>(env.store, key);
    if (record?.id) out.push(record);
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function srtTime(value: number): string {
  const ms = Math.round(value * 1000);
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

/** SRT 字幕:「角色:台词」 */
export function timelineToSrt(timeline: TimelineEntry[]): string {
  return timeline.map((entry, i) => `${i + 1}\n${srtTime(entry.start)} --> ${srtTime(entry.end)}\n${entry.role}:${entry.text}\n`).join("\n");
}
