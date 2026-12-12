import { requestLineAudio } from "./api.js?v=43";

/**
 * 台词示范朗读播放器。点「演」标注行尾的 ▶ 开始,正文栏底部浮出播放条:上一句/暂停/下一句、连读、对戏、语速。
 * 音频走服务端的播放票据,交给 <audio src> 边下边播(约 1 秒出声);连读时预取下一句。
 * 对戏:选了「我演」的角色后,连读到自己的台词就停下,自己读完点「继续」接着往下。
 * 每个角色用玩家在「角色音色」里挑的声音(ctx.voiceFor)和语速(ctx.speedFor),没挑的用默认声音、1 倍速。
 * 标注进行中:还没标到的句子先等(ctx.awaitsAnnotation),标到了由 annotationsChanged 接着读带指导的版本。
 */
const RATES = [0.8, 1, 1.25, 1.5];
/** 单句最大合成长度(和服务端一致),连读遇到超长段自动跳过 */
const MAX_TTS_CHARS = 1000;
/** 服务端票据 30 分钟有效;留点余量,过了就重新换 */
const SRC_TTL_MS = 25 * 60_000;
const MAX_SOURCES = 200;
/**
 * 连读时句与句之间停多久。服务端已把每句首尾的空白剪齐(tts-level.ts),句间停顿全由这里定,
 * 按标注的 entry(这句怎么接上一句)取:抢话/打断紧咬着接,正常接话留个气口,过了一拍再开口多停。
 * 旧标注没有 entry 时按括号提示和段落猜:上一句被打断或以破折号收尾、这句是抢话 → 紧接;
 * 中间隔着旁白、音效、换场这类不朗读的段落 → 多停一拍。
 */
const GAP_MS = { cut: 80, follow: 400, beat: 900 };
/** 朗读导演开着时,一场第一次读要等它通读整场排好读法(约一分钟):生成超过这么久就在播放条上说一声 */
const SLOW_LOADING_MS = 8000;
/** 连读时提前合成几句(见 prefetchAfter) */
const PREFETCH_AHEAD = 2;
/**
 * 语音服务忙(服务端排队超时,或 Breeze 同时合成的路数满了):隔一会儿自动再要,几次都忙才报错停下。
 * 服务端已经排过队,走到这里多半是同时听的人多,等两三秒通常就有空位。
 */
const BUSY_RETRIES = 2;
const BUSY_RETRY_MS = 2500;
/** 0 采样的 WAV:首次点击时同步播一下,给共用的 <audio> "解锁"(iOS Safari 不许异步拿到地址后才首次 play) */
const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
const STAGE_CUE_RE = /[(（【]([^()（）【】]*)[)）】]/g;
// 与服务端 splitStageCues 一致。注音直接去掉，只有舞台提示产生的汉字间隙需要合并。
const PRONUNCIATION = /^(?:[\p{Script=Latin}\d\s'’·-]+|(?:[读念]作?)?[\p{Script=Latin}\s'’-]*第?[一二三四1-4]声调?|(?:[读念]作?\s*[\p{Script=Latin}'’-]*|(?!os)\p{Ll}+)轻声)$|^(?:读音|音译|音)[:：]/u;
function spokenText(text) {
  return String(text ?? "").replace(STAGE_CUE_RE, (_, cue) => PRONUNCIATION.test(cue.trim()) ? "" : "\u0000")
    // oxlint-disable-next-line no-control-regex -- 与服务端一致，只合并汉字之间的 NUL 舞台提示占位符。
    .replace(/(?<=\p{Script=Han})\u0000+(?=\p{Script=Han})/gu, "").replaceAll("\u0000", " ").replace(/\s+/g, " ").trim();
}

const tooLong = line => line.text.length > MAX_TTS_CHARS && Array.from(spokenText(line.text)).length > MAX_TTS_CHARS;
const PREFS_KEY = "pia.ttsPrefs";

const ICONS = {
  prev: '<path d="M7 6v12"/><path d="M18 6.5v11L9.5 12z" fill="currentColor"/>',
  next: '<path d="M17 6v12"/><path d="M6 6.5v11l8.5-5.5z" fill="currentColor"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/>',
  pause: '<path d="M8.5 6v12M15.5 6v12" stroke-width="3"/>',
  close: '<path d="M7 7l10 10M17 7 7 17"/>',
};
const icon = (name) => `<svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24">${ICONS[name]}</svg>`;

/** 和服务端 splitStageCues 一致:去掉括号舞台提示后还有字才读得出来(「……」这种纯标点的不读) */
export function isSpeakable(text) {
  return /[\p{L}\p{N}]/u.test(String(text ?? "").replace(STAGE_CUE_RE, " "));
}

const cuesOf = (text) => [...String(text ?? "").matchAll(STAGE_CUE_RE)].map((m) => m[1]).join(" ");

/** 连读接到第 at 句之前停多久(毫秒) */
function gapBefore(at) {
  const prev = ctx.lines[at - 1];
  const line = ctx.lines[at];
  // 朗读导演:接话方式 × 段落强度给的停顿倍数(高段句间停顿缩到七成)
  const paced = pacing.get(lineKey(line));
  if (paced && GAP_MS[paced.entry]) return Math.round(GAP_MS[paced.entry] * paced.gap);
  const entry = ctx.entryOf?.(line.pid);
  if (entry && GAP_MS[entry]) return GAP_MS[entry];
  const prevSpoken = String(prev?.text ?? "").replace(STAGE_CUE_RE, "").trim();
  if (/打断/.test(cuesOf(prev?.text)) || /[—–-]$/.test(prevSpoken) || /打断|抢/.test(cuesOf(line?.text))) return GAP_MS.cut;
  return line?.beat ? GAP_MS.beat : GAP_MS.follow;
}

function loadPrefs() {
  const fallback = { rehearse: true, rate: 1 };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null");
    return {
      rehearse: typeof saved?.rehearse === "boolean" ? saved.rehearse : fallback.rehearse,
      rate: RATES.includes(saved?.rate) ? saved.rate : fallback.rate,
    };
  } catch {
    return fallback;
  }
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* 隐私模式/存满时放弃记忆 */
  }
}

const prefs = loadPrefs();
let chainPlayback = false;
let autoLine = false; // 暂停后恢复取票或重试时沿用原来的单句/自动连读语义
// 播放条里手动关过连读，本次会话点对手的 ▶ 也只试听一句。
let manualChainOff = false;
/** 换到的播放地址:`剧本:段落:声音:语速:指导` → { promise, at } */
const sources = new Map();
/** 朗读导演给的接话方式和段落停顿倍数:`剧本:段落` → { entry, gap };有它就不按标注猜句间停顿 */
const pacing = new Map();
/** 最近一次换地址时服务端用的是不是朗读导演(回了 entry);一开始按开着算,线上默认开 */
let directed = true;
/** 这次进入「生成中」的时刻 */
let loadingSince = 0;
let audio = null;
// 取票和等标注期间，audio.src 可能仍属于上一句。只有本句已赋值才能原位续播。
let hasLineSource = false;
let unlocked = false;
let bar = null;
/** 当前剧本:{ scriptId, title, lines: [{pid, role, text}], lineEl(pid), myRoles(), annotationOf(pid), awaitsAnnotation(pid), voiceFor(role), speedFor(role), openVoices(role), onError } */
let ctx = null;
let index = -1;
/** idle | waiting(等这句标注) | loading | playing | paused | cue(轮到我) | ended */
let phase = "idle";
/** 等标注的那句:{ token, at, auto, gap, since } */
let waiting = null;
/** 切句令牌:异步取地址/play() 回来时已经换句了就作罢 */
let run = 0;
/** 本句已因播放出错重新换过一次地址 */
let retried = false;
let litLine = null;
let mediaBound = false;
/** 进行中的网络取票请求:按缓存键跟踪,切句或停止时中止不再需要的合成,避免白耗并发路数与额度 */
const inFlightControllers = new Map();
let activeSourceKey = null;

function sharedAudio() {
  if (audio) return audio;
  audio = new Audio();
  audio.preload = "auto";
  audio.addEventListener("ended", () => {
    if (!ctx || !hasLineSource || !audio.ended || !["playing", "loading", "paused"].includes(phase)) return;
    run++;
    if (chainPlayback && index + 1 < ctx.lines.length) void playAt(index + 1, { auto: true, gap: gapBefore(index + 1) });
    else setPhase("ended");
  });
  audio.addEventListener("error", () => {
    if (!hasLineSource || !audio.error || (phase !== "loading" && phase !== "playing")) return;
    // 多半是票据过期(服务重启):换一次地址重放;再不行就报错
    if (!retried) {
      retried = true;
      void playAt(index, { auto: autoLine, refresh: true, keepRetry: true });
      return;
    }
    fail(new Error("音频播放失败"));
  });
  audio.addEventListener("pause", () => {
    // 切句排队的 pause 可能在新句 play() 后才到，只认当前音源确实暂停的事件。
    if (hasLineSource && audio.paused && !audio.ended && !audio.error) pauseLineAudio();
  });
  audio.addEventListener("play", () => {
    if (hasLineSource && phase === "paused" && !audio.paused) setPhase("playing");
  });
  return audio;
}

/** 必须在点击处理里同步调用:iOS 只认用户手势里的第一次 play() */
function unlock() {
  const el = sharedAudio();
  if (unlocked || hasLineSource) return;
  unlocked = true;
  el.src = SILENT_WAV;
  el.play().catch(() => { unlocked = false; });
}

/**
 * 这句标注里影响朗读的部分,压成一个短串进播放地址的缓存键:标注到了、重新标了,
 * 之前换到的(没指导的、旧指导的)地址就不再用,重新要一个(服务端按新指导合成,是另一段音频)。
 */
function guidanceKey(pid) {
  const item = ctx.annotationOf?.(pid);
  if (!item) return "-";
  const text = [item.voice, item.phrasing, item.performance, item.scene, item.distance].map((v) => v ?? "").join("\u0001");
  return digest(text);
}

function digest(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

function lineKey(line) {
  return `${ctx.scriptId}:${line.pid}:${digest(line.text)}:${line.role}`;
}

function sourceKey(line) {
  const voiceId = ctx.voiceFor?.(line.role) ?? "";
  const speed = ctx.speedFor?.(line.role) ?? 1;
  return { voiceId, speed, key: `${lineKey(line)}:${voiceId}:${speed}:${guidanceKey(line.pid)}` };
}

function abortInFlight(keepKeys = null) {
  for (const [key, controller] of inFlightControllers) {
    if (keepKeys?.has(key)) continue;
    inFlightControllers.delete(key);
    sources.delete(key);
    controller.abort();
  }
}

function source(line, { refresh = false, prefetch = false } = {}) {
  const { voiceId, speed, key } = sourceKey(line);
  const hit = sources.get(key);
  if (hit && !refresh && Date.now() - hit.at < SRC_TTL_MS) return hit.promise;
  if (refresh) {
    const existing = inFlightControllers.get(key);
    if (existing) {
      inFlightControllers.delete(key);
      existing.abort();
    }
  }
  const controller = new AbortController();
  inFlightControllers.set(key, controller);
  const paceKey = lineKey(line);
  const entry = {
    promise: requestLineAudio(ctx.scriptId, line.pid, {
      voiceId,
      speed,
      prefetch,
      signal: controller.signal,
    }).then((r) => {
      controller.signal.throwIfAborted();
      directed = typeof r.entry === "string";
      if (directed) pacing.set(paceKey, { entry: r.entry, gap: Number(r.gap) > 0 ? Number(r.gap) : 1 });
      while (pacing.size > MAX_SOURCES) pacing.delete(pacing.keys().next().value);
      return r.src;
    }).finally(() => {
      if (inFlightControllers.get(key) === controller) inFlightControllers.delete(key);
    }),
    at: Date.now(),
  };
  sources.delete(key);
  sources.set(key, entry);
  entry.promise.catch(() => {
    if (sources.get(key) === entry) sources.delete(key);
  });
  while (sources.size > MAX_SOURCES) sources.delete(sources.keys().next().value);
  return entry.promise;
}

const isMine = (line) => Boolean(line && ctx?.myRoles().has(line.role));
const rehearsing = () => chainPlayback && prefs.rehearse && Boolean(ctx?.myRoles().size);

/** 连读接下来真正要读出声的那句(对戏时跳过我的台词);没有了返回 -1 */
function upcoming(from) {
  if (!ctx) return -1;
  let next = from + 1;
  while (next < ctx.lines.length && rehearsing() && isMine(ctx.lines[next])) next++;
  return next < ctx.lines.length ? next : -1;
}

/**
 * 连读时预取接下来两句(对戏时跳过我的台词)。服务端每句合成两遍、挑稳的那遍存缓存,
 * 提前两句开始合成,轮到播的时候多半已经挑好;只提前一句往往还在合成,播的就是没挑过的第一遍。
 * 标注进行中还没标到的不预取,标到了 annotationsChanged 会再预取一次,那时带指导。
 */
function prefetchAfter(at) {
  if (!ctx || !chainPlayback) return;
  const keep = new Set(activeSourceKey ? [activeSourceKey] : []);
  const targets = [];
  for (let i = 0, next = at; i < PREFETCH_AHEAD; i++) {
    next = upcoming(next);
    if (next < 0) break;
    const line = ctx.lines[next];
    if (tooLong(line) || ctx.awaitsAnnotation?.(line.pid)) continue;
    keep.add(sourceKey(line).key);
    targets.push(line);
  }
  abortInFlight(keep);
  for (const line of targets) {
    source(line, { prefetch: true }).catch(() => {}); // 失败等真播到这句时再报
  }
}

/** gap:连读换句时先停这么多毫秒(和取地址同时进行);busy:这句已因语音服务忙重试过几次 */
async function playAt(at, { auto = false, gap = 0, refresh = false, keepRetry = false, busy = 0 } = {}) {
  if (!ctx || at < 0 || at >= ctx.lines.length) return;
  const token = ++run;
  hasLineSource = false;
  waiting = null;
  if (!keepRetry) retried = false;
  index = at;
  autoLine = auto;
  const line = ctx.lines[at];
  const nextKey = sourceKey(line).key;
  activeSourceKey = nextKey;
  // 切到新句时取消不再需要的在途合成;若正好命中已在预取的本句或即将预取的窗口则保留复用
  const keep = new Set([nextKey]);
  if (chainPlayback) {
    for (let i = 0, next = at; i < PREFETCH_AHEAD; i++) {
      next = upcoming(next);
      if (next < 0) break;
      keep.add(sourceKey(ctx.lines[next]).key);
    }
  }
  abortInFlight(keep);
  const el = sharedAudio();
  if (!el.paused) el.pause();
  showLine(line);
  if (auto && rehearsing() && isMine(line)) {
    setPhase("cue");
    prefetchAfter(at);
    return;
  }
  if (tooLong(line)) return handleLongLine(line, at, auto);
  // 标注进行中、这句还没标到:先等着,不合成没指导的版本;标到了(或标注结束)由 annotationsChanged 接着读
  if (ctx.awaitsAnnotation?.(line.pid)) {
    waiting = { token, at, auto, gap, since: Date.now() };
    setPhase("waiting");
    return;
  }
  setPhase("loading");
  let src;
  try {
    [src] = await Promise.all([
      source(line, { refresh }),
      gap ? new Promise((resolve) => setTimeout(resolve, gap)) : null,
    ]);
  } catch (error) {
    if (token !== run) return;
    if (error?.code === "tts_text_too_long") return handleLongLine(line, at, auto);
    if (error?.code === "tts_busy" && busy < BUSY_RETRIES) {
      // 忙:保持「加载中」,过一会儿再要这句;期间玩家换句/暂停/关掉,令牌变了就作罢
      setTimeout(() => {
        if (token === run) void playAt(at, { auto, keepRetry: true, busy: busy + 1 });
      }, BUSY_RETRY_MS);
      return;
    }
    fail(error);
    return;
  }
  if (token !== run) return;
  el.src = src;
  el.defaultPlaybackRate = prefs.rate;
  el.playbackRate = prefs.rate;
  hasLineSource = true;
  await playCurrentAudio(token);
}

function handleLongLine(line, at, auto) {
  if (!auto || !chainPlayback) return fail(new Error(`这句超过 ${MAX_TTS_CHARS} 字,暂不支持示范朗读`));
  ctx.onInfo?.(`已跳过「${line.role}」超过 ${MAX_TTS_CHARS} 字的长段落`);
  if (at + 1 >= ctx.lines.length) return setPhase("ended");
  const token = run;
  queueMicrotask(() => {
    if (token === run) void playAt(at + 1, { auto: true, gap: GAP_MS.follow });
  });
}

async function playCurrentAudio(token) {
  setPhase("loading");
  try {
    await audio.play();
  } catch (error) {
    if (token !== run) return;
    if (error?.name === "NotAllowedError") {
      unlocked = false;
      hasLineSource = false;
    }
    if (error?.name === "AbortError") pauseLineAudio();
    else fail(error);
    return;
  }
  if (token !== run || audio.paused) return;
  unlocked = true;
  setPhase("playing");
  prefetchAfter(index);
}

function fail(error) {
  run++;
  audio?.pause();
  setPhase(index >= 0 ? "ended" : "idle");
  ctx?.onError?.(error);
}

/* ── 播放条 ── */

function ensureBar() {
  if (bar) return bar;
  bar = document.getElementById("tts-bar");
  bar.innerHTML = `
    <div class="tts-now"><span class="tts-role"></span><span class="tts-text"></span><span class="tts-state" role="status" aria-live="polite"></span></div>
    <div class="tts-controls">
      <button type="button" class="tts-btn" data-act="prev" aria-label="上一句" title="上一句 (←)">${icon("prev")}</button>
      <button type="button" class="tts-btn tts-main" data-act="main"></button>
      <button type="button" class="tts-btn" data-act="next" aria-label="下一句" title="下一句 (→)">${icon("next")}</button>
      <span class="tts-sep" aria-hidden="true"></span>
      <button type="button" class="tts-chip tts-demo" data-act="demo" title="听一下这句的示范朗读" hidden>听这句</button>
      <button type="button" class="tts-chip" data-act="chain" title="读完一句自动接下一句">连读</button>
      <button type="button" class="tts-chip" data-act="rehearse" title="连读到「我演」的角色时停下,自己读完点继续">对戏</button>
      <button type="button" class="tts-chip tts-rate" data-act="rate" title="播放倍速(本机变速)"></button>
      <button type="button" class="tts-chip" data-act="voices" title="给角色换音色">音色</button>
    </div>
    <button type="button" class="tts-btn tts-close" data-act="close" aria-label="关闭示范朗读" title="关闭">${icon("close")}</button>`;
  bar.addEventListener("click", (event) => {
    const act = event.target.closest("[data-act]")?.dataset.act;
    if (!act || !ctx) return;
    unlock();
    if (act === "main") toggleMain();
    else if (act === "demo") void playAt(index);
    else if (act === "prev") void playAt(Math.max(0, index - 1));
    else if (act === "next") skipForward();
    else if (act === "chain") {
      chainPlayback = !chainPlayback;
      manualChainOff = !chainPlayback;
      if (chainPlayback && phase === "playing") prefetchAfter(index);
      if (!chainPlayback) {
        abortInFlight(activeSourceKey ? new Set([activeSourceKey]) : null);
        if (phase === "cue") setPhase("ended");
      }
    } else if (act === "rehearse") {
      prefs.rehearse = !prefs.rehearse;
      savePrefs();
      if (!prefs.rehearse && phase === "cue") setPhase("ended");
    } else if (act === "rate") {
      prefs.rate = RATES[(RATES.indexOf(prefs.rate) + 1) % RATES.length];
      savePrefs();
      if (audio) {
        audio.defaultPlaybackRate = prefs.rate;
        audio.playbackRate = prefs.rate;
      }
    } else if (act === "close") {
      const hadFocus = Boolean(bar && document.activeElement && bar.contains(document.activeElement));
      const restoreTarget = litLine && litLine.matches("[tabindex], a[href], button")
        ? litLine
        : document.getElementById("btn-role-play")?.offsetParent ? document.getElementById("btn-role-play") : document.getElementById("btn-back");
      stopLineAudio();
      if (hadFocus) restoreTarget?.focus({ preventScroll: true });
      return;
    } else if (act === "voices") {
      ctx.openVoices?.(ctx.lines[index]?.role);
      return;
    }
    renderBar();
  });
  return bar;
}

function isPlaybackActive() {
  return phase === "playing" || phase === "loading" || phase === "waiting";
}

function resumePlayback() {
  if (!ctx || isPlaybackActive()) return;
  if (phase === "paused" && hasLineSource && !audio.error) void playCurrentAudio(++run);
  else if (phase === "cue") skipForward();
  else void playAt(index, { auto: autoLine, refresh: hasLineSource && Boolean(audio.error) });
}

function toggleMain() {
  if (isPlaybackActive()) pauseLineAudio();
  else resumePlayback();
}

/** 下一句;对戏停在我的台词上时 = 继续 */
function skipForward() {
  if (!ctx) return;
  if (index + 1 < ctx.lines.length) void playAt(index + 1, { auto: true });
  else {
    run++;
    audio?.pause();
    setPhase("ended");
  }
}

function renderBar() {
  if (!bar || !ctx) return;
  const line = ctx.lines[index];
  bar.querySelector(".tts-role").textContent = line?.role ?? "";
  bar.querySelector(".tts-text").textContent = spokenText(line?.text);
  const state = bar.querySelector(".tts-state");
  const slow = phase === "loading" && !hasLineSource && directed && Date.now() - loadingSince >= SLOW_LOADING_MS;
  const nextState = phase === "loading" && hasLineSource ? "缓冲中…" : slow ? "先排这场读法…" : phase === "loading" ? "生成中…" : phase === "waiting" ? "等这句标注…" : phase === "cue" ? "轮到你了" : phase === "paused" ? "已暂停" : "";
  if (state.textContent !== nextState) state.textContent = nextState;
  state.title = slow ? "这一场第一次读,要先通读整场排好读法,约一分钟" : "";
  bar.classList.toggle("cue", phase === "cue");
  bar.classList.toggle("loading", phase === "loading" || phase === "waiting");

  const main = bar.querySelector(".tts-main");
  const label = isPlaybackActive() ? "暂停" : phase === "cue" ? "继续" : phase === "paused" ? "继续播放" : "播放这句";
  main.innerHTML = icon(isPlaybackActive() ? "pause" : "play") + (phase === "cue" ? "<span>继续</span>" : "");
  main.setAttribute("aria-label", label);
  main.title = phase === "cue" ? "读完了,接着往下" : label;
  bar.querySelector('[data-act="prev"]').disabled = index <= 0;
  bar.querySelector('[data-act="next"]').disabled = index >= ctx.lines.length - 1;

  const demo = bar.querySelector('[data-act="demo"]');
  if (demo) demo.hidden = phase !== "cue";
  const chain = bar.querySelector('[data-act="chain"]');
  chain.setAttribute("aria-pressed", String(chainPlayback));
  const rehearse = bar.querySelector('[data-act="rehearse"]');
  rehearse.hidden = !ctx.myRoles().size || !chainPlayback;
  rehearse.setAttribute("aria-pressed", String(prefs.rehearse));
  const rate = bar.querySelector('[data-act="rate"]');
  rate.textContent = `${prefs.rate}×`;
  rate.setAttribute("aria-label", `语速 ${prefs.rate} 倍,点击切换`);
  const voices = bar.querySelector('[data-act="voices"]');
  voices.hidden = !ctx.openVoices;
  voices.setAttribute("aria-label", line ? `音色:给「${line.role}」换音色` : "音色");
}

function setPhase(next) {
  if (next === "loading" && phase !== "loading") {
    const since = loadingSince = Date.now();
    setTimeout(() => {
      if (phase === "loading" && loadingSince === since) renderBar();
    }, SLOW_LOADING_MS);
  }
  phase = next;
  syncLineButton();
  renderBar();
  if (next === "cue" && document.activeElement?.id === "btn-role-play") {
    bar.querySelector(".tts-main").focus({ preventScroll: true });
  }
  syncMediaSession();
}

/** 高亮正在读的那句;不在视野里就滚过来(连读换句时) */
function showLine(line) {
  const el = ctx.lineEl(line.pid);
  if (litLine !== el) {
    litLine?.classList.remove("tts-current");
    litLine?.parentElement?.classList.remove("is-tts-current");
    resetButton(litLine);
    litLine = el ?? null;
    litLine?.classList.add("tts-current");
    litLine?.parentElement?.classList.add("is-tts-current");
  }
  ensureBar().hidden = false;
  document.body.classList.add("tts-open");
  if (el) {
    const rect = el.getBoundingClientRect();
    const barTop = bar.getBoundingClientRect().top;
    const topBar = document.getElementById("reader-bar")?.getBoundingClientRect().bottom ?? 0;
    if (rect.top < topBar || rect.bottom > barTop - 8) {
      const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "auto" });
    }
  }
}

const lineButton = (el) => el?.nextElementSibling?.classList.contains("ann-bar") ? el.nextElementSibling.querySelector(".ann-play") : null;

function resetButton(el) {
  const button = lineButton(el);
  if (button) setButtonState(button, "idle");
}

function syncLineButton() {
  const button = lineButton(litLine);
  if (button) setButtonState(button, phase === "playing" ? "playing" : phase === "loading" || phase === "waiting" ? "loading" : phase === "paused" ? "paused" : "idle");
}

function setButtonState(button, state) {
  button.classList.toggle("loading", state === "loading");
  button.classList.toggle("playing", state === "playing");
  const canPause = state === "playing" || state === "loading";
  button.textContent = canPause ? "Ⅱ" : "▶";
  const label = canPause ? "暂停示范朗读" : state === "paused" ? "继续示范朗读" : "按这条指导示范朗读";
  button.title = label;
  button.setAttribute("aria-label", label);
}

/** 锁屏/耳机/通知栏的播放控制 */
function syncMediaSession() {
  const session = navigator.mediaSession;
  if (!session) return;
  const release = phase === "idle" || phase === "ended";
  if (!mediaBound && phase !== "playing") return;
  const line = ctx?.lines[index];
  try {
    if (typeof MediaMetadata !== "undefined") {
      session.metadata = release ? null : new MediaMetadata({ title: `${line.role}:${line.text}`, artist: ctx.title, album: "示范朗读" });
    }
    session.playbackState = release ? "none" : isPlaybackActive() ? "playing" : "paused";
  } catch { /* 元数据支持与动作支持相互独立 */ }
  if (mediaBound && !release) return;
  mediaBound = !release;
  const handlers = {
    play: resumePlayback, pause: pauseLineAudio, stop: stopLineAudio,
    previoustrack: () => ctx && void playAt(Math.max(0, index - 1)),
    nexttrack: () => ctx && skipForward(),
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try { session.setActionHandler(action, release ? null : handler); } catch { /* 浏览器可能只支持部分动作 */ }
  }
}

/* ── 对外 ── */

/**
 * 点某句台词的 ▶(必须在点击处理里同步调用)。正在读这句就暂停/继续,否则从这句开始读。
 * @param {object} context { scriptId, title, lines: [{pid, role, text, beat}](可朗读的台词,按正文顺序;beat = 和上一句之间隔着不朗读的段落), lineEl(pid), myRoles(), entryOf(pid)(标注的接话方式 cut/follow/beat), annotationOf(pid)(这句的标注), awaitsAnnotation(pid)(正在标注、这句还没标到), onError(error) }
 */
export function toggleLine(context, pid) {
  unlock();
  const at = context.ttsIndexByPid.get(pid) ?? -1;
  if (at < 0) return;
  const line = context.lines[at];
  const same = ctx?.scriptId === context.scriptId && ctx.lines[index]?.pid === pid;
  const wasRehearsing = Boolean(ctx?.scriptId === context.scriptId && rehearsing());
  ctx = context;
  if (same && (isPlaybackActive() || phase === "paused")) {
    index = at;
    toggleMain();
    return;
  }
  const myRoles = context.myRoles();
  const isOpponentLine = myRoles.size > 0 && !myRoles.has(line.role);
  chainPlayback = prefs.rehearse && ((wasRehearsing && myRoles.size > 0) || (!manualChainOff && isOpponentLine));
  void playAt(at);
}

/**
 * 从某句开始连读(「更多 › 从这里连续朗读」;必须在点击处理里同步调用)。
 * 和点 ▶ 不同,这算连读的一部分:对戏时落在我的台词上直接提示轮到你,不替我读。
 */
export function playFrom(context, pid) {
  manualChainOff = false;
  chainPlayback = true;
  unlock();
  ctx = context;
  const at = ctx.ttsIndexByPid.get(pid) ?? -1;
  if (at >= 0) void playAt(at, { auto: true });
}

/** 播放条打开时支持键盘快捷键:空格暂停/继续(对戏时=继续),←/→ 上一句/下一句 */
export function handleTtsKey(event) {
  if (!ctx || !bar || bar.hidden) return false;
  const active = document.activeElement;
  if (event.key === " ") {
    // 焦点停在可点击控件或原生媒体播放器上时保留浏览器原生空格激活
    if (active instanceof HTMLElement && active.matches("button, a[href], summary, input, textarea, select, audio, video, [contenteditable]")) return false;
    event.preventDefault();
    unlock();
    toggleMain();
    renderBar();
    return true;
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    if (active instanceof HTMLElement && active.matches('input, textarea, select, audio, video, [contenteditable], [role="slider"], [role="tab"], [role="radio"], [role="menuitem"]')) {
      return false;
    }
    event.preventDefault();
    unlock();
    if (event.key === "ArrowLeft") {
      if (index > 0) void playAt(index - 1);
    } else {
      skipForward();
    }
    return true;
  }
  return false;
}

/** 停止并收起播放条(切剧本、回书架、点 ✕) */
export function stopLineAudio() {
  manualChainOff = false;
  run++;
  waiting = null;
  hasLineSource = false;
  activeSourceKey = null;
  abortInFlight();
  if (audio) {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
  }
  litLine?.classList.remove("tts-current");
  litLine?.parentElement?.classList.remove("is-tts-current");
  resetButton(litLine);
  litLine = null;
  ctx = null;
  index = -1;
  phase = "idle";
  syncMediaSession();
  if (bar) bar.hidden = true;
  document.body.classList.remove("tts-open");
}

/** 试听别的声音时先停下台词朗读(暂停,可以接着播) */
export function pauseLineAudio() {
  if (!isPlaybackActive()) return;
  run++;
  waiting = null;
  if (!hasLineSource) {
    abortInFlight(activeSourceKey ? new Set([activeSourceKey]) : null);
  }
  audio?.pause();
  setPhase("paused");
}

/** 「我演」改了或标注重绘:对戏按钮与行内播放图标同步 */
export function refreshLinePlayer() {
  if (ctx && phase === "cue" && (!rehearsing() || !isMine(ctx.lines[index]))) {
    setPhase("ended");
    return;
  }
  syncLineButton();
  renderBar();
}

/**
 * 标注有变化(逐条上屏、标注结束/暂停/失败):等着的那句标到了就接着读,标注停了也不再等、照常读;
 * 正在读时把刚标到的后面几句预取上(之前没标到的没预取)。
 */
export function annotationsChanged({ offline = false } = {}) {
  if (!ctx) return;
  if (offline) {
    if (phase === "waiting") pauseLineAudio();
    return;
  }
  if (phase === "waiting") {
    if (waiting?.token !== run || ctx.awaitsAnnotation?.(ctx.lines[waiting.at].pid)) return;
    const { at, auto, gap, since } = waiting;
    waiting = null;
    void playAt(at, { auto, gap: Math.max(0, gap - (Date.now() - since)) });
  } else if (phase === "playing" || phase === "cue") prefetchAfter(index);
}
