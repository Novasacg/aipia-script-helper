import { Hono, type Context } from "hono";
import type { AppEnv } from "../http/context.ts";
import { recordAction } from "../http/audit.ts";
import { getJson, putJson } from "../storage/types.ts";
import { listLibraryScripts, loadScript } from "../core/script-service.ts";
import { captureScriptGeneration, ScriptUnavailableError } from "../core/script-lifecycle.ts";
import {
  applyOverridePatch,
  cleanCanvas,
  cleanRoles,
  deleteStudioProject,
  exportBlobKey,
  exportKey,
  isProblem,
  loadLines,
  loadProject,
  loadStudioContext,
  newProject,
  projectKey,
  resolveAll,
  STUDIO_MAX_PAUSE_MS,
  STUDIO_SPEEDS,
  STUDIO_VOLUMES,
  StudioInputError,
  takeBlobKey,
  updateLine,
  updateProject,
  type LineOverrides,
  type StudioEnv,
  type StudioLine,
  type StudioProject,
  type StudioSource,
} from "../core/studio.ts";
import { exportStudio, listExports, timelineToSrt, type StudioExport } from "../core/studio-export.ts";
import { loadJob, regenerateLine, type StudioRunner } from "../core/studio-runner.ts";
import { ttsEnabled, TtsUpstreamError, ttsUpstreamUserMessage } from "../core/tts.ts";

const TAKE_ID_RE = /^[0-9a-f]{16}$/;
const EXPORT_ID_RE = /^\d{14}-[0-9a-f]{6}$/;
const MAX_BATCH_PIDS = 3000;

/**
 * 有声剧制作台(只给管理员:挂在 /api/admin/studio 下,沿用 /api/admin 的管理员鉴权)。
 * 一本剧本一个工程;逐句的覆盖项、版本、锁定,全本合成任务,导出(必须勾商用确认)。
 */
export function studioRoutes(env: StudioEnv, runner: StudioRunner): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, blobs } = env;

  const body = async (c: Context<AppEnv>): Promise<Record<string, unknown>> => {
    const value: unknown = await c.req.json().catch(() => null);
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  };
  const notFound = (c: Context<AppEnv>, what = "工程") => c.json({ error: `没有这个${what}` }, 404);

  /** 工程 + 剧本 + 制作台上下文;剧本或工程不在返回 null */
  async function open(id: string) {
    const doc = await loadScript(store, id);
    const project = doc ? await loadProject(store, id) : null;
    if (!doc || !project) return null;
    return loadStudioContext(env, doc, project);
  }

  const exportSummary = ({ timeline: _timeline, ...rest }: StudioExport) => rest;

  app.get("/", async (c) => {
    const projects = [];
    for (const key of await store.list("studio:")) {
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
    const doc = scriptId ? await loadScript(store, scriptId) : null;
    if (!doc) return notFound(c, "剧本");
    const existing = await loadProject(store, doc.id);
    if (existing) return c.json({ project: existing, created: false });
    const source: StudioSource = input.source === "annotation" ? "annotation" : "director";
    const project = newProject(doc, c.get("identity").slug, cleanRoles(input.roles, doc.roles.map((r) => r.name)), source);
    await putJson(store, projectKey(doc.id), project);
    await recordAction(store, c, "studio", `${doc.title}(${doc.id})·建工程`);
    return c.json({ project, created: true });
  });

  /** 整个工程:画布、场次、每句的状态和生效设置、任务进度、导出记录 */
  app.get("/:id", async (c) => {
    const ctx = await open(c.req.param("id"));
    if (!ctx) return notFound(c);
    const lines = await loadLines(store, ctx.doc.id);
    const resolved = await resolveAll(env, ctx, lines);
    const inflight = runner.inflight(ctx.doc.id);
    const known = new Set(ctx.lines.map((sl) => sl.pid));
    const job = await loadJob(store, ctx.doc.id);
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
      direction: ctx.directed ? await env.director.progress(ctx.doc, ctx.directConfig) : null,
      scenes: ctx.scenes,
      lines: resolved.map(({ sl, line, eff, status, pauseMs }) => ({
        pid: sl.pid,
        index: sl.index,
        role: sl.role,
        text: sl.text,
        sceneId: sl.sceneId,
        status,
        locked: line?.locked ?? false,
        synthesizing: inflight.has(sl.pid),
        error: isProblem(eff) ? eff.problem : line?.error ?? null,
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
      })),
      orphans: [...lines.values()].filter((l) => !known.has(l.pid)).map((l) => ({ pid: l.pid, takes: l.takes.length })),
      job: job ? { ...job, ...runner.status(ctx.doc.id) } : null,
      exports: (await listExports(env, ctx.doc.id)).map(exportSummary),
    });
  });

  /** 改工程设置:{ source?, roles? } */
  app.patch("/:id", async (c) => {
    const doc = await loadScript(store, c.req.param("id"));
    if (!doc) return notFound(c);
    const input = await body(c);
    const project = await updateProject(store, doc.id, (p) => {
      if (input.source === "director" || input.source === "annotation") p.source = input.source;
      if ("roles" in input) p.roles = cleanRoles(input.roles, doc.roles.map((r) => r.name));
      // 管理员看过「剧本已更新」后点了确认
      if (input.acknowledgeScript === true) p.contentHash = doc.contentHash;
    });
    return project ? c.json({ project }) : notFound(c);
  });

  // 按工程 × 客户端会话记录最高画布写序号,防止慢普通保存晚于 keepalive 离页保存落盘时把最新编辑覆写回旧快照
  const canvasWriteSeqs = new Map<string, Map<string, number>>();
  const MAX_CANVAS_SESSIONS = 16;

  /** 存画布(防抖保存;viewportOnly=true 时只更新视口,避免覆盖他人改过的节点/连线) */
  app.put("/:id/canvas", async (c) => {
    const id = c.req.param("id");
    const input = await body(c);
    const canvas = cleanCanvas(input.canvas);
    if (JSON.stringify(canvas).length > 512 * 1024) return c.json({ error: "画布太大了" }, 413);
    const viewportOnly = input.viewportOnly === true;
    const rawSession = input.clientSession;
    const rawSeq = input.clientSeq;
    const hasOrder =
      typeof rawSession === "string" && /^[\w-]{1,64}$/.test(rawSession) &&
      typeof rawSeq === "number" && Number.isSafeInteger(rawSeq) && rawSeq > 0;
    let stale = false;
    const project = await updateProject(store, id, (p) => {
      if (hasOrder) {
        let sessions = canvasWriteSeqs.get(id);
        if (!sessions) {
          sessions = new Map();
          canvasWriteSeqs.set(id, sessions);
        }
        const prev = sessions.get(rawSession) ?? 0;
        if (rawSeq < prev) {
          stale = true;
          return;
        }
        sessions.delete(rawSession);
        sessions.set(rawSession, rawSeq);
        while (sessions.size > MAX_CANVAS_SESSIONS) sessions.delete(sessions.keys().next().value!);
      }
      if (viewportOnly) {
        p.canvas = { ...p.canvas, viewport: canvas.viewport };
      } else {
        p.canvas = canvas;
      }
    });
    return project ? c.json({ canvas: project.canvas, ...(stale ? { stale: true } : {}) }) : notFound(c);
  });

  app.delete("/:id", async (c) => {
    const id = c.req.param("id");
    const project = await loadProject(store, id);
    if (!project) return notFound(c);
    await runner.pause(id);
    await runner.settled(id);
    await deleteStudioProject(store, blobs, id);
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
    const pids = Array.isArray(input.pids) ? [...new Set(input.pids.filter((p): p is string => typeof p === "string" && known.has(p)))] : [];
    if (!pids.length || pids.length > MAX_BATCH_PIDS) return c.json({ error: "要改的句子不对" }, 400);
    const patch = input.overrides;
    // 先整批校验,不合法的值一句都不改
    let probe: LineOverrides | null = null;
    try {
      if (patch !== undefined) probe = applyOverridePatch({}, patch);
    } catch (error) {
      if (error instanceof StudioInputError) return c.json({ error: error.message }, 400);
      throw error;
    }
    void probe;
    const changed: StudioLine[] = [];
    const skipped: string[] = [];
    for (const pid of pids) {
      changed.push(await updateLine(store, ctx.doc.id, pid, (line) => {
        if (input.locked === false) line.locked = false;
        if (!line.locked) {
          if (input.clear === true) line.overrides = {};
          if (patch !== undefined) line.overrides = applyOverridePatch(line.overrides, patch);
          if (input.clear === true || patch !== undefined) delete line.error;
        } else if (input.clear === true || patch !== undefined) skipped.push(pid);
        if (input.locked === true) line.locked = true;
      }));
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
    const count = Math.min(3, Math.max(1, Math.floor(Number(input.count) || 1)));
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
    if (!(await loadProject(store, id))) return notFound(c);
    const takeId = (await body(c)).takeId;
    let problem: string | null = null;
    const line = await updateLine(store, id, c.req.param("pid"), (l) => {
      if (l.locked) problem = "这句已锁定";
      else if (!l.takes.some((t) => t.id === takeId)) problem = "没有这个版本";
      if (problem) return false;
      l.selected = takeId as string;
    });
    return problem ? c.json({ error: problem }, 409) : c.json({ line });
  });

  app.delete("/:id/lines/:pid/takes/:takeId", async (c) => {
    const id = c.req.param("id");
    const takeId = c.req.param("takeId");
    if (!(await loadProject(store, id))) return notFound(c);
    let problem: string | null = null;
    const line = await updateLine(store, id, c.req.param("pid"), (l) => {
      const at = l.takes.findIndex((t) => t.id === takeId);
      if (l.locked) problem = "这句已锁定";
      else if (at < 0) problem = "没有这个版本";
      if (problem) return false;
      l.takes.splice(at, 1);
      if (l.selected === takeId) l.selected = null;
    });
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
    const ctx = await open(c.req.param("id"));
    if (!ctx) return notFound(c);
    if (!ctx.directed) {
      const error = ctx.ttsConfig.ttsDirector ? "工程选了按标注读:先把「说戏」切到朗读导演" : "后台「示范朗读 › 朗读导演」关着";
      return c.json({ error, code: "director_off" }, 409);
    }
    const before = await env.director.progress(ctx.doc, ctx.directConfig);
    const started = before.done < before.total && !before.running;
    if (started) {
      void env.director.directAll(ctx.doc, ctx.directConfig).catch((error) => {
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
    const pids = Array.isArray(input.pids) ? input.pids.filter((p): p is string => typeof p === "string" && known.has(p)).slice(0, MAX_BATCH_PIDS) : undefined;
    if (Array.isArray(input.pids) && !pids?.length) return c.json({ error: "要合成的句子不对" }, 400);
    const job = await runner.start(ctx.doc.id, c.get("identity").slug, pids);
    await recordAction(store, c, "studio", `${ctx.doc.title}(${ctx.doc.id})·${pids ? `合成 ${pids.length} 句` : "全本合成"}`);
    return c.json({ job: { ...job, ...runner.status(ctx.doc.id) } });
  });

  app.post("/:id/pause", async (c) => {
    const id = c.req.param("id");
    const job = await runner.pause(id);
    return job ? c.json({ job: { ...job, ...runner.status(id) } }) : notFound(c, "合成任务");
  });

  app.get("/:id/job", async (c) => {
    const id = c.req.param("id");
    const job = await loadJob(store, id);
    return c.json({ job: job ? { ...job, ...runner.status(id) } : null, inflight: [...runner.inflight(id)] });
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
      const generation = await captureScriptGeneration(store, ctx.doc.id);
      const resolved = await resolveAll(env, ctx, await loadLines(store, ctx.doc.id));
      const record = await exportStudio(env, ctx.doc.id, resolved, by, generation);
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
    const audio = await blobs.get(exportBlobKey(id, eid));
    if (!audio) return notFound(c, "导出音频");
    return c.body(audio.bytes, 200, {
      "content-type": "audio/mpeg",
      "content-disposition": `attachment; filename*=UTF-8''${name}.mp3`,
      "cache-control": "private, no-store",
    });
  });

  return app;
}
