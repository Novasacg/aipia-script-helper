import { askConfirm, closeModal, openModal, wireModalDialog } from "./dialog.js?v=6";
import { initThemeToggle } from "./theme.js?v=7";
import { openVoicePicker } from "./voice-picker.js?v=11";
import { element as h, span, action, choices } from "./studio-dom.js?v=2";
import { createCanvasLayer, setPlayButton } from "./studio-canvas.js?v=4";
import { getAnyTokens, isSessionStorageKey } from "./session.js?v=4";
import { HttpError, readJsonResponse } from "./http.js?v=2";

/**
 * 有声剧制作台(只给管理员)。一本剧本一个工程,画布 = 场次框(句子卡片)+ 风格节点 + 成品节点 + 连线。
 * 场次框和句子从剧本自动生成,画布只存摆放位置、用户加的节点和连线(服务端见 apps/server/src/core/studio.ts)。
 * 音频一律带登录头取回再用 Blob 地址播放,不新增免登录的音频路由。
 */
const $ = (id) => document.getElementById(id);
// 中文分片字体表不阻塞制作台首屏和鉴权。
const fonts = $("site-fonts");
if (fonts?.sheet) fonts.media = "all";
else fonts?.addEventListener("load", () => { fonts.media = "all"; }, { once: true });

const API = "/api/admin/studio";
const SCENE_W = 340;
/** 场次之间留一条道放风格节点(节点宽 200) */
const NODE_LANE = 280;
const SCENE_STEP = SCENE_W + NODE_LANE;
const SCENE_X0 = NODE_LANE;
const FRAME_SEC = 0.024;
const POLL_MS = 2500;
// 与 core/studio.ts 的画布上限和 routes/studio.ts 的显式 pids 批量上限一致。
const MAX_NODES = 500;
const MAX_EDGES = 3000;
const MAX_BATCH_PIDS = 3000;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const ENERGY_LABELS = { low: "低(收着)", mid: "中", high: "高(激烈)" };
const STATUS = {
  missing: { icon: "·", label: "未合成" },
  ready: { icon: "✓", label: "就绪" },
  stale: { icon: "✎", label: "已改待重合成" },
  failed: { icon: "!", label: "失败" },
  invalid: { icon: "⊘", label: "不能合成" },
};

const randomId = (prefix) => prefix + [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
const fmtDuration = (sec) => {
  const s = Math.round(sec);
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const fmtTime = (iso) => {
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
};

// —— 登录:用管理后台的会话;没有就试阅读器的(同一个管理员账号) ——

let authToken = "";

async function req(path, { method = "GET", body, raw = false, keepalive = false, allowAuthError = false, signal } = {}) {
  const token = authToken;
  const headers = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(API + path, { method, headers, keepalive, signal, body: body !== undefined ? JSON.stringify(body) : undefined });
  if (raw && res.ok) {
    if (authToken !== token) throw new DOMException("会话已切换", "AbortError");
    return res;
  }
  const data = await readJsonResponse(res);
  if (authToken !== token) throw new DOMException("会话已切换", "AbortError");
  if (!res.ok) {
    if (!allowAuthError && authToken && (res.status === 401 || res.status === 403)) {
      enterGate("管理员会话已失效，请重新登录。");
    }
    if ([400, 413].includes(res.status) && /\/(canvas|synthesize|lines)$/.test(path)) {
      const limit = path.endsWith("/canvas") ? `画布上限为 ${MAX_NODES} 个节点、${MAX_EDGES} 条连线和 512 KiB`
        : `一次最多指定 ${MAX_BATCH_PIDS} 句，请缩小范围后重试`;
      if (res.status === 413 || !data.error || /最多|过大|太大|超限/.test(data.error)) {
        throw new HttpError(res.status, [data.error, limit].filter(Boolean).join("。"));
      }
    }
    throw new HttpError(res.status, data.error || `HTTP ${res.status}`, data.code || "");
  }
  return data;
}

let toastTimer;
function toast(message, ms = 4000, role = "status") {
  const el = $("toast");
  el.setAttribute("role", role);
  el.setAttribute("aria-live", role === "alert" ? "assertive" : "polite");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}
const fail = (error) => toast(error instanceof Error ? error.message : String(error), 6000, "alert");

const handle = (action) => async (...args) => {
  try {
    await action(...args);
  } catch (error) {
    if (error.name !== "AbortError") fail(error);
  }
};

for (const dialog of document.querySelectorAll(".studio-dialog")) {
  wireModalDialog(dialog);
  for (const button of dialog.querySelectorAll("[data-close]")) button.onclick = () => closeModal(dialog);
}
initThemeToggle($("home-theme-toggle"), true);
initThemeToggle($("studio-theme-toggle"), false);

// —— 工程列表 ——

function showHome(projects) {
  $("home").hidden = false;
  document.title = "有声剧制作台 - 走本记";
  const list = $("project-list");
  const cards = projects.map((p) => h("article", { class: "project-card" },
    h("a", { href: `/studio.html?id=${encodeURIComponent(p.scriptId)}` }, h("strong", {}, p.title)),
    hint(`${fmtTime(p.updatedAt)} 更新 · 累计合成 ${p.stats.takes} 遍 / ${p.stats.units} 字${p.job ? ` · 合成任务 ${jobStateLabel(p.job.state)} ${p.job.done}/${p.job.total}` : ""}`),
    h("button", { class: "link danger-link", "data-delete": p.scriptId, "data-title": p.title }, "删除工程")));
  list.replaceChildren(...(cards.length ? cards : [hint("还没有工程。点「新建工程」从书架里挑一本剧本。")]));
  list.onclick = handle(async (e) => {
    const btn = e.target.closest("[data-delete]");
    if (!btn) return;
    if (!await askConfirm({ title: "删除工程", body: `将删除「${btn.dataset.title}」的全部版本和导出记录。剧本会保留。`, confirmLabel: "删除工程", danger: true })) return;
    await req(`/${encodeURIComponent(btn.dataset.delete)}`, { method: "DELETE" });
    try {
      showHome((await req("")).projects);
    } catch (error) {
      fail(`工程已删除，但列表刷新失败，${error.message}`);
    }
  });
  const dialog = $("new-dialog");
  let candidates = [];
  const renderCandidates = () => {
    const q = $("new-filter").value.trim().toLowerCase();
    const shown = candidates.filter((s) => !q || s.title.toLowerCase().includes(q));
    const buttons = shown.map((s) => h("button", { class: "candidate", "data-id": s.id },
      h("strong", {}, s.title), span("hint", `${s.dialogueCount} 句台词 · ${s.roleNames.length} 个角色${s.hasAnnotations ? " · 已标注" : " · 没有标注"}${s.hasProject ? " · 已有工程" : ""}`)));
    $("candidate-list").replaceChildren(...(buttons.length ? buttons : [hint("书架上没有符合的剧本。")]));
  };
  $("new-filter").oninput = renderCandidates;
  $("btn-new").onclick = handle(async () => {
    $("new-filter").value = "";
    openModal(dialog, { focusEl: $("new-filter") });
    $("candidate-list").replaceChildren(hint("读取书架…"));
    try {
      candidates = (await req("/candidates")).scripts;
      renderCandidates();
    } catch (error) {
      $("candidate-list").replaceChildren(h("p", { class: "error" }, error.message));
    }
  });
  $("candidate-list").onclick = handle(async (e) => {
    const btn = e.target.closest("[data-id]");
    if (!btn) return;
    btn.disabled = true;
    try {
      const id = btn.dataset.id;
      await req("", { method: "POST", body: { scriptId: id, roles: localRoles(id) } });
      location.href = `/studio.html?id=${encodeURIComponent(id)}`;
    } catch (error) {
      btn.disabled = false;
      fail(error);
    }
  });
}

/** 本机阅读页「角色音色」里为这本选过的声音和语速(见 public/js/voices.js) */
function localRoles(scriptId) {
  const read = (key) => {
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? "null");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  };
  const voices = read(`pia.voices.${scriptId}`);
  const speeds = read(`pia.voiceSpeeds.${scriptId}`);
  const roles = Object.create(null);
  for (const name of new Set([...Object.keys(voices), ...Object.keys(speeds)])) {
    roles[name] = {};
    if (typeof voices[name] === "string") roles[name].voiceId = voices[name];
    if (Number.isFinite(speeds[name])) roles[name].speed = speeds[name];
  }
  return roles;
}

const jobStateLabel = (state) => ({ running: "进行中", paused: "已暂停", done: "已完成", failed: "已停下" })[state] ?? state;

// —— 画布 ——

const S = {
  id: "",
  view: null,
  canvas: null,
  /** pid → 服务端给的这句 */
  lines: new Map(),
  order: [],
  selected: new Set(),
  anchor: null,
  /** 检查器看的东西:{ kind: "line" | "node" | "edge", id } */
  focus: null,
  roleColors: new Map(),
  takeUrls: new Map(),
  player: null,
  pollTimer: 0,
  pollFailures: 0,
  saveTimer: 0,
  busy: new Set(),
  savingLines: new Map(),
  audioBytes: 0,
};

const vp = () => S.canvas.viewport;
const styleNodes = () => S.canvas.nodes.filter((n) => n.type === "style");
const outputNode = () => S.canvas.nodes.find((n) => n.type === "output");

const canvasClientSession = randomId("cs_");
let canvasWriteSeq = 0;
let canvasStructDirtyRev = 0;
let canvasStructSavedRev = 0;
let canvasViewportDirtyRev = 0;
let canvasViewportSavedRev = 0;
let savedCanvasRevision;
let pendingCanvasSave;
let canvasProblem = "";
let roleProblem = false;
let pendingSource = null;
let terminalProblem = false;
let focusedLine = null;
let playingLine = null;

/** 按 pid 暂存未保存的逐句草稿,切句/轮询不丢编辑内容,并只记录用户实际编辑过的字段 */
const lineDrafts = new Map(); // pid -> { values: Record<string, string>, fields: Set<string>, rev: number }
let draftRevSeq = 0;
let synthBusy = false;
let directBusy = false;
const downloadControllers = new Set();

async function openProject(id, { initialView = null } = {}) {
  cleanupStudio({ flushCanvas: false });
  canvasStructDirtyRev = canvasStructSavedRev = 0;
  canvasViewportDirtyRev = canvasViewportSavedRev = 0;
  lineDrafts.clear();
  S.savingLines.clear();
  S.canvas = S.view = null;
  canvasProblem = "";
  roleProblem = terminalProblem = false;
  pendingSource = focusedLine = playingLine = null;
  S.id = id;
  $("studio").hidden = false;
  if (!await refresh({ initialView })) return;
  bindStudio();
  // 第一次打开适应屏幕;之后回到上次看的位置
  const v = vp();
  if (v.x === 0 && v.y === 0 && v.zoom === 1) fit();
  else applyViewport();
}

/** 拉一遍工程;本地无结构改动时合并服务端画布(保留本地视口),避免多端协作时旧缓存覆盖新节点 */
async function refresh({ terminal = false, discardRevision, initialView = null } = {}) {
  if (pageSuspended || !S.id) return false;
  const seq = ++refreshSequence;
  let view = initialView;
  if (!view) {
    try {
      view = await req(`/${encodeURIComponent(S.id)}`);
    } catch (error) {
      if (seq !== refreshSequence) return false;
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
      cleanupStudio({ flushCanvas: false });
      lineDrafts.clear();
      S.savingLines.clear();
      S.id = "";
      S.canvas = null;
      S.focus = null;
      S.selected.clear();
      S.anchor = null;
      for (const dialog of document.querySelectorAll("dialog[open]")) closeModal(dialog);
      $("studio").hidden = true;
      history.replaceState(null, "", "/studio.html");
      showHome((await req("")).projects);
      fail("没有这个工程");
      return false;
    }
  }
  if (seq !== refreshSequence) return false;
  // 旧服务端或并发的完整读取也可能正好跨过任务结束时刻。
  if (!terminal && workFinished(S.view, view)) return refreshTerminal(discardRevision);
  if (discardRevision !== undefined && discardRevision === canvasStructDirtyRev) {
    canvasStructSavedRev = discardRevision;
    canvasProblem = "";
    inspectorKey = "";
  }
  terminalProblem = false;
  const live = new Set(view.lines.flatMap((line) => line.takes.map((take) => take.id)));
  if (S.player && !live.has(S.player.takeId)) stopPlayer();
  for (const id of S.takeUrls.keys()) if (!live.has(id)) releaseTake(id);
  S.view = view;
  S.lines = new Map(view.lines.map((l) => [l.pid, l]));
  S.order = view.lines.map((l) => l.pid);
  S.roleColors = new Map(view.script.roles.map((r) => [r.name, r.colorIndex]));
  for (const pid of lineDrafts.keys()) if (!S.lines.has(pid)) lineDrafts.delete(pid);
  if (!S.canvas) {
    savedCanvasRevision = view.project.canvasRev ?? 0;
    S.canvas = structuredClone(view.project.canvas);
    if (layoutDefaults()) saveCanvasSoon({ structural: true });
  } else if (canvasStructDirtyRev === canvasStructSavedRev && !drag && (view.project.canvasRev ?? 0) >= savedCanvasRevision) {
    // 无本地结构待存改动时同步服务端节点/连线/场次位置,只保留本地当前视口
    savedCanvasRevision = view.project.canvasRev ?? 0;
    S.canvas = { ...structuredClone(view.project.canvas), viewport: S.canvas.viewport };
    if (layoutDefaults()) saveCanvasSoon({ structural: true });
  } else if (layoutDefaults()) {
    saveCanvasSoon({ structural: true });
  }
  for (const pid of S.selected) if (!S.lines.has(pid)) S.selected.delete(pid);
  if (!S.selected.size) S.anchor = null;
  render();
  S.pollFailures = 0;
  schedulePoll();
  return true;
}

/** 新工程、剧本重抓后多出来的场次:排在最右边;成品节点放在所有场次后面 */
function layoutDefaults() {
  let changed = false;
  const placed = Object.values(S.canvas.scenes);
  let nextX = placed.length ? Math.max(...placed.map((p) => p.x)) + SCENE_STEP : SCENE_X0;
  for (const scene of S.view.scenes) {
    if (S.canvas.scenes[scene.id]) continue;
    S.canvas.scenes[scene.id] = { x: nextX, y: 60 };
    nextX += SCENE_STEP;
    changed = true;
  }
  let out = outputNode();
  if (!out) {
    out = { id: "output", type: "output", x: 0, y: 0 };
    S.canvas.nodes.push(out);
  }
  if (out.x === 0 && out.y === 0) {
    const xs = Object.values(S.canvas.scenes).map((p) => p.x);
    out.x = (xs.length ? Math.max(...xs) : SCENE_X0) + SCENE_STEP;
    out.y = 60;
    changed = true;
  }
  return changed;
}

const jobActive = (job) => Boolean(job?.running || job?.state === "running");
function workFinished(previous, next) {
  return (jobActive(previous?.job) && !jobActive(next.job)) ||
    (previous?.direction?.running && !next.direction?.running);
}

// 已看到终态后直接补读完整工程，最多重试两次，不再用旧增量无限轮询。
async function refreshTerminal(discardRevision) {
  clearTimeout(S.pollTimer);
  for (let attempt = 0; attempt < 3; attempt++) {
    const seq = refreshSequence;
    try {
      return await refresh({ terminal: true, discardRevision });
    } catch (error) {
      if (seq + 1 !== refreshSequence || pageSuspended || !S.id) return false;
      if (attempt === 2) {
        terminalProblem = true;
        renderNotice();
        fail(`任务已结束，但工程刷新失败，${error.message}`);
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
      if (seq + 1 !== refreshSequence) return false;
    }
  }
}

function hasActiveWork() {
  const job = S.view.job;
  return (job && (job.running || job.state === "running")) ||
    S.view.lines.some((line) => line.synthesizing) || S.view.direction?.running;
}

/** 正常轮询只合并改变的行。任务收尾、导演补齐一批或结构变更时取一致的完整快照。 */
async function pollProgress() {
  const view = S.view;
  if (pageSuspended || !S.id || !view) return;
  if (view.changeSeq === undefined) return refresh();
  const seq = refreshSequence;
  const progress = await lineReq(`/job?since=${view.changeSeq}&lines=1`);
  if (pageSuspended || seq !== refreshSequence || view !== S.view) return;
  const { job, direction, inflight, lines, stats } = progress;
  if (workFinished(view, progress)) return refreshTerminal();
  if (progress.reset || !stats || !lines || lines.length !== progress.changedPids?.length ||
      progress.rolesRev !== view.project.rolesRev || progress.canvasRev !== view.project.canvasRev ||
      job?.runId !== view.job?.runId || job?.state !== view.job?.state ||
      direction?.done !== view.direction?.done || direction?.missingLines?.length !== view.direction?.missingLines?.length ||
      direction?.running !== view.direction?.running || (!job?.running && !direction?.running)) return refresh();
  for (const next of lines) {
    const line = S.lines.get(next.pid);
    if (!line) return refresh();
    for (const take of line.takes) if (!next.takes.some(t => t.id === take.id)) releaseTake(take.id);
    Object.assign(line, next);
  }
  const active = new Set(inflight);
  const changed = new Set(progress.changedPids);
  for (const line of view.lines) {
    const busy = active.has(line.pid);
    if (line.synthesizing !== busy) {
      line.synthesizing = busy;
      changed.add(line.pid);
    }
  }
  view.job = job;
  view.direction = direction;
  view.changeSeq = progress.changeSeq;
  view.project.stats = stats;
  S.pollFailures = 0;
  renderToolbar();
  if (changed.size) {
    renderNotice();
    patchLayer.patchLines(S, changed);
    patchLayer.patchSceneCounts(S, changed);
    renderInspector();
  }
  schedulePoll();
}

function schedulePoll(delay = POLL_MS) {
  clearTimeout(S.pollTimer);
  S.pollTimer = 0;
  if (pageSuspended || !S.id || !S.view || !hasActiveWork()) return;
  S.pollTimer = setTimeout(async () => {
    try {
      await pollProgress();
    } catch (error) {
      if (error instanceof HttpError && [401, 403, 404].includes(error.status)) return;
      S.pollFailures += 1;
      if (S.pollFailures === 1) fail(error);
      schedulePoll(Math.min(30_000, POLL_MS * (2 ** Math.min(S.pollFailures - 1, 3))));
    }
  }, delay);
}

// —— 渲染 ——

function render() {
  renderToolbar();
  renderNotice();
  renderLayer();
  renderInspector();
  renderSelbar();
  drawEdges();
}

function renderToolbar() {
  const { project, tts, job } = S.view;
  $("tb-title").textContent = project.title;
  document.title = `${project.title} - 有声剧制作台`;
  $("tb-source").value = pendingSource ?? project.source;
  $("tb-source").title = tts.director ? "" : "后台没开朗读导演,按导演读会回落到标注";
  renderDirectButton();
  const running = Boolean(job && (job.running || job.state === "running"));
  const synth = $("tb-synth");
  synth.textContent = synthBusy ? (running ? "暂停中…" : "启动中…") : running ? (job.pausing ? "暂停中…" : "暂停") : "全本合成";
  synth.className = running ? "ghost" : "";
  synth.disabled = synthBusy || !tts.enabled || Boolean(job?.pausing);
  const progress = $("tb-progress");
  progress.hidden = !job;
  if (job) {
    const pct = job.total ? Math.round(job.done / job.total * 100) : 0;
    progress.setAttribute("aria-valuenow", String(pct));
    progress.querySelector(".bar > span").style.width = `${pct}%`;
    progress.querySelector(".txt").textContent = `${jobStateLabel(running ? "running" : job.state)} ${job.done}/${job.total} · 复用 ${job.reused} · 新合成 ${job.synthesized}${job.failed ? ` · 失败 ${job.failed}` : ""}`;
    progress.title = job.lastError ? `最近一次失败:${job.lastError}` : "";
  }
  const directed = S.view.direction ? `说戏 ${S.view.lines.filter((l) => l.effective?.base === "director").length}/${S.view.lines.length} 句 · ` : "";
  $("tb-stats").textContent = `${directed}累计合成 ${project.stats.takes} 遍 · ${project.stats.units} 字`;
  $("tb-play").textContent = S.player?.chain ? "停止连播" : "从这句起连播";
  $("tb-zoom").textContent = `${Math.round(vp().zoom * 100)}%`;
}

/** 「AI 说戏」:导演整本排到哪了;按标注读或后台关了导演时点不了 */
function renderDirectButton() {
  const btn = $("tb-direct");
  const d = S.view.direction;
  btn.className = "ghost";
  if (directBusy) {
    btn.textContent = "启动说戏中…";
    btn.disabled = true;
    return;
  }
  if (!d) {
    btn.textContent = "AI 说戏";
    // 按标注读:点了直接切到朗读导演再排;后台关了导演才点不了
    btn.disabled = !S.view.tts.director;
    btn.className = S.view.tts.director ? "" : "ghost";
    btn.title = S.view.tts.director ? "现在按阅读页的标注读;点了切到朗读导演,按场排好每句的说戏和停连(不花 Breeze 额度)" : "后台「示范朗读 › 朗读导演」关着";
    return;
  }
  btn.disabled = d.running || d.done >= d.total;
  btn.title = "朗读导演按场排好每句的说戏和停连,合成前就能逐句看、改;不花 Breeze 额度。全本合成时没排的场也会自动排";
  if (d.running) btn.textContent = `排说戏中 ${d.done}/${d.total}`;
  else if (d.done >= d.total) {
    btn.textContent = "说戏已排好";
    btn.title = "点一句台词,在右边看、改这句的说戏";
  } else if (d.failed) {
    btn.textContent = `AI 说戏(${d.failed} 段没排出来,重试)`;
    btn.className = "";
  } else {
    btn.textContent = d.done ? `AI 说戏(还剩 ${d.total - d.done} 段)` : "AI 说戏";
    btn.className = "";
  }
}

function renderNotice() {
  const notes = [];
  if (canvasProblem) {
    notes.push(h("span", {}, canvasProblem, " ",
      h("button", { class: "link", "data-refresh-canvas": true }, "刷新画布")));
  }
  if (pendingSource) notes.push(h("span", {}, "说戏来源尚未保存，已保留本地选择。 ",
    h("button", { class: "link", "data-refresh-source": true }, "刷新说戏来源")));
  if (terminalProblem) notes.push(h("span", {}, "任务已结束，工程尚未同步。 ",
    h("button", { class: "link", "data-refresh-terminal": true }, "重新同步工程")));
  if (!S.view.tts.enabled) notes.push("示范朗读没开(后台「AI 模型 › 示范朗读」里开、填 Breeze Key),现在只能看不能合成。");
  if (S.view.project.scriptUpdated) notes.push(h("span", {}, "剧本重抓过:文字变了的句子会标成「已改待重合成」。", h("button", { class: "link", "data-ack": true }, "知道了")));
  if (S.view.orphans.length) notes.push(`有 ${S.view.orphans.length} 句已不在剧本里,不会导出。`);
  const d = S.view.direction;
  const untouched = !S.view.lines.some((l) => l.takes.length);
  if (d && !d.done && !d.running && untouched) notes.push("说戏不用手写:点顶栏「AI 说戏」让朗读导演按场排好,逐句看过、改过再合成;也可以直接「全本合成」,没排的场会自动排。");
  // 只看说戏,不看 instructions:只带舞台提示的句子也有 instructions(「动作:混响。」)
  if (!d && !S.view.lines.some((l) => l.effective?.voice)) {
    notes.push(S.view.tts.director ? "这本没有标注,按标注读就没有说戏:点顶栏「AI 说戏」,让朗读导演按场排。" : "这本没有标注,也没开朗读导演,合成时不带任何说戏。");
  }
  const el = $("notice");
  el.hidden = !notes.length;
  el.replaceChildren(...notes.map((n) => typeof n === "string" ? h("span", {}, n) : n));
}

const statusOf = (line) => line.synthesizing ? { icon: "⟳", label: "合成中" } : STATUS[line.status];
let drag = null;
const patchLayer = createCanvasLayer($("layer"), { statusOf, paramSummary, fmtTime, fmtDuration, sceneWidth: SCENE_W });
function renderLayer() {
  patchLayer(S, drag?.el);
  focusedLine = S.focus?.kind === "line" ? S.focus.id : null;
  playingLine = S.player?.pid ?? null;
  applyViewport();
}

function paramSummary(params) {
  const parts = [];
  if (params.energy) parts.push(`强度 ${ENERGY_LABELS[params.energy]}`);
  if (params.speed) parts.push(`语速 ×${params.speed}`);
  if (params.voiceId) parts.push(`声音 ${voiceName(params.voiceId)}`);
  if (params.volumeDb !== undefined) parts.push(`音量 ${params.volumeDb > 0 ? "+" : ""}${params.volumeDb} dB`);
  if (params.pauseScale) parts.push(`停顿 ×${params.pauseScale}`);
  return parts.join(" · ");
}

function voiceName(voiceId) {
  if (!voiceId) return "";
  if (voiceId === S.view.tts.defaultVoiceId) return "默认声音";
  return S.view.tts.voices.find((v) => v.voiceId === voiceId)?.name ?? voiceId;
}

function applyViewport() {
  const { x, y, zoom } = vp();
  $("world").style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  $("tb-zoom").textContent = `${Math.round(zoom * 100)}%`;
}

/** 元素在画布世界坐标里的框 */
function worldRect(el, world = $("world").getBoundingClientRect()) {
  const r = el.getBoundingClientRect();
  const z = vp().zoom;
  return { x: (r.left - world.left) / z, y: (r.top - world.top) / z, w: r.width / z, h: r.height / z };
}

function edgeTargetEl(to) {
  if (to.kind === "line") {
    const card = patchLayer.lineElement(to.pid);
    if (card) return card;
    return patchLayer.sceneHead(S.lines.get(to.pid)?.sceneId);
  }
  if (to.kind === "scene") return patchLayer.sceneHead(to.id);
  return patchLayer.nodeElement(to.id);
}

const edgeEntries = new Map(); // edgeId -> { edge, line, hit, maxX, maxY }
const edgesByNode = new Map(); // nodeId -> Set<edgeId>
const edgesByScene = new Map(); // sceneId -> Set<edgeId>
let activeEdgeLine = null;
const nearEdgeLines = new Set();
let edgeMaxX = 0;
let edgeMaxY = 0;

function clearEdgeIndex() {
  edgeEntries.clear();
  edgesByNode.clear();
  edgesByScene.clear();
  activeEdgeLine = null;
  nearEdgeLines.clear();
  edgeMaxX = 0;
  edgeMaxY = 0;
}

function addEdgeRef(map, key, edgeId) {
  if (!key) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(edgeId);
}

function updateEdgeFocus() {
  const nextActiveId = S.focus?.kind === "edge" ? S.focus.id : null;
  const nextActiveLine = nextActiveId ? (edgeEntries.get(nextActiveId)?.line ?? null) : null;
  if (activeEdgeLine && activeEdgeLine !== nextActiveLine) activeEdgeLine.classList.remove("on");
  if (nextActiveLine) nextActiveLine.classList.add("on");
  activeEdgeLine = nextActiveLine;

  const nextNearNode = S.focus?.kind === "node" ? S.focus.id : null;
  const nextNearSet = new Set();
  if (nextNearNode) {
    for (const edgeId of edgesByNode.get(nextNearNode) ?? []) {
      const entry = edgeEntries.get(edgeId);
      if (entry && entry.edge.from === nextNearNode) nextNearSet.add(entry.line);
    }
  }
  for (const line of nearEdgeLines) {
    if (!nextNearSet.has(line)) line.classList.remove("near");
  }
  for (const line of nextNearSet) {
    if (!nearEdgeLines.has(line)) line.classList.add("near");
  }
  nearEdgeLines.clear();
  for (const line of nextNearSet) nearEdgeLines.add(line);
}

function edgePathGeometry(edge, rect) {
  const fromEl = patchLayer.nodeElement(edge.from);
  const toEl = edgeTargetEl(edge.to);
  if (!fromEl || !toEl) return null;
  const a = rect(fromEl);
  const b = rect(toEl);
  const right = b.x > a.x + a.w / 2;
  const x1 = right ? a.x + a.w : a.x;
  const y1 = a.y + Math.min(a.h / 2, 24);
  const x2 = right ? b.x : b.x + b.w;
  const y2 = b.y + b.h / 2;
  const dx = Math.max(40, Math.abs(x2 - x1) / 2) * (right ? 1 : -1);
  return {
    d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`,
    maxX: Math.max(x1, x2),
    maxY: Math.max(y1, y2),
  };
}

let edgeFrame = 0;
let pendingDirtyEdgeEl = null;
let pendingFullEdgeRedraw = false;

function drawEdges({ dirtyEl = null } = {}) {
  if (!S.canvas) return;
  if (!dirtyEl) {
    pendingFullEdgeRedraw = true;
    pendingDirtyEdgeEl = null;
  } else if (!pendingFullEdgeRedraw) {
    if (pendingDirtyEdgeEl && pendingDirtyEdgeEl !== dirtyEl) {
      pendingFullEdgeRedraw = true;
      pendingDirtyEdgeEl = null;
    } else {
      pendingDirtyEdgeEl = dirtyEl;
    }
  }
  if (edgeFrame) return;
  edgeFrame = requestAnimationFrame(() => {
    edgeFrame = 0;
    const full = pendingFullEdgeRedraw || !pendingDirtyEdgeEl || edgeEntries.size !== S.canvas.edges.length;
    const targetEl = pendingDirtyEdgeEl;
    pendingFullEdgeRedraw = false;
    pendingDirtyEdgeEl = null;
    if (!S.canvas) return;

    const svg = $("edges");
    if (!full && targetEl) {
      const ids = targetEl.dataset.node
        ? edgesByNode.get(targetEl.dataset.node)
        : targetEl.dataset.scene
          ? edgesByScene.get(targetEl.dataset.scene)
          : null;
      if (!ids || !ids.size) return;
      const world = $("world").getBoundingClientRect();
      const rects = new Map();
      const rect = (el) => {
        if (!rects.has(el)) rects.set(el, worldRect(el, world));
        return rects.get(el);
      };
      const updates = [];
      let growX = edgeMaxX;
      let growY = edgeMaxY;
      for (const id of ids) {
        const entry = edgeEntries.get(id);
        if (!entry) continue;
        const geom = edgePathGeometry(entry.edge, rect);
        if (!geom) continue;
        updates.push({ entry, geom });
        if (geom.maxX > growX) growX = geom.maxX;
        if (geom.maxY > growY) growY = geom.maxY;
      }
      if (growX > edgeMaxX || growY > edgeMaxY) {
        edgeMaxX = growX;
        edgeMaxY = growY;
        const width = String(edgeMaxX + 200), height = String(edgeMaxY + 200);
        if (svg.getAttribute("width") !== width) svg.setAttribute("width", width);
        if (svg.getAttribute("height") !== height) svg.setAttribute("height", height);
      }
      for (const { entry, geom } of updates) {
        entry.maxX = geom.maxX;
        entry.maxY = geom.maxY;
        if (entry.line.getAttribute("d") !== geom.d) {
          entry.line.setAttribute("d", geom.d);
          entry.hit.setAttribute("d", geom.d);
        }
      }
      return;
    }

    const world = $("world").getBoundingClientRect();
    const rects = new Map();
    const rect = (el) => {
      if (!rects.has(el)) rects.set(el, worldRect(el, world));
      return rects.get(el);
    };
    const segments = [];
    let maxX = 0;
    let maxY = 0;
    for (const edge of S.canvas.edges) {
      const geom = edgePathGeometry(edge, rect);
      if (!geom) continue;
      segments.push({ edge, ...geom });
      if (geom.maxX > maxX) maxX = geom.maxX;
      if (geom.maxY > maxY) maxY = geom.maxY;
    }
    edgeMaxX = maxX;
    edgeMaxY = maxY;
    const width = String(maxX + 200), height = String(maxY + 200);
    if (svg.getAttribute("width") !== width) svg.setAttribute("width", width);
    if (svg.getAttribute("height") !== height) svg.setAttribute("height", height);
    // 所有坐标读完再更新 SVG。轮询只更新状态时沿用原来的路径。
    if (activeEdgeLine) activeEdgeLine.classList.remove("on");
    for (const line of nearEdgeLines) line.classList.remove("near");
    while (svg.childElementCount > segments.length * 2) svg.lastElementChild.remove();
    edgeEntries.clear();
    edgesByNode.clear();
    edgesByScene.clear();
    activeEdgeLine = null;
    nearEdgeLines.clear();
    segments.forEach(({ edge, d, maxX: ex, maxY: ey }, i) => {
      let line = svg.children[i * 2];
      if (!line) {
        line = document.createElementNS(svg.namespaceURI, "path");
        line.setAttribute("class", "edge");
        const hit = document.createElementNS(svg.namespaceURI, "path");
        hit.setAttribute("class", "edge-hit");
        svg.append(line, hit);
      }
      const hit = line.nextElementSibling;
      if (line.dataset.id !== edge.id) line.dataset.id = hit.dataset.edge = edge.id;
      if (line.dataset.from !== edge.from) line.dataset.from = edge.from;
      if (line.getAttribute("d") !== d) {
        line.setAttribute("d", d);
        hit.setAttribute("d", d);
      }
      edgeEntries.set(edge.id, { edge, line, hit, maxX: ex, maxY: ey });
      addEdgeRef(edgesByNode, edge.from, edge.id);
      if (edge.to.kind === "node") addEdgeRef(edgesByNode, edge.to.id, edge.id);
      else if (edge.to.kind === "scene") addEdgeRef(edgesByScene, edge.to.id, edge.id);
      else if (edge.to.kind === "line") addEdgeRef(edgesByScene, S.lines.get(edge.to.pid)?.sceneId, edge.id);
    });
    updateEdgeFocus();
  });
}

// —— 检查器 ——

let inspectorKey = "";
let inspectorSig = "";
let takesSig = "";

function renderInspector(force = false) {
  const el = $("inspector");
  const f = S.focus;
  const key = f ? `${f.kind}:${f.id}` : "";
  if (!f || (f.kind === "line" && !S.lines.has(f.id)) || (f.kind !== "line" && f.kind !== "edge" && !S.canvas.nodes.some((n) => n.id === f.id))) {
    inspectorKey = "";
    el.replaceChildren(h("div", { class: "insp-empty hint" }, "点一句台词在这里微调;Shift 点选一段做整段操作。"));
    return;
  }
  // 同一句只刷新状态和版本,不冲掉正在改的输入框;导演刚排好这句、又没在改,才整块重画
  if (!force && key === inspectorKey && f.kind === "line") {
    const line = S.lines.get(f.id);
    const lockChanged = el.querySelector('[data-field="locked"]').defaultChecked !== line.locked;
    if (!lockChanged && (lineSig(line) === inspectorSig || lineDrafts.has(f.id) || inspectorDirty(el) || el.contains(document.activeElement))) {
      el.querySelector(".insp-status").replaceWith(statusBadge(line));
      const next = takeSignature(line);
      if (next !== takesSig) {
        el.querySelector(".insp-takes").replaceWith(takesPanel(line));
        takesSig = next;
      }
      return;
    }
  }
  const previousKey = inspectorKey;
  inspectorKey = key;
  if (f.kind === "line") {
    const line = S.lines.get(f.id);
    inspectorSig = lineSig(line);
    takesSig = takeSignature(line);
    el.replaceChildren(lineInspector(line));
  }
  else if (f.kind === "edge") el.replaceChildren(edgeInspector(f.id));
  else {
    const node = S.canvas.nodes.find((n) => n.id === f.id);
    if (!force && key === previousKey && el.contains(document.activeElement)) return;
    el.replaceChildren(node.type === "style" ? styleInspector(node) : outputInspector());
  }
}

const statusBadge = (line) => {
  const { label } = statusOf(line);
  return h("span", { class: `insp-status badge st-${line.synthesizing ? "busy" : line.status}`, title: line.error ?? "" },
    line.error ? `${label}:${line.error}` : label);
};

const voiceList = () => [S.view.tts.defaultVoiceId, ...S.view.tts.voices.map((v) => v.voiceId)].filter((v, i, a) => v && a.indexOf(v) === i);

/** 这句还没有说戏时说戏框里的提示 */
function voiceHint() {
  const d = S.view.direction;
  if (d?.running) return "朗读导演正在排这场,排好会自动填上";
  if (d) return "还没排:点顶栏「AI 说戏」,或直接全本合成(会自动排);也可以自己写";
  return S.view.tts.director ? "这句没有说戏:点顶栏「AI 说戏」让朗读导演排,或自己写" : "这句没有说戏,可以自己写";
}

/** 说戏框里显示的内容变了(比如导演刚排好这场)就要整块重画 */
const lineSig = (line) => JSON.stringify([line.text, line.role, line.locked, line.overrides, line.effective, line.pauseMs]);
const takeSignature = (line) => JSON.stringify([line.takes, line.selected, line.locked, line.status,
  S.busy.has(line.pid), S.view.tts.enabled, S.player?.takeId]);

function fieldControlDirty(f) {
  return f.type === "checkbox" ? f.checked !== f.defaultChecked
    : f.tagName === "SELECT" ? [...f.options].some((o) => o.selected !== o.defaultSelected)
      : f.value !== f.defaultValue;
}

/** 面板里有改了还没保存的输入 */
function inspectorDirty(el) {
  return [...el.querySelectorAll("[data-field]")].some(fieldControlDirty);
}

const field = (label, control, hint) => h("label", { class: "fld" }, label, control,
  hint ? span("hint", hint) : null);
const row = (...children) => h("div", { class: "row" }, ...children);
const grid = (...children) => h("div", { class: "grid2" }, ...children);
const heading = (...children) => h("header", { class: "insp-head" }, ...children);
const hint = (text) => h("p", { class: "hint" }, text);
const panel = (attrs, ...children) => h("div", { class: "insp", ...attrs }, ...children);
const speedLabel = (value) => `×${value}`;
const volumeLabel = (value) => `${value > 0 ? "+" : ""}${value} dB`;
const energyLabel = (value) => ENERGY_LABELS[value];

const LINE_DRAFT_FIELDS = ["text", "voice", "phrasing", "voiceId", "energy", "speed", "volumeDb", "pauseMs"];

function lineBaselineValues(line) {
  const o = line.overrides;
  const e = line.effective;
  return {
    text: o.text ?? line.text ?? "",
    voice: e?.voice ?? o.voice ?? "",
    phrasing: e?.phrasing ?? o.phrasing ?? "",
    voiceId: String(o.voiceId ?? ""),
    energy: String(o.energy ?? ""),
    speed: String(o.speed ?? ""),
    volumeDb: String(o.volumeDb ?? ""),
    pauseMs: String(o.pauseMs ?? ""),
  };
}

function hasUnsavedDrafts() {
  return Boolean(S.id && (lineDrafts.size || roleProblem || pendingSource !== null || canvasStructDirtyRev > canvasStructSavedRev));
}

function syncDraftBadge(panelEl, pid) {
  const dirty = Boolean(lineDrafts.get(pid)?.fields.size);
  const badge = panelEl?.querySelector(".insp-dirty");
  if (badge) badge.hidden = !dirty;
  const resetBtn = panelEl?.querySelector('[data-act="reset-line"]');
  const line = S.lines.get(pid);
  if (resetBtn && line) {
    resetBtn.disabled = line.locked || S.savingLines.has(pid) || (!Object.keys(line.overrides).length && !dirty);
  }
}

function reconcileLineDraft(pid, line) {
  const entry = lineDrafts.get(pid);
  if (!entry || !line) return;
  const base = lineBaselineValues(line);
  for (const name of entry.fields) {
    if (entry.values[name] === base[name]) {
      entry.fields.delete(name);
      delete entry.values[name];
    }
  }
  if (!entry.fields.size) lineDrafts.delete(pid);
}

function captureLineDraft(pid, panelEl, fieldName) {
  const line = S.lines.get(pid);
  if (!line || line.locked || !panelEl || !LINE_DRAFT_FIELDS.includes(fieldName)) return;
  const value = panelEl.querySelector(`[data-field="${fieldName}"]`)?.value ?? "";
  const base = lineBaselineValues(line);
  let entry = lineDrafts.get(pid);
  if (!entry) {
    entry = { values: {}, fields: new Set(), rev: 0 };
    lineDrafts.set(pid, entry);
  }
  entry.rev = ++draftRevSeq;
  // 保存期间服务端基准仍是旧值 A,即使改回 A 也要保留草稿等响应后按新基准 B 复核
  if (S.savingLines.has(pid) || value !== base[fieldName]) {
    entry.fields.add(fieldName);
    entry.values[fieldName] = value;
  } else {
    entry.fields.delete(fieldName);
    delete entry.values[fieldName];
    if (!entry.fields.size) lineDrafts.delete(pid);
  }
  syncDraftBadge(panelEl, pid);
}

function lineInspector(line) {
  const o = line.overrides;
  const e = line.effective;
  const disabled = line.locked;
  const draft = lineDrafts.get(line.pid) ?? null;
  const hasDraft = Boolean(draft?.fields.size);
  const base = lineBaselineValues(line);
  const area = (name, rows, value, placeholder) => {
    const el = h("textarea", { "data-field": name, rows, placeholder, disabled }, base[name]);
    if (draft?.fields.has(name)) el.value = draft.values[name];
    return el;
  };
  const select = (key, list, follow, label) => {
    const el = h("select", { "data-field": key, disabled }, ...choices(list, o[key], { follow: `跟随(${follow})`, label }));
    if (draft?.fields.has(key)) el.value = draft.values[key];
    return el;
  };
  const pauseInput = h("input", {
    type: "number", "data-field": "pauseMs", min: 0, max: S.view.tts.maxPauseMs,
    step: 50, value: o.pauseMs ?? "", placeholder: line.pauseMs, disabled,
  });
  if (draft?.fields.has("pauseMs")) pauseInput.value = draft.values.pauseMs;
  const saving = S.savingLines.has(line.pid);
  const styles = styleNodes();
  return panel({ "data-pid": line.pid },
    heading(h("strong", {}, `#${line.index} ${line.role}`), statusBadge(line),
      h("span", { class: "badge insp-dirty", hidden: !hasDraft }, "未保存"),
      span("grow"),
      h("label", { class: "check small" }, h("input", { type: "checkbox", "data-field": "locked", checked: line.locked }), " 锁定")),
    line.locked ? hint("锁定了:全本合成不碰这句,也不能改设置(先解锁)。") : null,
    field("台词", area("text", 2, o.text ?? line.text)),
    field("说戏", area("voice", 4, e?.voice ?? o.voice, e?.instructions || voiceHint())),
    field("停连", area("phrasing", 2, e?.phrasing ?? o.phrasing, "「/」停、「//」断,删标点连读")),
    grid(field("声音", select("voiceId", voiceList(), voiceName(e?.voiceId) || "默认", voiceName)),
      field("语速", select("speed", S.view.tts.speeds, speedLabel(e?.baseSpeed ?? 1), speedLabel),
        e && e.speed !== e.baseSpeed ? `长句、强度另调,实际 ×${e.speed}` : ""),
      field("强度", select("energy", Object.keys(ENERGY_LABELS), ENERGY_LABELS[e?.energy] ?? "不调", energyLabel)),
      field("音量", select("volumeDb", S.view.tts.volumes, `${e?.volumeDb ?? 0} dB`, volumeLabel)),
      field("句前停顿(毫秒)", pauseInput)),
    row(action("save-line", saving ? "保存中…" : "保存修改", "", { disabled: disabled || saving, title: "快捷键 Ctrl/Cmd+S" }),
      action("reset-line", "还原这句", "ghost", { disabled: disabled || saving || (!Object.keys(o).length && !hasDraft) })),
    row(action("line-new-style", "新建风格节点", "ghost", { disabled }),
      ...(styles.length ? [h("select", { "data-act": "line-link-style", "aria-label": "把这句连到已有风格节点", disabled },
        new Option("连到风格节点…", ""), ...styles.map((s) => new Option(s.name, s.id)))] : [])),
    e ? h("details", { class: "sent" }, h("summary", {}, "实际发给语音模型的"), h("p", {}, e.text), hint(e.instructions),
      hint(`声音 ${voiceName(e.voiceId)} · 语速 ×${e.speed} · 响度 ${e.levelDb} dB${e.crying ? " · 哭腔" : ""} · 按${e.base === "director" ? "导演" : "标注"}`)) : null,
    takesPanel(line));
}

function takesPanel(line) {
  const busy = S.busy.has(line.pid);
  const disabled = line.locked || busy || !S.view.tts.enabled || line.status === "invalid";
  const items = line.takes.map((take, i) => {
    const on = take.id === line.selected;
    const letter = String.fromCharCode(65 + i);
    const play = action("play-take", "", "play");
    setPlayButton(play, S.player?.takeId === take.id, `版本 ${letter}`);
    return h("li", { class: on ? "take on" : "take", "data-take": take.id },
      play,
      h("strong", {}, letter), span("hint", `${(take.frames * FRAME_SEC).toFixed(1)}s · ${take.origin === "cache" ? "阅读器缓存" : "合成"}${take.current ? "" : " · 旧设置"}`),
      span("grow"), on ? span("badge", "选中") : action("select-take", "选这个", "link", { disabled: line.locked }),
      action("delete-take", "删", "link danger-link", { disabled: line.locked, "aria-label": `删掉版本 ${letter}` }));
  });
  return h("section", { class: "insp-takes" },
    h("h2", {}, "版本 ", span("hint", items.length ? "并列试听,挑一个选中" : "还没有版本")),
    h("ul", { class: "takes" }, ...items), busy ? row(span("hint", "合成中…")) :
      row(...[1, 2, 3].map((n) => action("regen", n === 1 ? "重生成" : `×${n}`, "ghost", { disabled, "data-count": n }))));
}

function targetLabel(to) {
  if (to.kind === "scene") return `整场:${S.view.scenes.find((s) => s.id === to.id)?.title ?? to.id}`;
  if (to.kind === "line") {
    const line = S.lines.get(to.pid);
    return line ? `#${line.index} ${line.role}` : "(已不在剧本里)";
  }
  return to.id;
}

function styleInspector(node) {
  const edges = S.canvas.edges.filter((e) => e.from === node.id);
  const select = (key, list, label) => h("select", { "data-param": key },
    ...choices(list, node.params[key], { follow: "不设", label }));
  return panel({ "data-node": node.id },
    heading(span("kind", "风格节点"), span("grow"), action("delete-node", "删除节点", "link danger-link")),
    field("名字", h("input", { "data-param": "name", value: node.name, maxlength: 40 })),
    grid(field("强度", select("energy", Object.keys(ENERGY_LABELS), energyLabel)),
      field("语速", select("speed", S.view.tts.speeds, speedLabel)),
      field("声音", select("voiceId", voiceList(), voiceName)), field("音量", select("volumeDb", S.view.tts.volumes, volumeLabel)),
      field("停顿倍数", h("input", { type: "number", "data-param": "pauseScale", min: 0.25, max: 3, step: 0.05, value: node.params.pauseScale ?? "", placeholder: "1" }))),
    hint("连着的句子都按这里的设置读;句子自己设过的盖过这里。断开连线就恢复,原来的版本还在的直接复用。"),
    h("h2", {}, "连到 ", span("hint", `${edges.length} 处`)),
    h("ul", { class: "targets" }, ...(edges.length ? edges.map((edge) => h("li", {}, h("span", {}, targetLabel(edge.to)),
      span("grow"), action("unlink", "断开", "link", { "data-edge": edge.id }))) : [h("li", { class: "hint" }, "还没连。Shift 点选一段句子后「连到这个节点」。")])),
    row(h("select", { "data-act": "link-scene", "aria-label": "连到整场" }, new Option("连到整场…", ""),
      ...S.view.scenes.map((s) => new Option(s.title, s.id))), action("select-linked", "选中连着的句子", "ghost", { disabled: !edges.length })));
}

function outputInspector() {
  const items = S.view.exports.map((x) => h("li", {},
    h("div", {}, h("strong", {}, fmtTime(x.createdAt)), " ", span("hint", x.createdBy)),
    h("div", { class: "hint" }, `${fmtDuration(x.duration)} · ${x.lines} 句 · ${(x.bytes / 1048576).toFixed(1)} MB${x.missing.length ? ` · 缺 ${x.missing.length} 句` : ""}${x.stale.length ? ` · ${x.stale.length} 句按旧设置` : ""}`),
    row(action("download", "MP3", "ghost", { "data-eid": x.id, "data-kind": "audio" }),
      action("download", "字幕 SRT", "ghost", { "data-eid": x.id, "data-kind": "srt" }))));
  return panel({}, heading(span("kind", "成品"), span("grow"), action("export", "导出整本")),
    hint("按剧本顺序把每句选中的版本接起来,套上停顿和音量,出一个 MP3 和一份字幕。只留最近 3 份。"),
    h("ul", { class: "exports" }, ...(items.length ? items : [h("li", { class: "hint" }, "还没导出过。")])));
}

function edgeInspector(edgeId) {
  const edge = S.canvas.edges.find((e) => e.id === edgeId);
  if (!edge) return h("div", { class: "insp-empty hint" }, "这条连线已经没了。");
  const node = S.canvas.nodes.find((n) => n.id === edge.from);
  return panel({}, heading(span("kind", "连线")), h("p", {}, `${node?.name ?? "节点"} → ${targetLabel(edge.to)}`),
    row(action("unlink", "断开", "ghost", { "data-edge": edge.id })));
}

// —— 整段操作 ——

let selbarSig = "";
function renderSelbar() {
  const bar = $("selbar");
  const n = S.selected.size;
  bar.hidden = n < 2;
  if (n < 2) return;
  const styles = styleNodes();
  const signature = JSON.stringify([n, S.view.tts.enabled, styles.map((s) => [s.id, s.name])]);
  if (signature === selbarSig) return;
  selbarSig = signature;
  bar.replaceChildren(h("strong", {}, `已选 ${n} 句`), action("new-style", "新建风格节点"),
    ...(styles.length ? [h("select", { "data-act": "link-style", "aria-label": "连到已有风格节点" },
      new Option("连到风格节点…", ""), ...styles.map((s) => new Option(s.name, s.id)))] : []),
    action("synth-selected", "合成选中的", "ghost", { disabled: !S.view.tts.enabled }),
    action("clear-selected", "清掉覆盖项", "ghost"), action("lock-selected", "锁定", "ghost"),
    action("unlock-selected", "解锁", "ghost"), action("deselect", "取消选择", "link"));
}

function setSelection(pids, focusPid = null) {
  const previous = S.selected;
  S.selected = new Set(pids);
  if (!S.selected.size) S.anchor = null;
  if (focusPid) S.focus = { kind: "line", id: focusPid };
  const nextFocus = S.focus?.kind === "line" ? S.focus.id : null;
  const changed = new Set([focusedLine, nextFocus]);
  for (const pid of previous) if (!S.selected.has(pid)) changed.add(pid);
  for (const pid of S.selected) if (!previous.has(pid)) changed.add(pid);
  patchLayer.patchLines(S, changed);
  focusedLine = nextFocus;
  renderLayerFocus();
  renderSelbar();
  renderInspector();
}

function clickLine(pid, e) {
  if (e.shiftKey && S.anchor && S.lines.has(S.anchor)) {
    const a = S.order.indexOf(S.anchor);
    const b = S.order.indexOf(pid);
    setSelection(S.order.slice(Math.min(a, b), Math.max(a, b) + 1), pid);
    return;
  }
  if (e.metaKey || e.ctrlKey) {
    const next = new Set(S.selected);
    if (next.has(pid)) next.delete(pid);
    else next.add(pid);
    S.anchor = pid;
    setSelection(next, pid);
    return;
  }
  S.anchor = pid;
  setSelection([pid], pid);
}

function renderLayerFocus() {
  for (const el of $("layer").querySelectorAll(".node")) {
    const focused = S.focus?.kind === "node" && S.focus.id === el.dataset.node;
    el.classList.toggle("focused", focused);
    el.querySelector(".node-select").setAttribute("aria-pressed", String(focused));
  }
  updateEdgeFocus();
}

function focusOn(kind, id) {
  S.focus = { kind, id };
  if (kind !== "line") {
    setSelection([]);
  } else {
    renderLayerFocus();
    renderInspector(true);
  }
}

// —— 存画布 ——

/** 只挪了位置、视口:防抖存,不重算;structural=false 时只存视口,不覆写他人的节点和连线 */
function saveCanvasSoon({ structural = false } = {}) {
  if (structural) canvasStructDirtyRev += 1;
  else canvasViewportDirtyRev += 1;
  clearTimeout(S.saveTimer);
  S.saveTimer = setTimeout(() => saveCanvas().catch(fail), 800);
}

/** 节点参数、连线变了:马上存,再拉一遍(生效设置和状态跟着变) */
async function saveCanvas({ reload = false, keepalive = false } = {}) {
  if (!S.id || !S.canvas || !authToken) return;
  clearTimeout(S.saveTimer);
  S.saveTimer = 0;
  if (reload) canvasStructDirtyRev += 1; // 连线和参数改动直接保存，也可能在请求途中离开页面。
  const targetStructRev = canvasStructDirtyRev;
  const targetViewportRev = canvasViewportDirtyRev;
  const viewportOnly = targetStructRev <= canvasStructSavedRev;
  if (viewportOnly && targetViewportRev <= canvasViewportSavedRev && !reload) return;
  const canvas = S.canvas;
  const snapshot = viewportOnly ? { viewport: { ...canvas.viewport } } : structuredClone(canvas);
  const writeSeq = ++canvasWriteSeq;
  const projectPath = `/${encodeURIComponent(S.id)}/canvas`;
  const write = () => {
    if (canvas !== S.canvas || (pageSuspended && !keepalive)) return;
    const payload = viewportOnly
      ? { canvas: snapshot, viewportOnly: true, clientSession: canvasClientSession, clientSeq: writeSeq }
      : { canvas: snapshot, baseRevision: savedCanvasRevision, clientSession: canvasClientSession, clientSeq: writeSeq };
    const useKeepalive = keepalive && new Blob([JSON.stringify(payload)]).size <= 60_000;
    return req(projectPath, { method: "PUT", body: payload, keepalive: useKeepalive });
  };
  const saved = pendingCanvasSave && !keepalive ? pendingCanvasSave.catch(() => {}).then(write) : write();
  pendingCanvasSave = saved;
  let response;
  try {
    response = await saved;
  } catch (error) {
    if (!viewportOnly && canvas === S.canvas && targetStructRev === canvasStructDirtyRev) {
      canvasProblem = error.status === 409 ? "画布版本冲突，已保留本地修改，尚未保存。" : `画布未保存，已保留修改。${error.message}`;
      render();
    }
    throw error;
  } finally {
    if (pendingCanvasSave === saved) pendingCanvasSave = null;
  }
  if (!response || response.stale || canvas !== S.canvas || (pageSuspended && !keepalive)) return;
  if (!viewportOnly && targetStructRev >= canvasStructSavedRev) {
    canvasStructSavedRev = targetStructRev;
    savedCanvasRevision = response.revision ?? savedCanvasRevision;
    canvasProblem = "";
    renderNotice();
  }
  if (targetViewportRev >= canvasViewportSavedRev) {
    canvasViewportSavedRev = targetViewportRev;
  }
  if (reload) await refresh();
}

function linkLines(nodeId, pids) {
  const have = new Set(S.canvas.edges.filter((e) => e.from === nodeId && e.to.kind === "line").map((e) => e.to.pid));
  const additions = Array.from(new Set(pids)).filter((pid) => !have.has(pid));
  checkEdges(additions.length);
  for (const pid of additions) S.canvas.edges.push({ id: randomId("e"), from: nodeId, to: { kind: "line", pid } });
}

function checkEdges(count) {
  if (S.canvas.edges.length + count > MAX_EDGES) throw new Error(`画布最多 ${MAX_EDGES} 条连线，请减少选择或先断开部分连线`);
}

function newStyleNode(pids) {
  if (S.canvas.nodes.length >= MAX_NODES) throw new Error(`画布最多 ${MAX_NODES} 个节点`);
  checkEdges(pids.length);
  const targets = new Set(pids);
  const first = S.lines.get(S.order.find((p) => targets.has(p)));
  const scenePos = S.canvas.scenes[first?.sceneId] ?? { x: SCENE_X0, y: 60 };
  const card = first && patchLayer.lineElement(first.pid);
  const x = scenePos.x - NODE_LANE + 40;
  let y = card ? worldRect(card).y : scenePos.y;
  // 这条道上同一高度已有节点:往下错开
  while (S.canvas.nodes.some((n) => Math.abs(n.x - x) < 200 && Math.abs(n.y - y) < 110)) y += 120;
  const node = { id: randomId("s"), type: "style", x, y, name: `风格 ${styleNodes().length + 1}`, params: {} };
  S.canvas.nodes.push(node);
  linkLines(node.id, pids);
  return node;
}

// —— 播放 ——

let previewRequest;
let previewAudio;
let previewUrl;

function stopPreview() {
  previewRequest?.abort();
  previewRequest = null;
  previewAudio?.pause();
  previewAudio = null;
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
}

async function previewVoice(voice, _kind, setStatus) {
  stopPlayer();
  stopPreview();
  const request = new AbortController();
  previewRequest = request;
  setStatus(`正在合成「${voice.name}」的试读…`);
  try {
    const res = await fetch("/api/admin/tts/preview", {
      method: "POST", headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ voiceId: voice.voiceId }), signal: request.signal,
    });
    if (request.signal.aborted) return;
    if (res.status === 401 || res.status === 403) return enterGate("管理员会话已失效，请重新登录。");
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    const blob = await res.blob();
    if (request.signal.aborted) return;
    previewUrl = URL.createObjectURL(blob);
    previewAudio = new Audio(previewUrl);
    await previewAudio.play();
    if (!request.signal.aborted) setStatus(`正在播放「${voice.name}」的试读`, true);
  } catch (error) {
    if (!request.signal.aborted) {
      stopPreview();
      setStatus(error.message, false);
    }
  }
}

function releaseTake(takeId) {
  if (S.player?.takeId === takeId) stopPlayer();
  const cached = S.takeUrls.get(takeId);
  if (!cached) return;
  URL.revokeObjectURL(cached.url);
  S.audioBytes -= cached.size;
  S.takeUrls.delete(takeId);
}

let refreshSequence = 0;
let playbackSequence = 0;
function cleanupStudio({ flushCanvas = false } = {}) {
  if (
    flushCanvas &&
    (canvasStructDirtyRev > canvasStructSavedRev || canvasViewportDirtyRev > canvasViewportSavedRev) &&
    S.id && S.canvas && authToken
  ) {
    void saveCanvas({ keepalive: true }).catch(() => {});
  }
  resetGestures();
  pendingCanvasSave = null;
  S.pollFailures = 0;
  ++refreshSequence;
  clearTimeout(S.pollTimer);
  clearTimeout(S.saveTimer);
  S.pollTimer = S.saveTimer = 0;
  cancelAnimationFrame(edgeFrame);
  edgeFrame = 0;
  pendingDirtyEdgeEl = null;
  pendingFullEdgeRedraw = false;
  for (const controller of downloadControllers) controller.abort();
  downloadControllers.clear();
  stopPreview();
  stopPlayer();
  for (const id of S.takeUrls.keys()) releaseTake(id);
}
function enterGate(message = "需要管理员账号才能打开制作台。请先到书架或管理后台登录。") {
  cleanupStudio({ flushCanvas: false });
  patchLayer.reset();
  clearEdgeIndex();
  canvasStructDirtyRev = canvasStructSavedRev = 0;
  canvasViewportDirtyRev = canvasViewportSavedRev = 0;
  lineDrafts.clear();
  S.savingLines.clear();
  authToken = "";
  S.id = "";
  S.view = S.canvas = S.focus = S.anchor = null;
  S.selected.clear();
  S.lines.clear();
  S.order = [];
  S.busy.clear();
  S.roleColors.clear();
  for (const id of ["project-list", "layer", "inspector", "edges", "candidate-list", "roles-form",
    "export-summary", "export-error", "tb-title", "tb-stats", "notice", "selbar"]) {
    $(id)?.replaceChildren();
  }
  for (const dialog of document.querySelectorAll("dialog[open]")) closeModal(dialog);
  $("home").hidden = $("studio").hidden = true;
  document.title = "有声剧制作台 - 走本记";
  $("gate-msg").textContent = message;
  $("gate").hidden = false;
}

function checkStoredSession() {
  if (authToken && !getAnyTokens().includes(authToken)) {
    enterGate("当前账号已在其他标签页退出登录，请重新登录。");
  }
}
window.addEventListener("storage", (event) => {
  if (isSessionStorageKey(event.key)) checkStoredSession();
});

let pageSuspended = false;
addEventListener("pagehide", () => {
  pageSuspended = true;
  cleanupStudio({ flushCanvas: true });
});
addEventListener("pageshow", (event) => {
  pageSuspended = false;
  if (event.persisted) checkStoredSession();
  if (event.persisted && S.id) refresh().catch(fail);
});

function trimAudioCache() {
  for (const id of S.takeUrls.keys()) {
    if (S.takeUrls.size <= 60 && S.audioBytes <= MAX_AUDIO_BYTES) break;
    if (id !== S.player?.takeId) releaseTake(id);
  }
}

async function takeUrl(takeId, sequence) {
  const cached = S.takeUrls.get(takeId);
  if (cached) {
    S.takeUrls.delete(takeId);
    S.takeUrls.set(takeId, cached);
    return cached.url;
  }
  const controller = new AbortController();
  S.player.controller = controller;
  const res = await lineReq(`/takes/${encodeURIComponent(takeId)}`, { raw: true, signal: controller.signal });
  const blob = await res.blob();
  if (sequence !== playbackSequence || controller.signal.aborted) return null;
  const url = URL.createObjectURL(blob);
  S.takeUrls.set(takeId, { url, size: blob.size });
  S.audioBytes += blob.size;
  trimAudioCache();
  return url;
}

function stopPlayer() {
  ++playbackSequence;
  const p = S.player;
  S.player = null;
  S.chainToken = null;
  if (p) {
    p.controller?.abort();
    p.cancel?.();
    p.audio?.pause();
    clearTimeout(p.timer);
    p.wake?.();
  }
  trimAudioCache();
  refreshPlayMarks();
}

function refreshPlayMarks() {
  const next = S.player?.pid ?? null;
  patchLayer.patchLines(S, [playingLine, next]);
  playingLine = next;
  for (const li of $("inspector").querySelectorAll(".take")) {
    setPlayButton(li.querySelector(".play"), S.player?.takeId === li.dataset.take, `版本 ${li.querySelector("strong").textContent}`);
  }
  $("tb-play").textContent = S.player?.chain ? "停止连播" : "从这句起连播";
}

/** 音量:HTML 音频只能调小;调大的在导出时才生效 */
const gainOf = (db) => Math.min(1, 10 ** ((db ?? 0) / 20));

async function playTake(takeId, volumeDb = 0) {
  const sequence = playbackSequence;
  const url = await takeUrl(takeId, sequence);
  if (!url || sequence !== playbackSequence) return "stopped";
  const audio = new Audio(url);
  audio.volume = gainOf(volumeDb);
  const player = S.player;
  player.audio = audio;
  refreshPlayMarks();
  const result = await new Promise((resolve) => {
    const finish = (reason) => {
      audio.onended = audio.onpause = audio.onerror = null;
      player.cancel = null;
      resolve(reason);
    };
    player.cancel = () => finish("stopped");
    audio.onended = () => finish("ended");
    audio.onpause = () => finish(audio.error ? "error" : audio.ended ? "ended" : "stopped");
    audio.onerror = () => finish("error");
    audio.play().catch(() => finish("error"));
  });
  if (sequence !== playbackSequence) return "stopped";
  if (result === "error") {
    releaseTake(takeId);
    fail("音频解码或播放失败，请重试。若仍失败，请切换版本或重新合成。");
  }
  return result;
}

async function playOne(pid, takeId) {
  const same = S.player?.takeId === takeId;
  stopPlayer();
  if (same) return;
  S.player = { pid, takeId };
  const sequence = playbackSequence;
  try {
    await playTake(takeId);
    if (sequence === playbackSequence) stopPlayer();
  } catch (error) {
    if (sequence !== playbackSequence) return;
    stopPlayer();
    fail(error);
  }
}

/** 从这句起连播:按导出时的停顿和音量接着放选中版本,没版本的句子跳过 */
async function playChain(fromPid) {
  stopPlayer();
  const start = Math.max(0, S.order.indexOf(fromPid));
  const slice = S.order.slice(start);
  if (!slice.some((pid) => S.lines.get(pid)?.selected)) {
    toast("后面没有已合成的句子，请先合成再连播");
    return;
  }
  const token = {};
  S.chainToken = token;
  // 从卡片 / 检查器单独听一句时会 stopPlayer,连播随之结束
  for (const pid of slice) {
    if (S.chainToken !== token) return;
    const line = S.lines.get(pid);
    if (!line?.selected) continue;
    S.player = { pid, takeId: line.selected, audio: null, chain: true, timer: 0 };
    trimAudioCache();
    refreshPlayMarks();
    revealCard(patchLayer.lineElement(pid));
    await new Promise((resolve) => {
      S.player.wake = resolve;
      S.player.timer = setTimeout(resolve, pid === S.order[start] ? 0 : line.pauseMs);
    });
    if (S.chainToken !== token || !S.player) return;
    try {
      const result = await playTake(S.player.takeId, line.effective?.volumeDb ?? line.overrides.volumeDb);
      if (result !== "ended") break;
    } catch (error) {
      if (S.chainToken === token) fail(error);
      break;
    }
  }
  if (S.chainToken === token) stopPlayer();
}

/** 连播时画布跟着走:卡片不在视口里就挪过去 */
function revealCard(card) {
  if (!card) return;
  const box = $("viewport").getBoundingClientRect();
  const r = card.getBoundingClientRect();
  if (r.top >= box.top && r.bottom <= box.bottom && r.left >= box.left && r.right <= box.right) return;
  vp().x += box.left + box.width / 2 - (r.left + r.width / 2);
  vp().y += box.top + box.height / 2 - (r.top + r.height / 2);
  applyViewport();
}

async function download(eid, kind) {
  const token = authToken;
  const projectId = S.id;
  if (!token || !projectId) return;
  const controller = new AbortController();
  downloadControllers.add(controller);
  try {
    const res = await req(`/${encodeURIComponent(projectId)}/exports/${encodeURIComponent(eid)}/${encodeURIComponent(kind)}`, {
      raw: true,
      signal: controller.signal,
    });
    const name = /filename\*=UTF-8''([^;]+)/.exec(res.headers.get("content-disposition") ?? "")?.[1];
    const blob = await res.blob();
    if (controller.signal.aborted || authToken !== token || S.id !== projectId) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name ? decodeURIComponent(name) : `${projectId}.${kind === "srt" ? "srt" : "mp3"}`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError") return;
    fail(error);
  } finally {
    downloadControllers.delete(controller);
  }
}

// —— 平移、缩放、拖动 ——

function zoomAt(clientX, clientY, factor) {
  const box = $("viewport").getBoundingClientRect();
  const v = vp();
  const zoom = Math.min(4, Math.max(0.1, v.zoom * factor));
  const px = clientX - box.left;
  const py = clientY - box.top;
  v.x = px - (px - v.x) * zoom / v.zoom;
  v.y = py - (py - v.y) * zoom / v.zoom;
  v.zoom = zoom;
  applyViewport();
  saveCanvasSoon();
}

function zoomCenter(factor) {
  const box = $("viewport").getBoundingClientRect();
  zoomAt(box.left + box.width / 2, box.top + box.height / 2, factor);
}

function fit() {
  const items = [...$("layer").children];
  if (!items.length) return;
  const rects = items.map((el) => ({ x: el.offsetLeft, y: el.offsetTop, r: el.offsetLeft + el.offsetWidth, b: el.offsetTop + el.offsetHeight }));
  const minX = Math.min(...rects.map((r) => r.x));
  const minY = Math.min(...rects.map((r) => r.y));
  const w = Math.max(...rects.map((r) => r.r)) - minX;
  const h = Math.max(...rects.map((r) => r.b)) - minY;
  const box = $("viewport").getBoundingClientRect();
  // 场次框很长时按宽度适应,不缩到看不清字
  const zoom = Math.min(1, Math.max(0.2, Math.min((box.width - 60) / w, (box.height - 60) / Math.min(h, box.height * 2))));
  const v = vp();
  v.zoom = zoom;
  // 放得下就居中;放不下从第一场开始看
  v.x = (w * zoom <= box.width - 60 ? (box.width - w * zoom) / 2 : 30) - minX * zoom;
  v.y = 30 - minY * zoom;
  applyViewport();
  saveCanvasSoon();
}

const pointers = new Map();
let pinch = null;
let ignoreClick = false;

function resetGestures() {
  if (drag?.el) drag.el.style.transform = "";
  drag = null;
  pinch = null;
  pointers.clear();
  ignoreClick = false;
  $("viewport").classList.remove("panning");
}

function capturePointer(target, id) {
  try { target.setPointerCapture(id); } catch { /* 指针可能已经释放。 */ }
}

function bindCanvas() {
  const viewport = $("viewport");

  viewport.addEventListener("wheel", (e) => {
    if (!S.canvas) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const dy = Math.max(-400, Math.min(400, e.deltaY * unit));
    if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, Math.exp(-Math.max(-60, Math.min(60, dy)) * 0.01));
    else {
      vp().x -= e.deltaX * unit;
      vp().y -= dy;
      applyViewport();
      saveCanvasSoon();
    }
  }, { passive: false });

  $("layer").addEventListener("focusin", (e) => {
    if (S.canvas && e.target instanceof Element && e.target.matches(":focus-visible")) revealCard(e.target);
  });
  function touchGeometry() {
    const [a, b] = pointers.values();
    const box = viewport.getBoundingClientRect();
    return { x: (a.x + b.x) / 2 - box.left, y: (a.y + b.y) / 2 - box.top,
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  }

  viewport.addEventListener("keydown", (e) => {
    if (!S.canvas || e.ctrlKey || e.metaKey || e.target.closest("input, textarea, select")) return;
    const step = e.shiftKey ? 160 : 48;
    const v = vp();
    switch (e.key) {
      case "ArrowRight": v.x += step; break;
      case "ArrowLeft": v.x -= step; break;
      case "ArrowDown": v.y += step; break;
      case "ArrowUp": v.y -= step; break;
      case "+": case "=": e.preventDefault(); return zoomCenter(1.2);
      case "-": case "_": e.preventDefault(); return zoomCenter(1 / 1.2);
      case "0": e.preventDefault(); return fit();
      default: return;
    }
    e.preventDefault();
    applyViewport();
    saveCanvasSoon();
  });

  viewport.addEventListener("pointerdown", (e) => {
    if (!S.canvas || e.button !== 0 || e.target.closest(".selbar")) return;
    ignoreClick = false;
    if (e.pointerType === "touch") {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size >= 2) {
        if (pointers.size === 2) {
          pinch = { start: touchGeometry(), view: { ...vp() } };
          viewport.classList.remove("panning");
          if (drag?.el) {
            drag.el.style.transform = "";
            drawEdges();
          }
          drag = null;
        }
        for (const id of pointers.keys()) capturePointer(viewport, id);
        ignoreClick = true;
        return;
      }
    }
    const touchCard = e.pointerType === "touch" && e.target.closest(".scene, .node");
    const control = e.target.closest("button:not(.node-select), select, input, textarea");
    if (control && !touchCard) return;
    const handle = !control && e.target.closest("[data-drag]");
    if (handle) {
      const el = handle.closest(".scene, .node");
      const pos = el.dataset.scene ? S.canvas.scenes[el.dataset.scene] : S.canvas.nodes.find((n) => n.id === el.dataset.node);
      drag = { kind: "move", el, pos, ox: pos.x, oy: pos.y };
    } else if (!touchCard && e.target.closest(".line, .node, .edge-hit")) return;
    else {
      drag = { kind: "pan", ox: vp().x, oy: vp().y };
      viewport.classList.add("panning");
    }
    Object.assign(drag, { id: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false });
    // Capture on the original control so a stationary node-header click reaches its button.
    capturePointer(e.target, e.pointerId);
  });
  viewport.addEventListener("pointermove", (e) => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch) {
      const now = touchGeometry();
      const { start, view } = pinch;
      const zoom = Math.min(4, Math.max(0.1, view.zoom * now.distance / start.distance));
      Object.assign(vp(), { zoom,
        x: now.x - (start.x - view.x) * zoom / view.zoom,
        y: now.y - (start.y - view.y) * zoom / view.zoom });
      applyViewport();
      return;
    }
    if (drag?.id !== e.pointerId) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) <= (e.pointerType === "touch" ? 8 : 3)) return;
    drag.moved = true;
    if (drag.kind === "pan") {
      vp().x = drag.ox + dx;
      vp().y = drag.oy + dy;
      applyViewport();
    } else {
      drag.dx = Math.round(dx / vp().zoom);
      drag.dy = Math.round(dy / vp().zoom);
      drag.el.style.transform = `translate(${drag.dx}px, ${drag.dy}px)`;
      drawEdges({ dirtyEl: drag.el });
    }
  });
  const end = (e) => {
    pointers.delete(e.pointerId);
    if (pinch) {
      if (pointers.size >= 2) pinch = { start: touchGeometry(), view: { ...vp() } };
      else {
        pinch = null;
        saveCanvasSoon();
      }
      return;
    }
    if (drag?.id !== e.pointerId) return;
    viewport.classList.remove("panning");
    if (drag.moved) {
      ignoreClick = true;
      if (drag.kind === "move") {
        if (e.type === "pointerup") {
          drag.pos.x = drag.ox + drag.dx;
          drag.pos.y = drag.oy + drag.dy;
          drag.el.style.left = drag.pos.x + "px";
          drag.el.style.top = drag.pos.y + "px";
        }
        drag.el.style.transform = "";
        drawEdges();
        saveCanvasSoon({ structural: true });
      } else {
        saveCanvasSoon();
      }
    } else if (drag.kind === "pan" && e.type === "pointerup" && !e.target.closest(".scene, .node")) {
      S.focus = null;
      setSelection([]);
    }
    drag = null;
  };
  viewport.addEventListener("pointerup", end);
  viewport.addEventListener("pointercancel", end);

  viewport.addEventListener("click", handle(async (e) => {
    if ((ignoreClick && e.detail > 0) || e.target.closest(".selbar")) return;
    const act = e.target.closest("[data-act]");
    const card = e.target.closest(".line");
    if (act && card && act.dataset.act === "play") {
      const line = S.lines.get(card.dataset.pid);
      if (S.player?.pid === card.dataset.pid) stopPlayer();
      else if (line?.selected) await playOne(line.pid, line.selected);
      return;
    }
    if (act && !card) return onAction(act);
    if (card) return clickLine(card.dataset.pid, e);
    const nodeEl = e.target.closest(".node");
    if (nodeEl) return focusOn("node", nodeEl.dataset.node);
    const hit = e.target.closest(".edge-hit");
    if (hit) return focusOn("edge", hit.dataset.edge);
  }));
}

// —— 动作 ——

const lineReq = (path, opts) => req(`/${encodeURIComponent(S.id)}${path}`, opts);

async function onAction(el) {
  const act = el.dataset.act;
  try {
    switch (act) {
      case "synth-scene": {
        const id = el.closest(".scene").dataset.scene;
        await synthesize(S.view.lines.filter((l) => l.sceneId === id).map((l) => l.pid));
        break;
      }
      case "collapse": {
        const id = el.closest(".scene").dataset.scene;
        const pos = S.canvas.scenes[id];
        pos.collapsed = !pos.collapsed;
        if (!pos.collapsed) delete pos.collapsed;
        renderLayer();
        drawEdges();
        saveCanvasSoon({ structural: true });
        break;
      }
      case "export":
        openExport();
        break;
      case "new-style": {
        const node = newStyleNode([...S.selected]);
        await saveCanvas({ reload: true });
        focusOn("node", node.id);
        break;
      }
      case "link-style":
        if (!el.value) return;
        const nodeId = el.value;
        el.value = "";
        linkLines(nodeId, [...S.selected]);
        await saveCanvas({ reload: true });
        toast(`已连到「${S.canvas.nodes.find((n) => n.id === nodeId)?.name}」`);
        break;
      case "synth-selected":
        await synthesize([...S.selected]);
        break;
      case "clear-selected":
      case "lock-selected":
      case "unlock-selected": {
        const pids = [...S.selected];
        const patch = act === "clear-selected" ? { clear: true } : { locked: act === "lock-selected" };
        await changeLines(pids, patch);
        break;
      }
      case "deselect":
        setSelection([]);
        break;
      default:
        return;
    }
  } catch (error) {
    fail(error);
  }
}

function checkBatch(pids) {
  if (pids && (!pids.length || pids.length > MAX_BATCH_PIDS)) {
    throw new Error(`一次只能指定 1 至 ${MAX_BATCH_PIDS} 句，请重新选择`);
  }
}

function trackLineWrite(pids, write) {
  let pending;
  const releaseSaving = () => {
    for (const pid of pids) {
      if (S.savingLines.get(pid) === pending) S.savingLines.delete(pid);
    }
  };
  pending = Promise.resolve().then(() => write(releaseSaving)).finally(() => {
    releaseSaving();
    if (S.focus?.kind === "line" && pids.includes(S.focus.id) && S.view) {
      const panel = $("inspector").querySelector(".insp");
      const save = panel?.querySelector('[data-act="save-line"]');
      if (save) {
        save.disabled = Boolean(S.lines.get(S.focus.id)?.locked);
        save.textContent = "保存修改";
      }
      syncDraftBadge(panel, S.focus.id);
    }
  });
  for (const pid of pids) S.savingLines.set(pid, pending);
  return pending;
}

async function waitForLines(pids) {
  const pending = new Set(pids.map((pid) => S.savingLines.get(pid)).filter(Boolean));
  const results = await Promise.all(pending);
  if (results.includes(false) || pids.some((pid) => S.savingLines.has(pid))) {
    throw new Error("有台词尚未保存成功，请检查后重试");
  }
}

function confirmedLines(result) {
  if (!Array.isArray(result?.lines) || !Array.isArray(result.skipped)) throw new Error("未收到逐句保存确认，请刷新核对");
  const skipped = new Set(result.skipped);
  return new Set(result.lines.map((line) => line.pid).filter((pid) => !skipped.has(pid)));
}

async function changeLines(pids, patch) {
  checkBatch(pids);
  await waitForLines(pids);
  const discard = patch.clear || patch.locked;
  const drafts = pids.filter((pid) => lineDrafts.has(pid));
  if (discard && drafts.length && (patch.locked || pids.length > 1)) {
    const label = patch.locked ? "锁定" : "清除";
    if (!await askConfirm({
      title: `${drafts.length} 句有未保存的修改`, body: `${label}成功后会放弃这些草稿，取消可先保存。`,
      confirmLabel: `放弃并${label}`, danger: true,
    })) return false;
  }
  const revisions = new Map(pids.map((pid) => [pid, lineDrafts.get(pid)?.rev]));
  return trackLineWrite(pids, async () => {
    const result = await lineReq("/lines", { method: "PATCH", body: { pids, ...patch } });
    const confirmed = confirmedLines(result);
    if (discard) {
      for (const pid of pids) {
        if (confirmed.has(pid) && revisions.get(pid) === lineDrafts.get(pid)?.rev) lineDrafts.delete(pid);
      }
    }
    const skipped = pids.filter((pid) => !confirmed.has(pid)).length;
    if (skipped) toast(`${skipped} 句锁定或未确认，已保留草稿`);
    const refreshed = await refresh();
    if (refreshed && S.focus?.kind === "line" && confirmed.has(S.focus.id)) renderInspector(true);
    return refreshed && !skipped;
  });
}

async function prepareSynthesis(targets) {
  await waitForLines(targets);
  const drafts = targets.filter((pid) => lineDrafts.has(pid));
  if (drafts.length) {
    if (!await askConfirm({
      title: `有 ${drafts.length} 句尚未保存`, body: "合成会使用已保存的台词和设置。取消可继续编辑。",
      confirmLabel: "先保存再合成",
    })) return false;
    const savedAll = await trackLineWrite(drafts, async (releaseSaving) => {
      const savedRevs = new Map();
      const reconcileSaved = () => {
        for (const [pid, rev] of savedRevs) {
          if ((lineDrafts.get(pid)?.rev ?? 0) === rev) lineDrafts.delete(pid);
          else reconcileLineDraft(pid, S.lines.get(pid));
        }
        if (S.focus?.kind === "line" && savedRevs.has(S.focus.id) && !lineDrafts.has(S.focus.id)) renderInspector(true);
      };
      for (const pid of drafts) {
        const rev = lineDrafts.get(pid)?.rev ?? 0;
        let ok = false;
        try {
          ok = await writeLine(pid, { silent: true, deferRefresh: true });
        } catch (err) {
          if (savedRevs.size) {
            await refresh().catch(() => {});
            releaseSaving();
            reconcileSaved();
          }
          throw err;
        }
        if (!ok) {
          await refresh();
          releaseSaving();
          reconcileSaved();
          return false;
        }
        savedRevs.set(pid, rev);
      }
      if (!await refresh()) return false;
      releaseSaving();
      reconcileSaved();
      return true;
    });
    if (!savedAll) return false;
  }
  if (pendingCanvasSave) await pendingCanvasSave;
  if (canvasStructDirtyRev > canvasStructSavedRev) await saveCanvas();
  if (targets.some((pid) => lineDrafts.has(pid) || S.savingLines.has(pid)) ||
    canvasStructDirtyRev > canvasStructSavedRev || pendingSource || roleProblem) {
    throw new Error("仍有未保存的修改，已中止合成，请检查后重试");
  }
  return true;
}

async function synthesize(pids) {
  if (synthBusy) return;
  checkBatch(pids);
  synthBusy = true;
  renderToolbar();
  try {
    if (!await prepareSynthesis(pids ?? S.order)) return;
    let result;
    try {
      result = await lineReq("/synthesize", { method: "POST", body: pids ? { pids } : {} });
    } catch (error) {
      if (error.status !== 409) throw error;
      toast(`合成任务冲突，未启动新任务。${error.message}`, 6000, "alert");
      await refresh();
      return;
    }
    if (!result.job) throw new Error("未收到合成任务状态，请刷新核对");
    S.view.job = result.job;
    if (result.reused) toast("相同范围的合成任务已在运行，已复用现有任务");
    else if (result.started) toast(pids ? `开始合成 ${pids.length} 句` : "开始全本合成，未修改的句子直接复用");
    else toast("没有启动新任务，已同步现有任务状态");
    render();
    schedulePoll();
    if (jobActive(result.job)) await refresh();
    else await refreshTerminal();
  } finally {
    synthBusy = false;
    if (S.view) renderToolbar();
  }
}

function saveLine(pid, options) {
  return S.savingLines.get(pid) ?? trackLineWrite([pid], (releaseSaving) => writeLine(pid, { ...options, releaseSaving }));
}

async function writeLine(pid, { silent = false, deferRefresh = false, releaseSaving = null } = {}) {
  const panel = $("inspector").querySelector(`.insp[data-pid="${CSS.escape(pid)}"]`);
  const line = S.lines.get(pid);
  const draft = lineDrafts.get(pid);
  if (!line || (!panel && !draft) || line.locked) {
    fail("这句已锁定或不可编辑，草稿仍保留，请检查后重试");
    return false;
  }
  // 只收集用户实际改过的字段,避免轮询拉到他人改动后被旧表单里的未动字段覆盖
  const editedFields = new Set(lineDrafts.get(pid)?.fields ?? []);
  for (const control of panel?.querySelectorAll("[data-field]") ?? []) {
    const name = control.dataset.field;
    if (LINE_DRAFT_FIELDS.includes(name) && fieldControlDirty(control)) editedFields.add(name);
  }
  if (editedFields.has("pauseMs")) {
    const pause = panel?.querySelector('[data-field="pauseMs"]');
    if (pause && !pause.reportValidity()) return false;
    const ms = Number(pause?.value ?? draft.values.pauseMs);
    if (!Number.isFinite(ms) || ms < 0 || ms > S.view.tts.maxPauseMs || ms % 50 !== 0) {
      fail(`第 ${line.index} 句停顿无效，请按 50 毫秒的步长修改`);
      return false;
    }
  }
  const e = line.effective;
  const patch = {};
  const val = (field) => panel?.querySelector(`[data-field="${field}"]`)?.value ?? draft.values[field];
  if (editedFields.has("text")) {
    const text = val("text").trim();
    if (text !== (line.overrides.text ?? line.text)) patch.text = text === line.text || !text ? null : text;
  }
  for (const field of ["voice", "phrasing"]) {
    if (!editedFields.has(field)) continue;
    const v = val(field).trim();
    if (v !== (e?.[field] ?? line.overrides[field] ?? "")) patch[field] = v || null;
  }
  for (const field of ["voiceId", "energy"]) {
    if (!editedFields.has(field)) continue;
    const v = val(field);
    if (v !== String(line.overrides[field] ?? "")) patch[field] = v || null;
  }
  for (const field of ["speed", "volumeDb", "pauseMs"]) {
    if (!editedFields.has(field)) continue;
    const v = val(field);
    if (v !== String(line.overrides[field] ?? "")) patch[field] = v === "" ? null : Number(v);
  }
  if (!Object.keys(patch).length) {
    lineDrafts.delete(pid);
    syncDraftBadge(panel, pid);
    if (!silent) toast("没有改动");
    return true;
  }
  const savedDraftRev = lineDrafts.get(pid)?.rev ?? 0;
  const saveBtn = panel?.querySelector('[data-act="save-line"]');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = "保存中…";
  }
  const res = await lineReq("/lines", { method: "PATCH", body: { pids: [pid], overrides: patch } });
  if (!confirmedLines(res).has(pid)) {
    toast("这句已锁定或未确认，修改未保存，请检查后重试", 5000, "alert");
    if (!deferRefresh) await refresh();
    return false;
  }
  if (deferRefresh) return true;
  if (!await refresh()) return false;
  releaseSaving?.();
  if ((lineDrafts.get(pid)?.rev ?? 0) === savedDraftRev) lineDrafts.delete(pid);
  else reconcileLineDraft(pid, S.lines.get(pid));
  if (S.focus?.kind === "line" && S.focus.id === pid && !lineDrafts.has(pid)) renderInspector(true);
  const now = S.lines.get(pid);
  if (now && !silent) toast(now.status === "stale" ? "已保存:这句要重新合成(点「重生成」)" : "已保存");
  return true;
}

async function regenerate(pid, count) {
  if (S.busy.has(pid)) return;
  S.busy.add(pid);
  renderInspector();
  let needsRefresh = false;
  try {
    await waitForLines([pid]);
    const panel = $("inspector").querySelector(`.insp[data-pid="${CSS.escape(pid)}"]`);
    if (lineDrafts.has(pid) || (panel && inspectorDirty(panel))) {
      const ok = await saveLine(pid, { silent: true });
      if (!ok) return;
    }
    if (pendingCanvasSave) await pendingCanvasSave;
    if (canvasStructDirtyRev > canvasStructSavedRev) await saveCanvas();
    if (lineDrafts.has(pid) || S.savingLines.has(pid) ||
      canvasStructDirtyRev > canvasStructSavedRev || pendingSource || roleProblem) {
      throw new Error("仍有未保存的修改，已中止重生成，请检查后重试");
    }
    needsRefresh = true;
    const result = await lineReq(`/lines/${encodeURIComponent(pid)}/takes`, { method: "POST", body: { count } });
    toast(`新合成了 ${result.added.length} 个版本`);
  } finally {
    S.busy.delete(pid);
    if (needsRefresh) await refresh();
    else if (S.view) renderInspector();
  }
}

function bindInspector() {
  const el = $("inspector");
  el.addEventListener("click", handle(async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn || btn.tagName === "SELECT") return;
    const pid = btn.closest(".insp")?.dataset.pid;
    const takeId = btn.closest(".take")?.dataset.take;
    try {
      switch (btn.dataset.act) {
        case "save-line":
          return await saveLine(pid);
        case "reset-line":
          if (!await askConfirm({ title: "还原逐句设置", body: "这句将恢复默认设置，已有版本会保留。", confirmLabel: "还原这句", danger: true })) return;
          return await changeLines([pid], { clear: true });
        case "line-new-style": {
          const node = newStyleNode([pid]);
          await saveCanvas({ reload: true });
          focusOn("node", node.id);
          return;
        }
        case "play-take":
          return await playOne(pid, takeId);
        case "select-take":
          await lineReq(`/lines/${encodeURIComponent(pid)}/select`, { method: "POST", body: { takeId } });
          return await refresh();
        case "delete-take":
          if (!await askConfirm({ title: "删除版本", body: "删除后将无法再试听这个版本。", confirmLabel: "删除版本", danger: true })) return;
          if (S.player?.takeId === takeId) stopPlayer();
          await lineReq(`/lines/${encodeURIComponent(pid)}/takes/${encodeURIComponent(takeId)}`, { method: "DELETE" });
          releaseTake(takeId);
          return await refresh();
        case "regen":
          return await regenerate(pid, Number(btn.dataset.count));
        case "export":
          return openExport();
        case "download":
          return await download(btn.dataset.eid, btn.dataset.kind);
        case "unlink": {
          const nodeId = btn.closest(".insp")?.dataset.node;
          S.canvas.edges = S.canvas.edges.filter((x) => x.id !== btn.dataset.edge);
          await saveCanvas({ reload: true });
          if (S.focus?.kind === "node" && S.focus.id === nodeId) renderInspector(true);
          return;
        }
        case "delete-node": {
          const id = btn.closest(".insp").dataset.node;
          if (!await askConfirm({ title: "删除风格节点", body: "相连的句子将恢复原来的设置。", confirmLabel: "删除节点", danger: true })) return;
          S.canvas.nodes = S.canvas.nodes.filter((n) => n.id !== id);
          S.canvas.edges = S.canvas.edges.filter((x) => x.from !== id);
          S.focus = null;
          return await saveCanvas({ reload: true });
        }
        case "select-linked": {
          const id = btn.closest(".insp").dataset.node;
          const pids = new Set();
          for (const edge of S.canvas.edges.filter((x) => x.from === id)) {
            if (edge.to.kind === "line") pids.add(edge.to.pid);
            if (edge.to.kind === "scene") for (const l of S.view.lines) if (l.sceneId === edge.to.id) pids.add(l.pid);
          }
          return setSelection(S.order.filter((p) => pids.has(p)));
        }
      }
    } catch (error) {
      fail(error);
    }
  }));
  el.addEventListener("input", (e) => {
    const t = e.target;
    if (!t.dataset?.field || t.dataset.field === "locked") return;
    const panelEl = t.closest(".insp");
    const pid = panelEl?.dataset.pid;
    if (pid) captureLineDraft(pid, panelEl, t.dataset.field);
  });
  el.addEventListener("keydown", (e) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    if (e.key.toLowerCase() !== "s" && e.key !== "Enter") return;
    const panelEl = e.target.closest?.(".insp[data-pid]");
    if (!panelEl) return;
    const pid = panelEl.dataset.pid;
    if (!pid || S.lines.get(pid)?.locked) return;
    e.preventDefault();
    void saveLine(pid).catch(fail);
  });
  el.addEventListener("change", handle(async (e) => {
    const t = e.target;
    try {
      if (t.dataset.field && t.dataset.field !== "locked") {
        const panelEl = t.closest(".insp");
        const pid = panelEl?.dataset.pid;
        if (pid) captureLineDraft(pid, panelEl, t.dataset.field);
        return;
      }
      if (t.dataset.act === "line-link-style" && t.value) {
        const pid = t.closest(".insp")?.dataset.pid;
        const nodeId = t.value;
        t.value = "";
        if (!pid) return;
        linkLines(nodeId, [pid]);
        await saveCanvas({ reload: true });
        toast(`已连到「${S.canvas.nodes.find((n) => n.id === nodeId)?.name}」`);
        return;
      }
      if (t.dataset.field === "locked") {
        const pid = t.closest(".insp").dataset.pid;
        const locked = t.checked;
        t.disabled = true;
        try {
          if (!await changeLines([pid], { locked })) t.checked = !locked;
        } catch (error) {
          t.checked = !locked;
          throw error;
        } finally {
          t.disabled = false;
        }
        return;
      }
      if (t.dataset.act === "link-scene" && t.value) {
        const id = t.closest(".insp").dataset.node;
        if (!S.canvas.edges.some((x) => x.from === id && x.to.kind === "scene" && x.to.id === t.value)) {
          checkEdges(1);
          S.canvas.edges.push({ id: randomId("e"), from: id, to: { kind: "scene", id: t.value } });
        }
        await saveCanvas({ reload: true });
        if (S.focus?.kind === "node" && S.focus.id === id) renderInspector(true);
        return;
      }
      if (t.dataset.param) {
        const node = S.canvas.nodes.find((n) => n.id === t.closest(".insp").dataset.node);
        const key = t.dataset.param;
        if (key === "pauseScale" && !t.reportValidity()) return;
        if (key === "name") node.name = t.value.trim() || "风格";
        else if (t.value === "") delete node.params[key];
        else node.params[key] = key === "energy" || key === "voiceId" ? t.value : Number(t.value);
        await saveCanvas({ reload: true });
      }
    } catch (error) {
      fail(error);
    }
  }));
}

// —— 工具栏和对话框 ——

let studioExporting = false;

function exportableLineCount() {
  return (S.view?.lines ?? []).filter((l) => l.takes.some((t) => t.id === l.selected)).length;
}

function syncExportDialog() {
  const ready = exportableLineCount() > 0;
  $("confirm-breeze").disabled = studioExporting || !ready;
  $("confirm-author").disabled = studioExporting || !ready;
  $("export-go").disabled = studioExporting || !ready || !($("confirm-breeze").checked && $("confirm-author").checked);
  $("export-go").textContent = studioExporting ? "导出中…" : "导出";
}

function openExport() {
  const dialog = $("export-dialog");
  const lines = S.view.lines;
  const old = lines.filter((l) => l.takes.some((t) => t.id === l.selected && !t.current));
  const failed = old.filter((l) => l.status === "failed").length;
  const exportable = exportableLineCount();
  $("export-summary").textContent = `共 ${lines.length} 句，就绪 ${exportable - old.length} 句，使用旧版本音频 ${old.length} 句（其中合成失败但有旧音频 ${failed} 句），缺失音频 ${lines.length - exportable} 句（跳过）。` +
    (old.length ? "旧音频可能与当前台词不一致，请核对后再导出。" : "");
  $("confirm-breeze").checked = false;
  $("confirm-author").checked = false;
  $("export-error").textContent = exportable === 0 ? "目前还没有已合成的句子，请先点击「全本合成」或单句「重生成」。" : "";
  syncExportDialog();
  openModal(dialog, { focusEl: exportable > 0 ? $("confirm-breeze") : dialog.querySelector("[data-close]") });
}

async function saveSource(source) {
  const baseRevision = S.view.project.rolesRev ?? 0;
  pendingSource = source;
  try {
    const result = await lineReq("", { method: "PATCH", body: { source, baseRevision } });
    pendingSource = null;
    S.view.project.source = source;
    S.view.project.rolesRev = result.revision ?? baseRevision + 1;
  } catch (error) {
    if (S.view) renderNotice();
    if (error.status === 409) throw new Error("说戏来源版本冲突，已保留本地选择，请刷新说戏来源后重试");
    throw error;
  }
}

function bindToolbar() {
  $("tb-source").onchange = handle(async (e) => {
    const select = e.target;
    const source = select.value;
    select.disabled = true;
    try {
      await saveSource(source);
      await refresh();
    } catch (error) {
      fail(error);
    } finally {
      select.disabled = false;
    }
  });
  $("tb-direct").onclick = handle(async () => {
    if (directBusy) return;
    directBusy = true;
    renderDirectButton();
    try {
      if (S.view.project.source !== "director") {
        await saveSource("director");
        toast("说戏改成按朗读导演;想用回标注,在「说戏」里切回去");
      }
      const { direction: d } = await req(`/${encodeURIComponent(S.id)}/direct`, { method: "POST" });
      S.view.direction = d;
      toast(d.done >= d.total ? "说戏已排好"
        : d.running ? "朗读导演开始排说戏:一场约一分钟,排好的句子会自动填上"
          : d.failed ? `有 ${d.failed} 段没排出来:看看后台「AI 模型」里朗读导演用的模型,再点重试` : "说戏还没排完");
      render();
      schedulePoll();
      await refresh();
    } catch (error) {
      fail(error);
    } finally {
      directBusy = false;
      if (S.view) renderDirectButton();
    }
  });
  $("tb-synth").onclick = handle(async () => {
    if (synthBusy) return;
    try {
      const job = S.view.job;
      if (job && (job.running || job.state === "running")) {
        synthBusy = true;
        renderToolbar();
        try {
          const res = await req(`/${encodeURIComponent(S.id)}/pause`, { method: "POST" });
          if (res?.job) S.view.job = res.job;
          render();
          schedulePoll();
          if (jobActive(res?.job)) await refresh();
          else await refreshTerminal();
        } finally {
          synthBusy = false;
          if (S.view) renderToolbar();
        }
      } else await synthesize(null);
    } catch (error) {
      fail(error);
    }
  });
  $("tb-play").onclick = handle(() => {
    if (S.player?.chain) return stopPlayer();
    const from = S.focus?.kind === "line" ? S.focus.id : S.order.find((p) => S.selected.has(p)) ?? S.order[0];
    if (from) return playChain(from);
  });
  $("tb-zoom-in").onclick = () => zoomCenter(1.2);
  $("tb-zoom-out").onclick = () => zoomCenter(1 / 1.2);
  $("tb-fit").onclick = fit;
  $("tb-export").onclick = openExport;
  $("notice").onclick = handle(async (e) => {
    if (e.target.closest("[data-refresh-terminal]")) return refreshTerminal();
    if (e.target.closest("[data-refresh-canvas]")) {
      if (!await askConfirm({ title: "刷新画布", body: "将放弃当前未保存的画布修改，保留逐句草稿。", confirmLabel: "放弃并刷新", danger: true })) return;
      clearTimeout(S.saveTimer);
      return refresh({ discardRevision: canvasStructDirtyRev });
    }
    if (e.target.closest("[data-refresh-source]")) {
      if (!await askConfirm({ title: "刷新说戏来源", body: "将放弃本地选择，重新读取已保存的来源。", confirmLabel: "放弃并刷新" })) return;
      if (await refresh()) {
        pendingSource = null;
        renderToolbar();
        renderNotice();
      }
      return;
    }
    if (!e.target.closest("[data-ack]")) return;
    try {
      await req(`/${encodeURIComponent(S.id)}`, { method: "PATCH", body: { acknowledgeScript: true } });
      await refresh();
    } catch (error) {
      fail(error);
    }
  });

  const exportDialog = $("export-dialog");
  $("confirm-breeze").onchange = syncExportDialog;
  $("confirm-author").onchange = syncExportDialog;
  $("export-go").onclick = handle(async () => {
    if (studioExporting || exportableLineCount() === 0) return;
    studioExporting = true;
    $("export-error").textContent = "";
    syncExportDialog();
    try {
      const { export: record } = await req(`/${encodeURIComponent(S.id)}/export`, {
        method: "POST",
        body: { confirm: { breezeCommercial: $("confirm-breeze").checked, authorGranted: $("confirm-author").checked } },
      });
      closeModal(exportDialog);
      await refresh();
      focusOn("node", outputNode().id);
      toast(`导出好了:${fmtDuration(record.duration)} · ${record.lines} 句${record.missing.length ? `,缺 ${record.missing.length} 句` : ""}`);
    } catch (error) {
      $("export-error").textContent = error.message;
    } finally {
      studioExporting = false;
      syncExportDialog();
    }
  });

  const rolesDialog = $("roles-dialog");
  let rolesRevision;
  function renderRoles() {
    roleProblem = false;
    $("roles-error").hidden = $("roles-refresh").hidden = true;
    rolesRevision = S.view.project.rolesRev ?? 0;
    const roles = S.view.project.roles;
    const used = [...new Set(S.view.lines.map((l) => l.role))];
    $("roles-form").replaceChildren(...used.map((name) => {
      const voice = h("select", { "data-k": "voiceId", "aria-label": name + " 的声音" },
        ...choices(voiceList(), roles[name]?.voiceId, { follow: "默认声音", label: voiceName }));
      const pick = h("button", { class: "ghost", "aria-label": `挑选… ${name}的声音`, disabled: !S.view.tts.voices.length }, "挑选…");
      pick.onclick = handle(() => openVoicePicker({
        title: `为「${name}」挑选声音`,
        voices: S.view.tts.voices.map((v) => ({ ...v, tone: [], description: v.note ?? "" })),
        chosen: [voice.value], onPick: (v) => { voice.value = v.voiceId; },
        onPreview: S.view.tts.enabled ? previewVoice : undefined, onClose: stopPreview,
      }));
      const who = span("who", name);
      who.style.setProperty("--role-c", `var(--role-${(S.roleColors.get(name) ?? 0) % 10})`);
      return h("div", { class: "role-row", "data-role": name }, who, voice, pick,
        h("select", { "data-k": "speed", "aria-label": name + " 的语速" },
          ...choices(S.view.tts.speeds, roles[name]?.speed, { follow: "×1", label: speedLabel })));
    }));
  }
  $("tb-roles").onclick = () => {
    if (!roleProblem) renderRoles();
    openModal(rolesDialog, { focusEl: $("roles-form").querySelector("select") ?? $("roles-save") });
  };
  $("roles-refresh").onclick = handle(async () => {
    if (!await askConfirm({ title: "刷新角色设置", body: "将放弃未保存的角色声音和语速，读取最新设置。", confirmLabel: "放弃并刷新", danger: true })) return;
    try {
      if (await refresh()) renderRoles();
    } catch (error) {
      $("roles-error").textContent = `刷新失败，已保留本地修改。${error.message}`;
    }
  });
  let savingRoles = false;
  $("roles-save").onclick = handle(async () => {
    if (savingRoles) return;
    savingRoles = true;
    const saveBtn = $("roles-save");
    saveBtn.disabled = true;
    saveBtn.textContent = "保存中…";
    $("roles-form").inert = true;
    $("roles-refresh").disabled = true;
    const roles = Object.create(null);
    for (const row of $("roles-form").querySelectorAll(".role-row")) {
      const voiceId = row.querySelector('[data-k="voiceId"]').value;
      const speed = row.querySelector('[data-k="speed"]').value;
      if (voiceId || speed) roles[row.dataset.role] = { ...(voiceId ? { voiceId } : {}), ...(speed ? { speed: Number(speed) } : {}) };
    }
    try {
      await req(`/${encodeURIComponent(S.id)}`, { method: "PATCH", body: { roles, baseRevision: rolesRevision } });
      roleProblem = false;
      closeModal(rolesDialog);
    } catch (error) {
      roleProblem = true;
      $("roles-error").hidden = $("roles-refresh").hidden = false;
      $("roles-error").textContent = (error.status === 409 ? "角色设置版本冲突，" : "保存失败，") +
        `已保留本地修改。${error.message}`;
      if (!rolesDialog.open) fail($("roles-error").textContent);
      return;
    } finally {
      $("roles-form").inert = false;
      $("roles-refresh").disabled = false;
      savingRoles = false;
      saveBtn.disabled = false;
      saveBtn.textContent = "保存";
    }
    try {
      await refresh();
      toast("已保存，改了声音、语速的句子要重新合成");
    } catch (error) {
      fail(`角色设置已保存，但刷新失败，${error.message}`);
    }
  });

  $("selbar").addEventListener("click", handle((e) => {
    const act = e.target.closest("[data-act]");
    if (act && act.tagName !== "SELECT") return onAction(act);
  }));
  $("selbar").addEventListener("change", handle((e) => {
    const act = e.target.closest("[data-act]");
    if (act) return onAction(act);
  }));
  document.addEventListener("keydown", (e) => {
    if (!S.view || e.key !== "Escape" || e.target.closest("input, textarea, select, dialog")) return;
    S.focus = null;
    setSelection([]);
  });
  addEventListener("beforeunload", (e) => {
    if (hasUnsavedDrafts()) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  addEventListener("resize", drawEdges);
}

let bound = false;
function bindStudio() {
  if (bound) return;
  bound = true;
  bindCanvas();
  bindInspector();
  bindToolbar();
}

// —— 启动 ——

async function boot() {
  const tokens = getAnyTokens();
  const params = new URLSearchParams(location.search);
  const script = params.get("script");
  const id = params.get("id");
  for (const token of tokens) {
    authToken = token;
    try {
      // 阅读器「⋯ → 做成有声剧」带过来的:直接建/开目标工程，不先全量扫描工程列表
      if (script) {
        await req("", { method: "POST", body: { scriptId: script, roles: localRoles(script) }, allowAuthError: true });
        history.replaceState(null, "", `/studio.html?id=${encodeURIComponent(script)}`);
        return openProject(script);
      }
      if (id) {
        try {
          const initialView = await req(`/${encodeURIComponent(id)}`, { allowAuthError: true });
          return openProject(id, { initialView });
        } catch (err) {
          if (err instanceof HttpError && err.status === 404) {
            const { projects } = await req("", { allowAuthError: true });
            history.replaceState(null, "", "/studio.html");
            showHome(projects);
            fail("没有这个工程");
            return;
          }
          throw err;
        }
      }
      const { projects } = await req("", { allowAuthError: true });
      return showHome(projects);
    } catch (error) {
      if (authToken !== token) return;
      if (!(error instanceof HttpError) || (error.status !== 401 && error.status !== 403)) {
        return enterGate(error instanceof HttpError && error.message === "HTTP 404"
          ? "服务器上的制作台没开(没有音频文件存储)。" : error.message);
      }
    }
  }
  enterGate();
}

boot().catch(fail);
