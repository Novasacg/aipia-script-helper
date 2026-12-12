import { Hono, type Context } from "hono";
import type { AppEnv } from "../http/context.ts";
import { recordAction } from "../http/audit.ts";
import { adminJson as body } from "../http/admin-input.ts";
import { AdminSettingsInputError } from "../core/admin-settings.ts";
import { getSettings, resolveTaskConfig, resolveTtsConfig } from "../core/settings.ts";
import { getJson } from "../storage/types.ts";
import { listLibraryScripts, loadScript } from "../core/script-service.ts";
import { ScriptUnavailableError } from "../core/script-lifecycle.ts";
import {
  applyOverridePatch,
  cleanCanvas,
  cleanRoles,
  canvasSequences,
  captureStudioGeneration,
  getOrCreateProject,
  MAX_NODES,
  MAX_EDGES,
  MAX_SCENE_POSITIONS,
  studioChanges,
  exportBlobKey,
  exportKey,
  isProblem,
  loadLine,
  loadLines,
  lineStatus,
  pauseBefore,
  resolveLine,
  type ResolvedLine,
  loadProject,
  loadStudioContext,
  newProject,
  resolveAll,
  STUDIO_MAX_PAUSE_MS,
  STUDIO_SPEEDS,
  STUDIO_VOLUMES,
  StudioInputError,
  takeBlobKey,
  updateLine,
  updateProject,
  type StudioEnv,
  type StudioLine,
  type StudioProject,
  type StudioSource,
} from "../core/studio.ts";
import { exportStudio, listExports, timelineToSrt, type StudioExport } from "../core/studio-export.ts";
import { loadJob, regenerateLine, StudioJobConflict, type StudioRunner } from "../core/studio-runner.ts";
import { ttsEnabled, TtsUpstreamError, ttsUpstreamUserMessage } from "../core/tts.ts";

const TAKE_ID_RE = /^[0-9a-f]{16}$/;
const EXPORT_ID_RE = /^\d{14}-[0-9a-f]{6}$/;
export const MAX_BATCH_PIDS = 3000;

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function revision(input: Record<string, unknown>) {
  if (!("baseRevision" in input)) return undefined;
  const base = input.baseRevision;
  if (typeof base !== "number" || !Number.isSafeInteger(base) || base < 0) throw new AdminSettingsInputError("修订号无效");
  return base;
}

function parsePids(raw: unknown, known: ReadonlySet<string>) {
  if (!Array.isArray(raw) || !raw.length || !raw.every((p): p is string => typeof p === "string")) {
    throw new AdminSettingsInputError("句子编号必须是非空字符串数组");
  }
  const pids = [...new Set(raw)];
  if (pids.some(pid => !known.has(pid))) throw new AdminSettingsInputError("包含未知的句子编号");
  if (pids.length > MAX_BATCH_PIDS) throw new AdminSettingsInputError(`一次最多处理 ${MAX_BATCH_PIDS} 句`);
  return pids;
}

function submittedCanvas(raw: unknown, viewportOnly: boolean) {
  if (!object(raw) || !object(raw.viewport) || ![raw.viewport.x, raw.viewport.y, raw.viewport.zoom].every(Number.isFinite)) {
    throw new AdminSettingsInputError("请提供有效画布和视口");
  }
  const { nodes, edges, scenes } = raw;
  if ((!viewportOnly || "nodes" in raw) && !Array.isArray(nodes) ||
      (!viewportOnly || "edges" in raw) && !Array.isArray(edges) ||
      (!viewportOnly || "scenes" in raw) && !object(scenes)) throw new AdminSettingsInputError("画布结构不完整");
  if (Array.isArray(nodes) && nodes.length > MAX_NODES) throw new AdminSettingsInputError(`画布最多 ${MAX_NODES} 个节点`);
  if (Array.isArray(edges) && edges.length > MAX_EDGES) throw new AdminSettingsInputError(`画布最多 ${MAX_EDGES} 条连线`);
  if (object(scenes) && Object.keys(scenes).length > MAX_SCENE_POSITIONS) throw new AdminSettingsInputError(`画布最多 ${MAX_SCENE_POSITIONS} 个场次位置`);
  const canvas = cleanCanvas(raw);
  if (!viewportOnly && (Array.isArray(nodes) && canvas.nodes.length !== nodes.length ||
      Array.isArray(edges) && canvas.edges.length !== edges.length ||
      object(scenes) && Object.keys(scenes).length !== Object.keys(canvas.scenes).length)) {
    throw new AdminSettingsInputError("画布包含无效或重复的节点、连线或场次位置");
  }
  return canvas;
}

/**
 * 有声剧制作台(只给管理员:挂在 /api/admin/studio 下,沿用 /api/admin 的管理员鉴权)。
 * 一本剧本一个工程;逐句的覆盖项、版本、锁定,全本合成任务,导出(必须勾商用确认)。
 */
export function studioRoutes(env: StudioEnv, runner: StudioRunner): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, blobs } = env;

  const notFound = (c: Context<AppEnv>, what = "工程") => c.json({ error: `没有这个${what}` }, 404);

  /** 工程 + 剧本 + 制作台上下文;剧本或工程不在返回 null */
  async function open(id: string) {
    const generation = await captureStudioGeneration(store, id);
    const doc = await loadScript(store, id);
    const project = doc ? await loadProject(store, id) : null;
    if (!doc || !project) return null;
    return loadStudioContext(env, doc, project, generation);
  }

  function lineView({ sl, line, eff, status, pauseMs }: ResolvedLine, inflight: ReadonlySet<string>) {
    return {
      pid: sl.pid,
      index: sl.index,
      role: sl.role,
      text: sl.text,
      sceneId: sl.sceneId,
      status,
      locked: line?.locked ?? false,
      synthesizing: inflight.has(sl.pid),
      error: isProblem(eff) ? eff.problem : line?.errorKey && line.errorKey !== eff.key ? null : line?.error ?? null,
      overrides: line?.overrides ?? {},
      selected: line?.selected ?? null,
      takes: (line?.takes ?? []).map((t) => ({ ...t, current: !isProblem(eff) && t.key === eff.key, key: undefined })),
      pauseMs,
      effective: isProblem(eff) ? null : {
        base: eff.base,
        text: eff.request.text,
        instructions: eff.request.instructions,
        voiceId: eff.voiceId,
        speed: eff.request.speed,
        baseSpeed: eff.baseSpeed,
        levelDb: eff.request.levelDb ?? 0,
        crying: Boolean(eff.request.crying),
        energy: eff.energy,
        entry: eff.entry,
        volumeDb: eff.volumeDb,
        voice: eff.voice,
        phrasing: eff.phrasing,
      },
    };
  }

  const exportSummary = ({ timeline: _timeline, ...rest }: StudioExport) => rest;

  app.get("/", async (c) => {
    const keys = await store.list("studio:");
    const projects: Array<{
      scriptId: string;
      title: string;
      createdBy: string;
      updatedAt: string;
      stats: StudioProject["stats"];
      job: { state: string; done: number; total: number } | null;
    }> = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < keys.length) {
        const key = keys[cursor++]!;
        const project = await getJson<StudioProject>(store, key);
        if (project?.v !== 1) continue;
        const job = await loadJob(store, project.scriptId);
        projects.push({
          scriptId: project.scriptId,
          title: project.title,
          createdBy: project.createdBy,
          updatedAt: project.updatedAt,
          stats: project.stats,
          job: job ? { state: job.state, done: job.done, total: job.total } : null,
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(24, keys.length) }, worker));
    projects.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return c.json({ projects });
  });

  /** 新建工程时挑剧本:自己书架上的剧本,标出有没有标注、是不是已经建过工程 */
  app.get("/candidates", async (c) => {
    const scripts = await listLibraryScripts(store, c.get("identity").slug);
    const existing = new Set((await store.list("studio:")).map((key) => key.slice("studio:".length)));
    return c.json({
      scripts: scripts.map((s) => ({
        id: s.id,
        title: s.title,
        dialogueCount: s.dialogueCount,
        roleNames: s.roleNames,
        hasAnnotations: s.hasAnnotations,
        hasProject: existing.has(s.id),
      })),
    });
  });

  /** 建工程:{ scriptId, roles?(本机阅读页给这本选过的声音和语速), source? };已有就原样返回 */
  app.post("/", async (c) => {
    const input = await body(c);
    const scriptId = typeof input.scriptId === "string" ? input.scriptId : "";
    if (!scriptId) return notFound(c, "剧本");
    const generation = await captureStudioGeneration(store, scriptId);
    const doc = await loadScript(store, scriptId);
    if (!doc) return notFound(c, "剧本");
    const source: StudioSource = input.source === "annotation" ? "annotation" : "director";
    const project = newProject(doc, c.get("identity").slug, cleanRoles(input.roles, doc.roles.map((r) => r.name)), source);
    const result = await getOrCreateProject(store, project, generation);
    if (result.created) await recordAction(store, c, "studio", `${doc.title}(${doc.id})·建工程`);
    return c.json(result);
  });

  /** 整个工程:画布、场次、每句的状态和生效设置、任务进度、导出记录 */
  app.get("/:id", async (c) => {
    const ctx = await open(c.req.param("id"));
    if (!ctx) return notFound(c);
    // 在并行读取逐句状态前捕获 changeSeq，确保读取期间落盘的新变更仍会被下一次增量轮询捕获。
    const { changeSeq } = studioChanges(store, ctx.doc.id);
    const [job, dirSnap, lines, exportsList] = await Promise.all([
      loadJob(store, ctx.doc.id),
      ctx.directed ? env.director.cachedSnapshot(ctx.doc, ctx.directConfig) : Promise.resolve(null),
      loadLines(store, ctx.doc.id),
      listExports(env, ctx.doc.id),
    ]);
    const status = runner.status(ctx.doc.id);
    const inflight = new Set(runner.inflight(ctx.doc.id));
    const direction = dirSnap?.progress ?? null;
    const resolved = await resolveAll(env, ctx, lines, dirSnap?.directions);
    const known = new Set(ctx.lines.map((sl) => sl.pid));
    const library = ctx.ttsConfig.ttsVoiceLibrary;
    return c.json({
      project: { ...ctx.project, scriptUpdated: ctx.project.contentHash !== ctx.doc.contentHash },
      script: { title: ctx.doc.title, roles: ctx.doc.roles.filter((r) => !r.voiceEffect).map((r) => ({ name: r.name, colorIndex: r.colorIndex })) },
      tts: {
        enabled: ttsEnabled(ctx.ttsConfig),
        director: ctx.ttsConfig.ttsDirector,
        directed: ctx.directed,
        candidates: ctx.ttsConfig.ttsCandidates,
        defaultVoiceId: ctx.ttsConfig.ttsVoiceId,
        voices: library.map((v) => ({ voiceId: v.voiceId, name: v.name, gender: v.gender, note: v.note })),
        speeds: STUDIO_SPEEDS,
        volumes: STUDIO_VOLUMES,
        maxPauseMs: STUDIO_MAX_PAUSE_MS,
      },
      // AI 说戏(朗读导演)整本排到哪了;按标注读时没有
      direction, changeSeq,
      scenes: ctx.scenes,
      lines: resolved.map(row => lineView(row, inflight)),
      orphans: [...lines.values()].filter((l) => !known.has(l.pid)).map((l) => ({ pid: l.pid, takes: l.takes.length })),
      job: job ? { ...job, ...status } : null,
      exports: exportsList.map(exportSummary),
    });
  });

  /** 改工程设置:{ source?, roles? } */
  app.patch("/:id", async (c) => {
    const generation = await captureStudioGeneration(store, c.req.param("id"));
    const doc = await loadScript(store, generation.id);
    if (!doc) return notFound(c);
    const input = await body(c);
    if ("roles" in input && !object(input.roles)) return c.json({ error: "角色设置格式无效" }, 400);
    if ("source" in input && input.source !== "director" && input.source !== "annotation") return c.json({ error: "说戏来源无效" }, 400);
    const base = revision(input);
    let conflict = false;
    const project = await updateProject(store, doc.id, (p) => {
      if ("roles" in input || "source" in input) {
        if (base !== undefined && base !== (p.rolesRev ?? 0)) { conflict = true; return false; }
        p.rolesRev = (p.rolesRev ?? 0) + 1;
      }
      if (input.source === "director" || input.source === "annotation") p.source = input.source;
      if ("roles" in input) p.roles = cleanRoles(input.roles, doc.roles.map((r) => r.name));
      // 管理员看过「剧本已更新」后点了确认
      if (input.acknowledgeScript === true) p.contentHash = doc.contentHash;
    }, generation);
    if (conflict) return c.json({ error: "角色设置已更新，请刷新后再保存", project, revision: project?.rolesRev }, 409);
    return project ? c.json({ project, revision: project.rolesRev }) : notFound(c);
  });

  // 按工程 × 客户端会话记录最高画布写序号,防止慢普通保存晚于 keepalive 离页保存落盘时把最新编辑覆写回旧快照
  const MAX_CANVAS_SESSIONS = 16;

  /** 存画布(防抖保存;viewportOnly=true 时只更新视口,避免覆盖他人改过的节点/连线) */
  app.put("/:id/canvas", async (c) => {
    const id = c.req.param("id");
    const generation = await captureStudioGeneration(store, id);
    const input = await body(c);
    if ("viewportOnly" in input && typeof input.viewportOnly !== "boolean") return c.json({ error: "视口标记无效" }, 400);
    const viewportOnly = input.viewportOnly === true;
    const base = revision(input);
    const canvas = submittedCanvas(input.canvas, viewportOnly);
    if (JSON.stringify(canvas).length > 512 * 1024) return c.json({ error: "画布太大了" }, 413);
    const rawSession = input.clientSession;
    const rawSeq = input.clientSeq;
    const hasOrder =
      typeof rawSession === "string" && /^[\w-]{1,64}$/.test(rawSession) &&
      typeof rawSeq === "number" && Number.isSafeInteger(rawSeq) && rawSeq > 0;
    let stale = false;
    let conflict = false;
    const project = await updateProject(store, id, (p) => {
      const sessions = canvasSequences(store, id);
      if (hasOrder && rawSeq < (sessions.get(rawSession) ?? 0)) {
        stale = true;
        return false;
      }
      if (!viewportOnly && base !== undefined && base !== (p.canvasRev ?? 0)) {
        conflict = true;
        return false;
      }
      if (hasOrder) {
        sessions.delete(rawSession);
        sessions.set(rawSession, rawSeq);
        while (sessions.size > MAX_CANVAS_SESSIONS) sessions.delete(sessions.keys().next().value!);
      }
      if (viewportOnly) {
        p.canvas = { ...p.canvas, viewport: canvas.viewport };
      } else {
        p.canvas = canvas;
        p.canvasRev = (p.canvasRev ?? 0) + 1;
      }
    }, generation);
    if (conflict) return c.json({ error: "画布已更新，请刷新后再保存", canvas: project?.canvas, revision: project?.canvasRev }, 409);
    return project ? c.json({ canvas: project.canvas, revision: project.canvasRev, ...(stale ? { stale: true } : {}) }) : notFound(c);
  });

  app.delete("/:id", async (c) => {
    const id = c.req.param("id");
    const project = await runner.remove(id);
    if (!project) return notFound(c);
    await recordAction(store, c, "studio", `${project.title}(${id})·删工程`);
    return c.json({ ok: true });
  });

  /**
   * 整段改:{ pids, overrides?(增量,null = 去掉), locked?, clear?(清掉覆盖项) }。
   * 锁定的句子不改覆盖项(先解锁);返回改了的句子和因锁定跳过的。
   */
  app.patch("/:id/lines", async (c) => {
    const ctx = await open(c.req.param("id"));
    if (!ctx) return notFound(c);
    const input = await body(c);
    const known = new Set(ctx.lines.map((sl) => sl.pid));
    const pids = parsePids(input.pids, known);
    const patch = input.overrides;
    try {
      if (patch !== undefined) applyOverridePatch({}, patch);
    } catch (error) {
      if (error instanceof StudioInputError) return c.json({ error: error.message }, 400);
      throw error;
    }
    const changed: StudioLine[] = [];
    const skipped: string[] = [];
    for (const pid of pids) {
      changed.push(await updateLine(store, ctx.doc.id, pid, (line) => {
        const prevLocked = line.locked;
        const prevOverrides = JSON.stringify(line.overrides);
        const prevError = line.error;
        const prevErrorKey = line.errorKey;
        if (input.locked === false) line.locked = false;
        if (!line.locked) {
          if (input.clear === true) line.overrides = {};
          if (patch !== undefined) line.overrides = applyOverridePatch(line.overrides, patch);
          if (input.clear === true || patch !== undefined) { delete line.error; delete line.errorKey; }
        } else if (input.clear === true || patch !== undefined) skipped.push(pid);
        if (input.locked === true) line.locked = true;
        if (
          line.locked === prevLocked &&
          JSON.stringify(line.overrides) === prevOverrides &&
          line.error === prevError &&
          line.errorKey === prevErrorKey
        ) {
          return false;
        }
      }, ctx.generation));
    }
    return c.json({ lines: changed, skipped });
  });

  /** 重生成:{ count: 1–3 },按当前设置再合成几遍并列(人在等:排 prefetch 档) */
  app.post("/:id/lines/:pid/takes", async (c) => {
    const ctx = await open(c.req.param("id"));
    if (!ctx) return notFound(c);
    if (!ttsEnabled(ctx.ttsConfig)) return c.json({ error: "示范朗读未开启", code: "tts_disabled" }, 503);
    const sl = ctx.lines.find((l) => l.pid === c.req.param("pid"));
    if (!sl) return notFound(c, "句子");
    const input = await body(c);
    const count = input.count === undefined ? 1 : input.count;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 3) {
      return c.json({ error: "合成遍数必须是 1 到 3 的整数" }, 400);
    }
    try {
      return c.json(await regenerateLine(env, ctx, sl, count));
    } catch (error) {
      if (error instanceof StudioInputError) return c.json({ error: error.message }, 409);
      if (error instanceof ScriptUnavailableError) return notFound(c, "剧本");
      if (error instanceof TtsUpstreamError) {
        console.warn(`[studio] ${ctx.doc.id}/${sl.pid} ${error.message}`);
        return c.json({ error: ttsUpstreamUserMessage(error.status), code: error.status === 429 ? "tts_busy" : "tts_upstream" }, error.status === 429 ? 503 : 502);
      }
      throw error;
    }
  });

  /** 选版本:{ takeId } */
  app.post("/:id/lines/:pid/select", async (c) => {
    const id = c.req.param("id");
    const generation = await captureStudioGeneration(store, id);
    if (!(await loadProject(store, id))) return notFound(c);
    const takeId = (await body(c)).takeId;
    let problem: string | null = null;
    const line = await updateLine(store, id, c.req.param("pid"), (l) => {
      if (l.locked) problem = "这句已锁定";
      else if (!l.takes.some((t) => t.id === takeId)) problem = "没有这个版本";
      if (problem) return false;
      l.selected = takeId as string;
    }, generation);
    return problem ? c.json({ error: problem }, 409) : c.json({ line });
  });

  app.delete("/:id/lines/:pid/takes/:takeId", async (c) => {
    const id = c.req.param("id");
    const takeId = c.req.param("takeId");
    const generation = await captureStudioGeneration(store, id);
    if (!(await loadProject(store, id))) return notFound(c);
    let problem: string | null = null;
    const line = await updateLine(store, id, c.req.param("pid"), (l) => {
      const at = l.takes.findIndex((t) => t.id === takeId);
      if (l.locked) problem = "这句已锁定";
      else if (at < 0) problem = "没有这个版本";
      if (problem) return false;
      l.takes.splice(at, 1);
      if (l.selected === takeId) l.selected = null;
    }, generation);
    if (problem) return c.json({ error: problem }, 409);
    await blobs.delete(takeBlobKey(id, takeId)).catch(() => {});
    return c.json({ line });
  });

  /** 版本的音频(带登录头取,页面用 Blob 地址播放) */
  app.get("/:id/takes/:takeId", async (c) => {
    const takeId = c.req.param("takeId");
    if (!TAKE_ID_RE.test(takeId)) return notFound(c, "版本");
    const audio = await blobs.get(takeBlobKey(c.req.param("id"), takeId));
    if (!audio) return notFound(c, "版本");
    return c.body(audio.bytes, 200, { "content-type": audio.contentType, "cache-control": "private, max-age=86400" });
  });

  /**
   * AI 说戏:朗读导演整本按场排好每句的说戏(后台跑,页面轮询 GET 的 direction 看进度),
   * 合成前就能逐句看、改。已排好的场不再请求;不合成、不花 Breeze 额度。
   */
  app.post("/:id/direct", async (c) => {
    await body(c, true);
    const ctx = await open(c.req.param("id"));
    if (!ctx) return notFound(c);
    if (!ctx.directed) {
      const error = ctx.ttsConfig.ttsDirector ? "工程选了按标注读:先把「说戏」切到朗读导演" : "后台「示范朗读 › 朗读导演」关着";
      return c.json({ error, code: "director_off" }, 409);
    }
    const before = await env.director.progress(ctx.doc, ctx.directConfig);
    const started = before.done < before.total && !before.running;
    if (started) {
      void env.director.directAll(ctx.doc, ctx.directConfig, ctx.generation).catch((error) => {
        console.warn(`[studio] ${ctx.doc.id} AI 说戏出错:${error instanceof Error ? error.message : String(error)}`);
      });
      await recordAction(store, c, "studio", `${ctx.doc.title}(${ctx.doc.id})·AI 说戏`);
    }
    // 上游一下就报错时,回去的时候可能已经排完(失败)了:看 started 和 failed,别只看 running
    return c.json({ started, direction: await env.director.progress(ctx.doc, ctx.directConfig) });
  });

  /** 全本合成(或只合成 pids 里的句子:合成本场 / 合成选中的) */
  app.post("/:id/synthesize", async (c) => {
    const ctx = await open(c.req.param("id"));
    if (!ctx) return notFound(c);
    if (!ttsEnabled(ctx.ttsConfig)) return c.json({ error: "示范朗读未开启", code: "tts_disabled" }, 503);
    const input = await body(c);
    const known = new Set(ctx.lines.map((sl) => sl.pid));
    if (Object.keys(input).some(k => k !== "pids")) return c.json({ error: "全本合成请提交空对象，指定范围请用 pids" }, 400);
    const pids = "pids" in input ? parsePids(input.pids, known) : undefined;
    try {
      const { job, started, reused } = await runner.startWithResult(ctx.doc.id, c.get("identity").slug, pids, ctx.generation);
      if (started) await recordAction(store, c, "studio", `${ctx.doc.title}(${ctx.doc.id})·${pids ? `合成 ${pids.length} 句` : "全本合成"}`);
      return c.json({ job: { ...job, ...runner.status(ctx.doc.id) }, started, reused });
    } catch (error) {
      if (error instanceof StudioJobConflict) return c.json({ error: error.message, code: "studio_job_conflict" }, 409);
      throw error;
    }
  });

  app.post("/:id/pause", async (c) => {
    await body(c, true);
    const id = c.req.param("id");
    const job = await runner.pause(id);
    return job ? c.json({ job: { ...job, ...runner.status(id) } }) : notFound(c, "合成任务");
  });

  app.get("/:id/job", async (c) => {
    const id = c.req.param("id");
    const generation = await captureStudioGeneration(store, id);
    const job = await loadJob(store, id);
    const snapshot = { job: job ? { ...job, ...runner.status(id) } : null, inflight: [...runner.inflight(id)] };
    const changes = studioChanges(store, id, Number(c.req.query("since") ?? 0));
    const project = await loadProject(store, id);
    const settings = await getSettings(store);
    const directed = project?.source === "director" && resolveTtsConfig(env.config, settings).ttsDirector;
    const incremental = c.req.query("lines") === "1" && !changes.reset && changes.changedPids.length > 0;
    const doc = directed || incremental ? await loadScript(store, id) : null;
    const direction = directed && doc ? await env.director.progress(doc, resolveTaskConfig(env.config, settings, "direct")) : null;
    const lines: ReturnType<typeof lineView>[] = [];
    if (incremental && doc && project) {
      const ctx = await loadStudioContext(env, doc, project, generation);
      const inflight = new Set(snapshot.inflight);
      const wanted = new Set(changes.changedPids);
      for (const [i, sl] of ctx.lines.entries()) {
        if (!wanted.has(sl.pid)) continue;
        const line = await loadLine(store, id, sl.pid);
        const cached = directed ? await env.director.forLine(doc, sl.index, ctx.directConfig, { cachedOnly: true, generation }) : null;
        const eff = await resolveLine(ctx, sl, line, cached);
        const pacing = isProblem(eff) ? { entry: null, gap: 1, pauseMs: line?.overrides.pauseMs ?? null } : eff;
        const pauseMs = pauseBefore(ctx.lines[i - 1] ?? null, sl, pacing);
        lines.push(lineView({ sl, line, eff, pauseMs, status: lineStatus(line, eff) }, inflight));
      }
    }
    return c.json({ ...snapshot, ...changes, direction, lines, stats: project?.stats,
      rolesRev: project?.rolesRev, canvasRev: project?.canvasRev });
  });

  /**
   * 导出整本:{ confirm: { breezeCommercial: true, authorGranted: true } } 两项都勾了才导,
   * 确认人和时间写进导出记录和操作日志。
   */
  app.post("/:id/export", async (c) => {
    const input = await body(c);
    const confirm = input.confirm && typeof input.confirm === "object" ? input.confirm as Record<string, unknown> : {};
    if (confirm.breezeCommercial !== true || confirm.authorGranted !== true) {
      return c.json({ error: "导出前要确认:Breeze 账号是可商用的付费订阅,且已取得剧本作者的商用授权", code: "confirm_required" }, 400);
    }
    const ctx = await open(c.req.param("id"));
    if (!ctx) return notFound(c);
    const by = c.get("identity").slug;
    try {
      const resolved = await resolveAll(env, ctx, await loadLines(store, ctx.doc.id));
      const record = await exportStudio(env, ctx.doc.id, resolved, by, ctx.generation!);
      await recordAction(store, c, "studio", `${ctx.doc.title}(${ctx.doc.id})·导出 ${record.lines} 句,已确认 Breeze 可商用订阅与作者商用授权`);
      return c.json({ export: exportSummary(record) });
    } catch (error) {
      if (error instanceof ScriptUnavailableError) return notFound(c, "剧本");
      if (error instanceof Error && /还没有可导出/.test(error.message)) return c.json({ error: error.message }, 409);
      throw error;
    }
  });

  app.get("/:id/exports", async (c) => {
    return c.json({ exports: (await listExports(env, c.req.param("id"))).map(exportSummary) });
  });

  /** 导出产物:audio(整本 MP3)/ srt(字幕)/ timeline(每句起止时间 JSON) */
  app.get("/:id/exports/:eid/:kind", async (c) => {
    const id = c.req.param("id");
    const eid = c.req.param("eid");
    const kind = c.req.param("kind");
    if (!EXPORT_ID_RE.test(eid)) return notFound(c, "导出");
    const record = await getJson<StudioExport>(store, exportKey(id, eid));
    if (!record) return notFound(c, "导出");
    const name = encodeURIComponent(`${record.createdAt.slice(0, 10)}-${id}`);
    if (kind === "timeline") return c.json({ timeline: record.timeline, duration: record.duration, missing: record.missing });
    if (kind === "srt") {
      return c.body(timelineToSrt(record.timeline), 200, {
        "content-type": "application/x-subrip; charset=utf-8",
        "content-disposition": `attachment; filename*=UTF-8''${name}.srt`,
      });
    }
    if (kind !== "audio") return notFound(c, "导出");
    const key = exportBlobKey(id, eid);
    const audio = blobs.getStream ? (await blobs.getStream(key))?.stream : (await blobs.get(key))?.bytes;
    if (!audio) return notFound(c, "导出音频");
    return c.body(audio, 200, {
      "content-type": "audio/mpeg",
      "content-disposition": `attachment; filename*=UTF-8''${name}.mp3`,
      "cache-control": "private, no-store",
    });
  });

  return app;
}
