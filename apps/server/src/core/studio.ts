import type { AppConfig } from "../config.ts";
import { getJson, putJson, type BlobStore, type KVStore } from "../storage/types.ts";
import type { AnnotationItem, ScriptDoc } from "../types.ts";
import { annotationCacheIdentity, loadAnnotationCache } from "./annotation-cache.ts";
import type { AnnotationJobRegistry } from "./annotation-jobs.ts";
import { parseMp3Strict } from "./mp3-frames.ts";
import {
  captureScriptGeneration, isCurrentScriptGeneration, requireCurrentScript, scriptSnapshotEpoch,
  ScriptUnavailableError, withCurrentScriptGeneration, type ScriptGenerationToken,
} from "./script-lifecycle.ts";
import { ScopedSerialLock } from "./serial-lock.ts";
import { getSettings, resolveTaskConfig, resolveTtsConfig } from "./settings.ts";
import {
  buildTtsRequest,
  lineSpeed,
  splitStageCues,
  TTS_MAX_INSTRUCTION_CHARS,
  TTS_MAX_TEXT_CHARS,
  TTS_SPEEDS,
  ttsCacheKey,
  type TtsRequest,
} from "./tts.ts";
import { exchangeAt, openingEntry, performanceText } from "./tts-performance.ts";
import type { TtsGate } from "./tts-gate.ts";
import { speechRate, type SpeechFeatures } from "./tts-select.ts";
import { resolveLineVoice, VOICE_ID_RE } from "./voice-library.ts";
import {
  breakAtTurns,
  CRY_SPEED,
  directedTtsRequest,
  directorIndex,
  ENERGY,
  SHOUT_DB,
  type Energy,
  type Entry,
  type LineDirection,
  type VoiceDirector,
} from "./voice-director.ts";

/**
 * 有声剧制作台:一本剧本一个工程(管理员共用),画布 = 节点 + 连线。
 * 句子、场次从剧本里自动长出来,不存;画布只存它们的摆放位置,和用户加的节点(风格、成品……)与连线。
 * 认不出的节点类型原样保留、不参与计算,以后加节点类型不用迁移旧工程。
 * 逐句的覆盖项、版本、选中、锁定各存一份(`studio-line:`),全本合成每完成一句只写这一句。
 */

export type StudioSource = "director" | "annotation";

export interface StudioRole {
  voiceId?: string;
  speed?: number;
}

export interface StyleParams {
  energy?: Energy;
  speed?: number;
  voiceId?: string;
  volumeDb?: number;
  pauseScale?: number;
}

export interface StyleNode {
  id: string;
  type: "style";
  x: number;
  y: number;
  name: string;
  params: StyleParams;
}

export interface OutputNode {
  id: string;
  type: "output";
  x: number;
  y: number;
}

/** 这版代码认不出的节点(新版本加的类型):原样存着 */
export interface OpaqueNode {
  id: string;
  type: string;
  x: number;
  y: number;
  [field: string]: unknown;
}

export type StudioNode = StyleNode | OutputNode | OpaqueNode;

export type EdgeTarget = { kind: "line"; pid: string } | { kind: "scene"; id: string } | { kind: "node"; id: string };

export interface StudioEdge {
  id: string;
  from: string;
  to: EdgeTarget;
  anchor?: { at: "start" | "end"; offsetMs: number };
}

export interface StudioCanvas {
  viewport: { x: number; y: number; zoom: number };
  scenes: Record<string, { x: number; y: number; collapsed?: boolean }>;
  nodes: StudioNode[];
  edges: StudioEdge[];
}

export interface StudioProject {
  v: 1;
  canvasRev?: number;
  rolesRev?: number;
  scriptId: string;
  title: string;
  contentHash: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  source: StudioSource;
  roles: Record<string, StudioRole>;
  stats: { takes: number; units: number };
  canvas: StudioCanvas;
}

export interface LineOverrides {
  text?: string;
  voice?: string;
  phrasing?: string;
  voiceId?: string;
  speed?: number;
  energy?: Energy;
  volumeDb?: number;
  pauseMs?: number;
}

export interface Take {
  id: string;
  key: string;
  subtitleText?: string;
  origin: "synth" | "cache";
  createdAt: string;
  voiceId: string;
  speed: number;
  text: string;
  instructions: string;
  levelDb: number;
  crying: boolean;
  bytes: number;
  frames: number;
  features?: { rate: number | null; pitch: number | null; effort: number | null };
}

export interface StudioLine {
  pid: string;
  overrides: LineOverrides;
  takes: Take[];
  selected: string | null;
  locked: boolean;
  error?: string;
  errorKey?: string;
  revision?: number;
  updatedAt: string;
}

/** 制作台用到的运行依赖:createApp 里建一份,路由和全本合成任务共用 */
export interface StudioEnv {
  store: KVStore;
  blobs: BlobStore;
  config: AppConfig;
  gate: TtsGate;
  director: VoiceDirector;
  annotationJobs?: AnnotationJobRegistry;
  ttsFetch?: typeof fetch;
}

// —— 档位和上限 ——

/** 制作台能选的语速:0.7–1.3,步长 0.05(比阅读器细,工程里每档都可能用到) */
export const STUDIO_SPEEDS: readonly number[] = Array.from({ length: 13 }, (_, i) => Math.round((0.7 + i * 0.05) * 100) / 100);
/** 音量 −9 ~ +4.5 dB,步长 1.5(= MP3 global_gain 一档);上限只给 +4.5,拉平后再往上容易削顶 */
export const STUDIO_VOLUMES: readonly number[] = Array.from({ length: 10 }, (_, i) => -9 + i * 1.5);
export const STUDIO_MAX_PAUSE_MS = 5000;
export const STUDIO_MAX_PHRASING_CHARS = 600;
/** 每句最多留几个版本,超了删最早的未选中版本 */
export const STUDIO_MAX_TAKES = 12;
/** 合成语速的上下限:阅读器最快只到 1.2,工程里手动调了语速才放到 1.5 */
const SPEED_MIN = 0.6;
const SPEED_MAX_DEFAULT = Math.max(...TTS_SPEEDS);
const SPEED_MAX_EXPLICIT = 1.5;
const PAUSE_SCALE_MIN = 0.25;
const PAUSE_SCALE_MAX = 3;
const ENERGIES: readonly Energy[] = ["low", "mid", "high"];
export const MAX_NODES = 500;
export const MAX_EDGES = 3000;
export const MAX_SCENE_POSITIONS = 2000;
const MAX_OPAQUE_NODE_CHARS = 4000;
const MAX_NAME_CHARS = 40;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

// —— 键 ——

export const projectKey = (id: string) => `studio:${id}`;
export const lineKey = (id: string, pid: string) => `studio-line:${id}:${pid}`;
export const linePrefix = (id: string) => `studio-line:${id}:`;
export const jobKey = (id: string) => `studio-job:${id}`;
export const exportKey = (id: string, exportId: string) => `studio-export:${id}:${exportId}`;
export const exportPrefix = (id: string) => `studio-export:${id}:`;
export const takeBlobKey = (id: string, takeId: string) => `studio/${id}/takes/${takeId}.mp3`;
export const exportBlobKey = (id: string, exportId: string) => `studio/${id}/exports/${exportId}.mp3`;
export const projectBlobPrefix = (id: string) => `studio/${id}/`;

export function randomId(bytes = 8): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// —— 剧本里长出来的句子和场次 ——

/** 换场(换 BGM、报幕、分幕、唱段),和朗读导演按场排的规则一致 */
const SCENE_BREAK = new Set(["bgm", "announce", "prelude", "heading", "lyrics"]);
const SCENE_TITLE_CHARS = 24;

export interface StudioScene {
  /** 场次号 = 这场第一段的 pid */
  id: string;
  title: string;
  /** 这场要念的句子,按剧本顺序 */
  lines: string[];
}

export interface SpeakableLine {
  pid: string;
  index: number;
  role: string;
  text: string;
  sceneId: string;
  /** 和上一句之间隔着不念的段落(旁白、音效、干音) */
  beat: boolean;
  /** 这场的第一句,且不是全本第一场 */
  sceneStart: boolean;
}

/** 要念的句子(和阅读器连读一样:有角色的对白、不是干音、去掉括号提示后还有字)和它们所在的场次 */
export function studioStructure(doc: ScriptDoc): { scenes: StudioScene[]; lines: SpeakableLine[] } {
  const scenes: StudioScene[] = [];
  const lines: SpeakableLine[] = [];
  let scene: StudioScene | null = null;
  let breakTitle = "";
  let between = false;
  let pendingStart = false;
  for (const p of doc.paragraphs) {
    if (SCENE_BREAK.has(p.type)) {
      scene = null;
      if ((p.type === "heading" || p.type === "announce") && p.text.trim()) breakTitle = p.text.trim().slice(0, SCENE_TITLE_CHARS);
      between = true;
      pendingStart = true;
      continue;
    }
    if (!scene) {
      scene = { id: p.id, title: breakTitle, lines: [] };
      breakTitle = "";
    }
    const speakable = p.type === "dialogue" && !p.voiceEffect && Boolean(p.role) && Boolean(splitStageCues(performanceText(p)).spoken);
    if (!speakable) {
      if (p.type !== "cast") between = true;
      continue;
    }
    if (!scene.lines.length) scenes.push(scene);
    scene.lines.push(p.id);
    lines.push({
      pid: p.id,
      index: p.index,
      role: p.role!,
      text: p.text,
      sceneId: scene.id,
      beat: between && lines.length > 0,
      sceneStart: pendingStart && lines.length > 0 && scene.lines.length === 1,
    });
    between = false;
    pendingStart = false;
  }
  scenes.forEach((s, i) => {
    if (!s.title) s.title = `第 ${i + 1} 场`;
  });
  return { scenes, lines };
}

// —— 校验 ——

export class StudioInputError extends Error {}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const roundTo = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;

export function isStudioSpeed(value: unknown): value is number {
  return finite(value) && STUDIO_SPEEDS.includes(roundTo(value, 2)) && Math.abs(value - roundTo(value, 2)) < 1e-9;
}

export function isStudioVolume(value: unknown): value is number {
  return finite(value) && STUDIO_VOLUMES.includes(value);
}

function cleanVoiceId(value: unknown): string | undefined {
  return typeof value === "string" && VOICE_ID_RE.test(value.trim()) ? value.trim() : undefined;
}

function cleanStyleParams(raw: unknown): StyleParams {
  const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const params: StyleParams = {};
  if (ENERGIES.includes(r.energy as Energy)) params.energy = r.energy as Energy;
  if (isStudioSpeed(r.speed)) params.speed = roundTo(r.speed, 2);
  const voiceId = cleanVoiceId(r.voiceId);
  if (voiceId) params.voiceId = voiceId;
  if (isStudioVolume(r.volumeDb)) params.volumeDb = r.volumeDb;
  if (finite(r.pauseScale)) params.pauseScale = roundTo(Math.min(PAUSE_SCALE_MAX, Math.max(PAUSE_SCALE_MIN, r.pauseScale)), 2);
  return params;
}

function cleanTarget(raw: unknown): EdgeTarget | null {
  const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  if (r.kind === "line" && typeof r.pid === "string" && r.pid.length <= 64) return { kind: "line", pid: r.pid };
  if ((r.kind === "scene" || r.kind === "node") && typeof r.id === "string" && r.id.length <= 64) return { kind: r.kind, id: r.id };
  return null;
}

/**
 * 画布校验:坐标、视口夹在合理范围;风格节点的参数只收档位里的值;
 * 认不出的节点类型原样留着(限大小);起点不存在的连线丢掉。
 */
export function cleanCanvas(raw: unknown): StudioCanvas {
  const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const vp = r.viewport && typeof r.viewport === "object" ? r.viewport as Record<string, unknown> : {};
  const viewport = {
    x: finite(vp.x) ? vp.x : 0,
    y: finite(vp.y) ? vp.y : 0,
    zoom: finite(vp.zoom) ? Math.min(4, Math.max(0.1, vp.zoom)) : 1,
  };
  const scenes: StudioCanvas["scenes"] = Object.create(null);
  if (r.scenes && typeof r.scenes === "object") {
    for (const [id, pos] of Object.entries(r.scenes as Record<string, unknown>).slice(0, MAX_SCENE_POSITIONS)) {
      const p = pos && typeof pos === "object" ? pos as Record<string, unknown> : {};
      if (id.length > 64 || !finite(p.x) || !finite(p.y)) continue;
      scenes[id] = { x: p.x, y: p.y, ...(p.collapsed === true ? { collapsed: true } : {}) };
    }
  }
  const nodes: StudioNode[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(r.nodes) ? r.nodes.slice(0, MAX_NODES) : []) {
    const n = item && typeof item === "object" ? item as Record<string, unknown> : {};
    if (typeof n.id !== "string" || !ID_RE.test(n.id) || seen.has(n.id)) continue;
    if (typeof n.type !== "string" || !/^[a-z][a-z0-9-]{0,19}$/.test(n.type) || !finite(n.x) || !finite(n.y)) continue;
    seen.add(n.id);
    if (n.type === "style") {
      const name = typeof n.name === "string" && n.name.trim() ? n.name.trim().slice(0, MAX_NAME_CHARS) : "风格";
      nodes.push({ id: n.id, type: "style", x: n.x, y: n.y, name, params: cleanStyleParams(n.params) });
    } else if (n.type === "output") {
      nodes.push({ id: n.id, type: "output", x: n.x, y: n.y });
    } else if (JSON.stringify(n).length <= MAX_OPAQUE_NODE_CHARS) {
      nodes.push(n as OpaqueNode);
    }
  }
  const edges: StudioEdge[] = [];
  const edgeIds = new Set<string>();
  for (const item of Array.isArray(r.edges) ? r.edges.slice(0, MAX_EDGES) : []) {
    const e = item && typeof item === "object" ? item as Record<string, unknown> : {};
    if (typeof e.id !== "string" || !ID_RE.test(e.id) || edgeIds.has(e.id)) continue;
    if (typeof e.from !== "string" || !seen.has(e.from)) continue;
    const to = cleanTarget(e.to);
    if (!to || (to.kind === "node" && !seen.has(to.id))) continue;
    edgeIds.add(e.id);
    const edge: StudioEdge = { id: e.id, from: e.from, to };
    const a = e.anchor && typeof e.anchor === "object" ? e.anchor as Record<string, unknown> : null;
    if (a && (a.at === "start" || a.at === "end") && finite(a.offsetMs)) {
      edge.anchor = { at: a.at, offsetMs: Math.round(Math.min(60_000, Math.max(-60_000, a.offsetMs))) };
    }
    edges.push(edge);
  }
  return { viewport, scenes, nodes, edges };
}

export function cleanRoles(raw: unknown, roleNames: readonly string[]): Record<string, StudioRole> {
  const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const roles: Record<string, StudioRole> = Object.create(null);
  for (const name of roleNames) {
    const v = Object.hasOwn(r, name) && r[name] && typeof r[name] === "object" ? r[name] as Record<string, unknown> : null;
    if (!v) continue;
    const role: StudioRole = {};
    const voiceId = cleanVoiceId(v.voiceId);
    if (voiceId) role.voiceId = voiceId;
    if (isStudioSpeed(v.speed)) role.speed = roundTo(v.speed, 2);
    if (Object.keys(role).length) roles[name] = role;
  }
  return roles;
}

/**
 * 逐句覆盖项的增量修改:字段给 null 或空串 = 去掉这项,给值 = 设上,不给 = 不动。
 * 不合法的值整批拒绝(StudioInputError),不悄悄丢掉。
 */
export function applyOverridePatch(current: LineOverrides, patch: unknown): LineOverrides {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new StudioInputError("覆盖项格式不对");
  const p = patch as Record<string, unknown>;
  const next: LineOverrides = { ...current };
  const unset = (value: unknown) => value === null || value === "";
  const text = (field: "text" | "voice" | "phrasing", max: number, label: string) => {
    if (!(field in p)) return;
    const value = p[field];
    if (unset(value)) delete next[field];
    else if (typeof value === "string" && Array.from(value).length <= max) next[field] = value;
    else throw new StudioInputError(`${label}最多 ${max} 字`);
  };
  text("text", TTS_MAX_TEXT_CHARS, "台词");
  text("voice", TTS_MAX_INSTRUCTION_CHARS, "说戏");
  text("phrasing", STUDIO_MAX_PHRASING_CHARS, "停连");
  if ("voiceId" in p) {
    if (unset(p.voiceId)) delete next.voiceId;
    else {
      const voiceId = cleanVoiceId(p.voiceId);
      if (!voiceId) throw new StudioInputError("声音不对");
      next.voiceId = voiceId;
    }
  }
  if ("speed" in p) {
    if (unset(p.speed)) delete next.speed;
    else if (isStudioSpeed(p.speed)) next.speed = roundTo(p.speed, 2);
    else throw new StudioInputError("语速只能在 0.7–1.3 之间、按 0.05 一档");
  }
  if ("energy" in p) {
    if (unset(p.energy)) delete next.energy;
    else if (ENERGIES.includes(p.energy as Energy)) next.energy = p.energy as Energy;
    else throw new StudioInputError("强度只能是 low / mid / high");
  }
  if ("volumeDb" in p) {
    if (unset(p.volumeDb)) delete next.volumeDb;
    else if (isStudioVolume(p.volumeDb)) next.volumeDb = p.volumeDb;
    else throw new StudioInputError("音量只能在 −9 ~ +4.5 dB 之间、按 1.5 dB 一档");
  }
  if ("pauseMs" in p) {
    if (unset(p.pauseMs)) delete next.pauseMs;
    else if (finite(p.pauseMs) && p.pauseMs >= 0 && p.pauseMs <= STUDIO_MAX_PAUSE_MS) next.pauseMs = Math.round(p.pauseMs);
    else throw new StudioInputError(`句前停顿只能在 0–${STUDIO_MAX_PAUSE_MS} 毫秒之间`);
  }
  return next;
}

// —— 存取 ——

const studioLocks = new ScopedSerialLock<KVStore, string>();

/** 控制锁只串行调度/删除。进度、行和工程提交统一按剧本生命周期 → 存储键加锁。 */
export const studioControl = new ScopedSerialLock<KVStore, string>();
export interface StudioGeneration extends ScriptGenerationToken {
  readonly projectEpoch: number;
}

interface ProjectState {
  epoch: number;
  deleting: boolean;
  canvasWriteSeqs: Map<string, number>;
  seq: number;
  changes: string[];
}
const projectStates = new WeakMap<KVStore, Map<string, ProjectState>>();
const projectSnapshots = new WeakMap<StudioProject, number>();

function stateFor(store: KVStore, id: string): ProjectState {
  let states = projectStates.get(store);
  if (!states) projectStates.set(store, states = new Map());
  let state = states.get(id);
  if (!state) states.set(id, state = { epoch: 0, deleting: false, canvasWriteSeqs: new Map(), seq: 0, changes: [] });
  return state;
}

export const studioProjectEpoch = (store: KVStore, id: string) => projectStates.get(store)?.get(id)?.epoch ?? 0;
export const canvasSequences = (store: KVStore, id: string) => stateFor(store, id).canvasWriteSeqs;

export function studioChanges(store: KVStore, id: string, since = 0) {
  const state = projectStates.get(store)?.get(id);
  const changeSeq = state?.seq ?? 0;
  const recent = state?.changes ?? [];
  const count = changeSeq - since;
  const reset = !Number.isSafeInteger(count) || count < 0 || count > recent.length;
  return { changeSeq, changedPids: [...new Set(reset ? recent : recent.slice(recent.length - count))], reset };
}

export function assertStudioCurrent(store: KVStore, token: StudioGeneration): void {
  const state = projectStates.get(store)?.get(token.id);
  if (!isCurrentScriptGeneration(store, token) || state?.deleting || token.projectEpoch !== (state?.epoch ?? 0)) {
    throw new ScriptUnavailableError();
  }
}

export async function captureStudioGeneration(store: KVStore, id: string): Promise<StudioGeneration> {
  const projectEpoch = studioProjectEpoch(store, id);
  const token = { ...await captureScriptGeneration(store, id), projectEpoch };
  assertStudioCurrent(store, token);
  return token;
}

export function withStudioGeneration<T>(store: KVStore, token: StudioGeneration, fn: () => Promise<T>): Promise<T> {
  return withCurrentScriptGeneration(store, token, async () => {
    assertStudioCurrent(store, token);
    return fn();
  });
}

export async function getOrCreateProject(store: KVStore, project: StudioProject, generation?: StudioGeneration) {
  const id = project.scriptId;
  const token = generation ?? await captureStudioGeneration(store, id);
  if (token.id !== id) throw new ScriptUnavailableError();
  return withStudioGeneration(store, token, () => studioLocks.run(store, projectKey(id), async () => {
    await requireCurrentScript(store, id, project.contentHash);
    const existing = await loadProject(store, id);
    if (existing) return { project: existing, created: false };
    await putJson(store, projectKey(id), project);
    projectSnapshots.set(project, token.projectEpoch);
    return { project, created: true };
  }));
}

export function emptyCanvas(): StudioCanvas {
  return { viewport: { x: 0, y: 0, zoom: 1 }, scenes: {}, nodes: [{ id: "output", type: "output", x: 0, y: 0 }], edges: [] };
}

export async function loadProject(store: KVStore, id: string): Promise<StudioProject | null> {
  const epoch = studioProjectEpoch(store, id);
  const project = await getJson<StudioProject>(store, projectKey(id));
  if (project?.v !== 1) return null;
  projectSnapshots.set(project, epoch);
  project.canvasRev ??= 0;
  project.rolesRev ??= 0;
  return project;
}

/** 读改写工程(串行,免得同时合成的几句互相盖掉累计数);工程不在返回 null */
export async function updateProject(store: KVStore, id: string, mutate: (project: StudioProject) => boolean | void, generation?: StudioGeneration): Promise<StudioProject | null> {
  const token = generation ?? await captureStudioGeneration(store, id);
  if (id !== token.id) throw new ScriptUnavailableError();
  return withStudioGeneration(store, token, () => studioLocks.run(store, projectKey(id), async () => {
    const project = await loadProject(store, id);
    if (!project) return null;
    if (mutate(project) === false) return project;
    project.updatedAt = new Date().toISOString();
    await putJson(store, projectKey(id), project);
    return project;
  }));
}

export function emptyLine(pid: string): StudioLine {
  return { pid, overrides: {}, takes: [], selected: null, locked: false, updatedAt: new Date().toISOString() };
}

export async function loadLine(store: KVStore, id: string, pid: string): Promise<StudioLine | null> {
  const line = await getJson<StudioLine>(store, lineKey(id, pid));
  if (line) normalizeSelection(line);
  return line;
}

const STUDIO_LINE_READ_CONCURRENCY = 24;

export async function loadLines(store: KVStore, id: string): Promise<Map<string, StudioLine>> {
  const keys = await store.list(linePrefix(id));
  const lines = new Map<string, StudioLine>();
  if (!keys.length) return lines;
  let cursor = 0;
  const worker = async () => {
    while (cursor < keys.length) {
      const key = keys[cursor++]!;
      const line = await getJson<StudioLine>(store, key);
      if (line?.pid) { normalizeSelection(line); lines.set(line.pid, line); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STUDIO_LINE_READ_CONCURRENCY, keys.length) }, worker));
  return lines;
}

function normalizeSelection(line: StudioLine) {
  if (line.selected !== null && !line.takes.some(t => t.id === line.selected)) line.selected = null;
}

/** 读改写一句(串行);mutate 返回 false 表示不用存 */
export async function updateLine(
  store: KVStore,
  id: string,
  pid: string,
  mutate: (line: StudioLine) => boolean | void | Promise<boolean | void>,
  generation?: StudioGeneration,
): Promise<StudioLine> {
  const token = generation ?? await captureStudioGeneration(store, id);
  if (id !== token.id) throw new ScriptUnavailableError();
  return withStudioGeneration(store, token, () => studioLocks.run(store, lineKey(id, pid), async () => {
    const line = (await loadLine(store, id, pid)) ?? emptyLine(pid);
    if (await mutate(line) === false) return line;
    normalizeSelection(line);
    line.revision = (line.revision ?? 0) + 1;
    line.updatedAt = new Date().toISOString();
    await putJson(store, lineKey(id, pid), line);
    const state = stateFor(store, id);
    state.seq++;
    state.changes.push(pid);
    if (state.changes.length > 512) state.changes.shift();
    return line;
  }));
}

/**
 * 加版本:超过上限删最早的未选中版本,返回被删掉的版本(调用方删音频文件)。
 * select = 选中第几个新版本(-1 不改选中)。
 */
export function addTakes(line: StudioLine, takes: Take[], select: number): Take[] {
  line.takes.push(...takes);
  if (select >= 0 && takes[select]) line.selected = takes[select].id;
  const dropped: Take[] = [];
  while (line.takes.length > STUDIO_MAX_TAKES) {
    const at = line.takes.findIndex((take) => take.id !== line.selected);
    if (at < 0) break;
    dropped.push(...line.takes.splice(at, 1));
  }
  normalizeSelection(line);
  return dropped;
}

/** 先让旧操作失效，清理期间不接受新工程。调用者不在剧本锁里等待任务结束。 */
export async function removeStudioData(
  store: KVStore, blobs: BlobStore | undefined, id: string, token: StudioGeneration,
  purge?: () => Promise<void>,
): Promise<string[]> {
  const state = stateFor(store, id);
  await withStudioGeneration(store, token, async () => {
    state.deleting = true;
    state.epoch++;
    state.canvasWriteSeqs.clear();
    state.changes.length = 0;
    state.seq++;
  });
  try {
    const files = blobs ? await blobs.list(projectBlobPrefix(id)) : [];
    if (purge) await purge(); // 硬删剧本已在同一剧本锁内删完所有 Studio KV
    else await withCurrentScriptGeneration(store, token, async () => {
      for (const key of [...await store.list(linePrefix(id)), ...await store.list(exportPrefix(id))]) await store.delete(key);
      await store.delete(jobKey(id));
      await store.delete(projectKey(id));
    });
    return files;
  } finally {
    state.deleting = false;
  }
}

export async function deleteStudioProject(store: KVStore, blobs: BlobStore | undefined, id: string): Promise<void> {
  const token = await captureStudioGeneration(store, id);
  const files = await studioControl.run(store, id, () => removeStudioData(store, blobs, id, token));
  if (blobs) for (const key of files) await blobs.delete(key);
}

// —— 生效请求 ——

export interface StudioContext {
  generation?: StudioGeneration;
  indexes?: ReturnType<typeof studioIndexes>;
  doc: ScriptDoc;
  project: StudioProject;
  /** 后台设置合进 .env 之后的语音配置 */
  ttsConfig: AppConfig;
  /** 朗读导演用的模型配置 */
  directConfig: AppConfig;
  scenes: StudioScene[];
  lines: SpeakableLine[];
  annotation(pid: string): AnnotationItem | null;
  /** 这本按导演说戏:工程选了导演,且后台没关导演 */
  directed: boolean;
}

export function contextGeneration(store: KVStore, ctx: Pick<StudioContext, "doc" | "project" | "generation">): StudioGeneration {
  return ctx.generation ?? { store, id: ctx.doc.id, epoch: scriptSnapshotEpoch(ctx.doc),
    projectEpoch: projectSnapshots.get(ctx.project) ?? studioProjectEpoch(store, ctx.doc.id) };
}

export async function loadStudioContext(env: StudioEnv, doc: ScriptDoc, project: StudioProject, token?: StudioGeneration): Promise<StudioContext> {
  const generation = token ?? contextGeneration(env.store, { doc, project });
  assertStudioCurrent(env.store, generation);
  const settings = await getSettings(env.store);
  const ttsConfig = resolveTtsConfig(env.config, settings);
  const identity = await annotationCacheIdentity(doc);
  const { key: annKey, doc: ann } = await loadAnnotationCache(env.store, doc.id, identity);
  const job = env.annotationJobs?.get(annKey) ?? null;
  const { scenes, lines } = studioStructure(doc);
  assertStudioCurrent(env.store, generation);
  return {
    generation,
    indexes: studioIndexes(project, doc, lines),
    doc,
    project,
    ttsConfig,
    directConfig: resolveTaskConfig(env.config, settings, "direct"),
    scenes,
    lines,
    // 标注进行中:用任务里刚生成的条目(和阅读器一样)
    annotation: (pid) => job?.item(pid) ?? ann?.items[pid] ?? null,
    directed: project.source === "director" && ttsConfig.ttsDirector,
  };
}

function studioIndexes(project: StudioProject, doc: ScriptDoc, lines: SpeakableLine[]) {
  return { ...styleIndexes(project), lineByPid: new Map(lines.map(l => [l.pid, l])), blockByIndex: directorIndex(doc).blockByIndex };
}

export function styleIndexes(project: StudioProject) {
  const styleById = new Map<string, StyleParams>();
  const sceneStyle = new Map<string, StyleParams>();
  const lineStyle = new Map<string, StyleParams>();
  for (const node of project.canvas.nodes) if (node.type === "style") styleById.set(node.id, (node as StyleNode).params);
  for (const { from, to } of project.canvas.edges) {
    const params = styleById.get(from);
    if (!params || to.kind === "node") continue;
    const index = to.kind === "line" ? lineStyle : sceneStyle;
    const key = to.kind === "line" ? to.pid : to.id;
    index.set(key, Object.assign(index.get(key) ?? {}, params));
  }
  return { styleById, sceneStyle, lineStyle };
}

/** 同层后连的优先，逐句风格盖场次，人工覆盖项最后生效。 */
export function layeredParams(project: StudioProject, sceneId: string, pid: string, overrides: LineOverrides, indexes = styleIndexes(project)): StyleParams {
  const own: StyleParams = {};
  for (const field of ["energy", "speed", "voiceId", "volumeDb"] as const) {
    if (overrides[field] !== undefined) (own as Record<string, unknown>)[field] = overrides[field];
  }
  return {
    ...indexes.sceneStyle.get(sceneId),
    ...indexes.lineStyle.get(pid),
    ...own,
  };
}

export interface EffectiveLine {
  subtitleText?: string;
  pid: string;
  request: TtsRequest & { speed: number };
  /** 带这句声音的语音配置 */
  config: AppConfig;
  voiceId: string;
  /** 内容键,和阅读器 tts: 缓存同一个算法 */
  key: string;
  base: "director" | "annotation";
  energy: Energy | null;
  /** 和上一句怎么接(导演或标注给的);没有为 null */
  entry: Entry | null;
  /** 段落强度给的句间停顿倍数 × 风格节点的停顿倍数 */
  gap: number;
  volumeDb: number;
  /** 语速的基准:这句或风格节点设的,否则角色的,否则 1;实际语速再乘长句放慢和强度倍数 */
  baseSpeed: number;
  /** 逐句改过的句前停顿;没改为 null */
  pauseMs: number | null;
  /** 这句的说戏、停连稿(逐句改过的,或导演 / 标注给的),检查器预填用 */
  voice: string;
  phrasing: string;
}

export interface LineProblem {
  pid: string;
  problem: string;
}

const SHOUT_RE = /[！!]/u;

/**
 * 这句现在该怎么合成:先按说戏来源取底稿(导演这场排出来了用导演,否则用标注),再叠风格节点和逐句覆盖项。
 * 没改过任何东西的句子算出来的请求和阅读器一模一样,键也一样(可以直接用阅读器的 tts: 缓存)。
 */
export async function resolveLine(
  ctx: StudioContext,
  sl: SpeakableLine,
  line: StudioLine | null,
  direction: LineDirection | null,
): Promise<EffectiveLine | LineProblem> {
  try {
    return await resolveOne(ctx, sl, line, direction);
  } catch (error) {
    console.warn("[studio] 单句设置解析失败", sl.pid, error);
    return { pid: sl.pid, problem: "这句的设置或说戏数据异常" };
  }
}

async function resolveOne(ctx: StudioContext, sl: SpeakableLine, line: StudioLine | null, direction: LineDirection | null): Promise<EffectiveLine | LineProblem> {
  const o = line?.overrides ?? {};
  const params = layeredParams(ctx.project, sl.sceneId, sl.pid, o, ctx.indexes);
  const p = ctx.doc.paragraphs[sl.index];
  const text = o.text ?? (p?.id === sl.pid ? performanceText(p) : sl.text);
  let request: TtsRequest | null = null;
  let pace = 1;
  let gap = 1;
  let entry: EffectiveLine["entry"] = null;
  let energy: Energy | null = null;
  let base: EffectiveLine["base"] = "annotation";
  let voice = o.voice ?? "";
  let phrasing = o.phrasing ?? "";

  if (ctx.directed && direction) {
    base = "director";
    const beat = params.energy ? { ...direction.beat, energy: params.energy } : direction.beat;
    const directedLine = o.phrasing !== undefined ? { ...direction.line, phrasing: o.phrasing } : direction.line;
    energy = beat.energy;
    entry = directedLine.entry;
    voice = o.voice ?? direction.line.voice;
    phrasing = directedLine.phrasing;
    if (o.voice !== undefined) {
      // 整段换掉指导:要哭、留句尾气声按新指导重新判断,段落强度照旧定响度和语速
      const built = buildTtsRequest(text, { performance: "", distance: directedLine.distance, voice: o.voice, phrasing: directedLine.phrasing });
      if (built) {
        const e = ENERGY[beat.energy];
        request = {
          text: built.crying ? built.text : breakAtTurns(built.text, o.voice),
          instructions: built.instructions,
          levelDb: (built.levelDb ?? 0) + e.db + (SHOUT_RE.test(text) ? SHOUT_DB : 0),
          ...(built.crying ? { crying: true } : {}),
          ...(built.keepBreath || built.crying ? { keepBreath: true } : {}),
        };
        pace = built.crying ? CRY_SPEED : e.speed;
        gap = e.gap;
      }
    } else {
      const directed = directedTtsRequest(text, sl.role, directedLine, beat);
      if (directed) {
        request = directed.request;
        pace = directed.pace;
        gap = directed.gap;
      }
    }
  } else {
    const item = ctx.annotation(sl.pid);
    const annotation = item || o.voice !== undefined || o.phrasing !== undefined
      ? { performance: item?.performance ?? "", distance: item?.distance, scene: item?.scene, voice: o.voice ?? item?.voice, phrasing: o.phrasing ?? item?.phrasing }
      : null;
    request = buildTtsRequest(text, annotation, p?.id === sl.pid ? exchangeAt(p, ctx.doc.paragraphs[sl.index - 1]) : undefined);
    entry = openingEntry(text) ?? item?.entry ?? null;
    voice = annotation?.voice ?? "";
    phrasing = annotation?.phrasing ?? "";
    // 按标注读的底稿不带段落强度;风格节点或这句设了强度才按 ENERGY 表调
    if (request && params.energy) {
      const e = ENERGY[params.energy];
      request.levelDb = (request.levelDb ?? 0) + e.db;
      pace = e.speed;
      gap = e.gap;
      energy = params.energy;
    }
  }
  if (!request) return { pid: sl.pid, problem: "这句没有可朗读的文字" };
  if (Array.from(request.text).length > TTS_MAX_TEXT_CHARS) return { pid: sl.pid, problem: `这句超过 ${TTS_MAX_TEXT_CHARS} 字,无法合成` };

  const role = Object.hasOwn(ctx.project.roles, sl.role) ? ctx.project.roles[sl.role] ?? {} : {};
  const roleSpeed = params.speed ?? role.speed ?? 1;
  const maxSpeed = params.speed !== undefined || role.speed !== undefined ? SPEED_MAX_EXPLICIT : SPEED_MAX_DEFAULT;
  const speed = Math.min(maxSpeed, Math.max(SPEED_MIN, Math.round(lineSpeed(roleSpeed, request.text) * pace * 100) / 100));
  const voiceId = resolveLineVoice(ctx.ttsConfig, params.voiceId ?? role.voiceId);
  const config: AppConfig = { ...ctx.ttsConfig, ttsVoiceId: voiceId };
  const full = { ...request, speed };
  return {
    pid: sl.pid,
    request: full,
    subtitleText: o.text ?? sl.text,
    config,
    voiceId,
    key: await ttsCacheKey(ctx.doc.id, config, full),
    base,
    energy,
    entry,
    gap: gap * (params.pauseScale ?? 1),
    volumeDb: params.volumeDb ?? 0,
    baseSpeed: roleSpeed,
    pauseMs: o.pauseMs ?? null,
    voice,
    phrasing,
  };
}

export const isProblem = (value: EffectiveLine | LineProblem): value is LineProblem => "problem" in value;

// —— 句前停顿 ——

/** 和阅读器连读一致:抢话 / 接话 / 隔一拍 */
export const GAP_MS: Record<Entry, number> = { cut: 80, follow: 400, beat: 900 };
export const FIRST_LINE_MS = 500;
export const SCENE_CHANGE_MS = 1500;
const STAGE_CUE_RE = /[(（【]([^()（）【】]*)[)）】]/gu;
const cuesOf = (text: string | undefined) => [...String(text ?? "").matchAll(STAGE_CUE_RE)].map((m) => m[1]).join(" ");

/**
 * 导出时这句之前停多久(毫秒):逐句改过的用改过的;否则按接话方式 × 停顿倍数,
 * 隔着不念的段落至少一拍,跨场 1.5 秒,第一句前 0.5 秒。
 * 没有 entry 的旧标注照阅读器的猜法:上一句被打断、以破折号收尾,或这句是抢话 → 紧接。
 */
export function pauseBefore(prev: SpeakableLine | null, sl: SpeakableLine, eff: Pick<EffectiveLine, "entry" | "gap" | "pauseMs">): number {
  if (eff.pauseMs !== null) return eff.pauseMs;
  if (!prev) return FIRST_LINE_MS;
  if (sl.sceneStart) return SCENE_CHANGE_MS;
  let ms: number;
  if (eff.entry && GAP_MS[eff.entry]) ms = GAP_MS[eff.entry] * eff.gap;
  else {
    const prevSpoken = prev.text.replace(STAGE_CUE_RE, "").trim();
    const cut = /打断/.test(cuesOf(prev.text)) || /[—–-]$/.test(prevSpoken) || /打断|抢/.test(cuesOf(sl.text));
    ms = (cut ? GAP_MS.cut : sl.beat ? GAP_MS.beat : GAP_MS.follow) * eff.gap;
  }
  if (sl.beat) ms = Math.max(ms, GAP_MS.beat);
  return Math.round(ms);
}

// —— 版本 ——

export type LineStatus = "missing" | "ready" | "stale" | "failed" | "invalid";

export function lineStatus(line: StudioLine | null, eff: EffectiveLine | LineProblem): LineStatus {
  if (isProblem(eff)) return "invalid";
  const selected = line?.takes.find((take) => take.id === line.selected);
  if (selected && selected.key === eff.key) return "ready";
  if (line?.error && (!line.errorKey || line.errorKey === eff.key)) return "failed";
  return selected ? "stale" : "missing";
}

/** 把一段音频存成一个版本(音频文件先落盘,再由调用方写进逐句文档) */
export async function storeTake(
  env: Pick<StudioEnv, "blobs">,
  scriptId: string,
  eff: EffectiveLine,
  bytes: Uint8Array,
  origin: Take["origin"],
  features?: SpeechFeatures,
): Promise<Take> {
  const parsed = parseMp3Strict(bytes);
  if (!parsed) throw new Error("合成出来的音频不是 MP3");
  const id = randomId();
  const file = takeBlobKey(scriptId, id);
  try {
    await env.blobs.put(file, bytes, "audio/mpeg");
  } catch (error) {
    await env.blobs.delete(file).catch(() => {});
    throw error;
  }
  return {
    id,
    key: eff.key,
    origin,
    createdAt: new Date().toISOString(),
    voiceId: eff.voiceId,
    speed: eff.request.speed,
    text: eff.request.text,
    subtitleText: eff.subtitleText ?? eff.request.text,
    instructions: eff.request.instructions,
    levelDb: eff.request.levelDb ?? 0,
    crying: Boolean(eff.request.crying),
    bytes: bytes.length,
    frames: parsed.frames.length,
    ...(features ? { features: { rate: speechRate(eff.request.text, features), pitch: features.pitch, effort: features.effort } } : {}),
  };
}

/** 建工程 */
export function newProject(doc: ScriptDoc, createdBy: string, roles: Record<string, StudioRole>, source: StudioSource): StudioProject {
  const now = new Date().toISOString();
  return {
    v: 1,
    canvasRev: 0,
    rolesRev: 0,
    scriptId: doc.id,
    title: doc.title,
    contentHash: doc.contentHash,
    createdBy,
    createdAt: now,
    updatedAt: now,
    source,
    roles,
    stats: { takes: 0, units: 0 },
    canvas: emptyCanvas(),
  };
}

// —— 整本结算 ——

export interface ResolvedLine {
  sl: SpeakableLine;
  line: StudioLine | null;
  eff: EffectiveLine | LineProblem;
  status: LineStatus;
  /** 导出时这句之前停多久 */
  pauseMs: number;
}

/** 整本每句的生效请求、状态和句前停顿;导演说戏只读已排好的,不发请求 */
export async function resolveAll(
  env: Pick<StudioEnv, "director">,
  ctx: StudioContext,
  lines: Map<string, StudioLine>,
  prefetchedDirections?: Map<number, LineDirection>,
): Promise<ResolvedLine[]> {
  const directions = prefetchedDirections ?? (ctx.directed ? await env.director.cachedDirections(ctx.doc, ctx.directConfig) : new Map<number, LineDirection>());
  const out: ResolvedLine[] = [];
  let prev: SpeakableLine | null = null;
  for (const sl of ctx.lines) {
    const line = lines.get(sl.pid) ?? null;
    const eff = await resolveLine(ctx, sl, line, directions.get(sl.index) ?? null);
    const pacing = isProblem(eff) ? { entry: null, gap: 1, pauseMs: line?.overrides.pauseMs ?? null } : eff;
    out.push({ sl, line, eff, status: lineStatus(line, eff), pauseMs: pauseBefore(prev, sl, pacing) });
    prev = sl;
  }
  return out;
}
