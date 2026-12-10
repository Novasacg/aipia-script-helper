import { getJson, putJson } from "../storage/types.ts";
import { concatMp3, framesToSeconds, gainSteps, msToFrames, parseMp3, type Mp3Info, type Mp3Part } from "./mp3-frames.ts";
import { withCurrentScriptGeneration, type ScriptGenerationToken } from "./script-lifecycle.ts";
import {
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

/**
 * 拼整本:每句「句前静音 + 选中版本的帧(调过音量)」,时间轴按帧数算。
 * 没有选中版本、音频文件丢了或格式对不上的句子跳过,记进 missing。
 */
export async function renderStudioAudio(
  env: Pick<StudioEnv, "blobs">,
  scriptId: string,
  resolved: ResolvedLine[],
): Promise<{ bytes: Uint8Array<ArrayBuffer>; duration: number; timeline: TimelineEntry[]; missing: string[]; stale: string[] }> {
  const parts: Mp3Part[] = [];
  const timeline: TimelineEntry[] = [];
  const missing: string[] = [];
  const stale: string[] = [];
  let info: Mp3Info | null = null;
  let frames = 0;
  for (const r of resolved) {
    const take = r.line?.takes.find((t) => t.id === r.line?.selected) ?? null;
    const blob = take ? await env.blobs.get(takeBlobKey(scriptId, take.id)) : null;
    const parsed = blob ? parseMp3(blob.bytes) : null;
    if (!take || !blob || !parsed || (info && (parsed.info.sampleRate !== info.sampleRate || parsed.info.channels !== info.channels || parsed.info.version !== info.version))) {
      missing.push(r.sl.pid);
      continue;
    }
    info ??= parsed.info;
    if (r.status === "stale") stale.push(r.sl.pid);
    const silence = msToFrames(info, r.pauseMs);
    parts.push({ kind: "silence", frames: silence });
    frames += silence;
    const start = framesToSeconds(info, frames);
    const volumeDb = isProblem(r.eff) ? (r.line?.overrides.volumeDb ?? 0) : r.eff.volumeDb;
    parts.push({ kind: "audio", bytes: blob.bytes, parsed, gainSteps: gainSteps(volumeDb) });
    frames += parsed.frames.length;
    timeline.push({
      pid: r.sl.pid,
      index: r.sl.index,
      role: r.sl.role,
      text: subtitleText(r.line?.overrides.text ?? r.sl.text),
      start: seconds(start),
      end: seconds(framesToSeconds(info, frames)),
    });
  }
  if (info) parts.push({ kind: "silence", frames: msToFrames(info, TAIL_MS) });
  const out = concatMp3(parts);
  return {
    bytes: out.bytes,
    duration: info ? seconds(framesToSeconds(info, out.frames)) : 0,
    timeline,
    missing,
    stale,
  };
}

/** 导出并存档(音频文件 + 导出记录),只留最近几份 */
export async function exportStudio(
  env: Pick<StudioEnv, "store" | "blobs">,
  scriptId: string,
  resolved: ResolvedLine[],
  by: string,
  generation: ScriptGenerationToken,
): Promise<StudioExport> {
  const rendered = await renderStudioAudio(env, scriptId, resolved);
  if (!rendered.timeline.length) throw new Error("还没有可导出的句子:先合成");
  const now = new Date();
  const record: StudioExport = {
    id: exportId(now),
    createdAt: now.toISOString(),
    createdBy: by,
    confirm: { breezeCommercial: true, authorGranted: true, by, at: now.toISOString() },
    duration: rendered.duration,
    bytes: rendered.bytes.length,
    lines: rendered.timeline.length,
    missing: rendered.missing,
    stale: rendered.stale,
    timeline: rendered.timeline,
  };
  await env.blobs.put(exportBlobKey(scriptId, record.id), rendered.bytes, "audio/mpeg");
  await withCurrentScriptGeneration(env.store, generation, () => putJson(env.store, exportKey(scriptId, record.id), record));
  const keys = await env.store.list(exportPrefix(scriptId));
  for (const key of keys.slice(0, Math.max(0, keys.length - STUDIO_KEEP_EXPORTS))) {
    await env.store.delete(key);
    await env.blobs.delete(exportBlobKey(scriptId, key.slice(exportPrefix(scriptId).length))).catch(() => {});
  }
  return record;
}

export async function listExports(env: Pick<StudioEnv, "store">, scriptId: string): Promise<StudioExport[]> {
  const out: StudioExport[] = [];
  for (const key of (await env.store.list(exportPrefix(scriptId))).reverse()) {
    const record = await getJson<StudioExport>(env.store, key);
    if (record?.id) out.push(record);
  }
  return out;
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
