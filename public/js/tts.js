import { requestLineAudio } from "./api.js?v=43";
import { openMp3Stream } from "./tts-stream.js?v=1";

/**
 * 台词示范朗读播放器。点「演」标注行尾的 ▶ 开始,正文栏底部浮出播放条:上一句/暂停/下一句、连读、对戏、语速。
 * 音频走服务端的播放票据,交给 <audio src> 边下边播;连读时预取接下来的台词。
 * 对戏:选了「我演」的角色后,连读到自己的台词就停下,自己读完点「继续」接着往下。
 * 每个角色用玩家在「角色音色」里挑的声音(ctx.voiceFor)和语速(ctx.speedFor),没挑的用默认声音、1 倍速。
 * 标注进行中，当前句照常播放，下一句短暂等待新标注后即可预取。
 */
const RATES = [0.8, 1, 1.25, 1.5];
/** 单句最大合成长度(和服务端一致),连读遇到超长段自动跳过 */
const MAX_TTS_CHARS = 1000;
/** 服务端票据 30 分钟有效;留点余量,过了就重新换 */
const SRC_TTL_MS = 25 * 60_000;
/** 后台还在排戏时,离开这句再回来可较早拿到导演版。预取、暂停和播放中的票据不受影响。 */
const REFINING_TTL_MS = 30_000;
const MAX_SOURCES = 200;
/**
 * 连读时两句之间额外停多久。服务端剪齐后首尾仍会保留约 50/100ms 空白(tts-level.ts),
 * 按标注的 entry(这句怎么接上一句)取:抢话/打断紧咬着接,正常接话留个气口,过了一拍再开口多停。
 * 旧标注没有 entry 时按括号提示和段落猜:上一句被打断或以破折号收尾、这句是抢话 → 紧接;
 * 中间隔着旁白、音效、换场这类不朗读的段落 → 多停一拍。
 */
const GAP_MS = { cut: 20, follow: 260, beat: 750 };
/** 连读时提前合成几句(见 prefetchAfter) */
const PREFETCH_AHEAD = 2;
// 有标注在生成时，给下一句一点等说戏的时间。过了这个窗口先保连读，更远的一句仍等标注。
const ANNOTATION_GRACE_MS = 600;
/**
 * 语音服务忙(服务端排队超时,或 Breeze 同时合成的路数满了):隔一会儿自动再要,几次都忙才报错停下。
 * 服务端已经排过队,走到这里多半是同时听的人多,等两三秒通常就有空位。
 */
const BUSY_RETRIES = 2;
const BUSY_RETRY_MS = 2500;
/** 0 采样的 WAV:首次点击时同步播一下,给共用的 <audio> "解锁"(iOS Safari 不许异步拿到地址后才首次 play) */
const SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
const STAGE_CUE_RE = /[(（【]([^()（）【】]*)[)）】]|\[([^[\]\r\n]*)\]/g;
const SOUND_EVENT = /^\[(笑|叹气|咳嗽|清嗓子)\]$/;
// 与服务端 splitStageCues 一致。注音直接去掉，只有舞台提示产生的汉字间隙需要合并。
const PRONUNCIATION = /^(?:[\p{Script=Latin}\d\s'’·-]+|(?:[读念]作?)?[\p{Script=Latin}\s'’-]*第?[一二三四1-4]声调?|(?:[读念]作?\s*[\p{Script=Latin}'’-]*|(?!os)\p{Ll}+)轻声)$|^(?:读音|音译|音)[:：]/u;
function spokenText(text) {
  return String(text ?? "").replace(STAGE_CUE_RE, (raw, cue, bracket) => {
    if (SOUND_EVENT.test(raw)) return raw;
    const inner = (cue ?? bracket).trim();
    return PRONUNCIATION.test(inner) && !/^o\.?s\.?$/iu.test(inner) ? "" : "\u0000";
  })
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

const cuesOf = (text) => [...String(text ?? "").matchAll(STAGE_CUE_RE)].map((m) => m[1] ?? m[2]).join(" ");

/** 连读接到第 at 句之前停多久(毫秒) */
function gapBefore(at, ticket) {
  const prev = ctx.lines[at - 1];
  const line = ctx.lines[at];
  // 朗读导演:接话方式 × 段落强度给的停顿倍数(高段句间停顿缩到七成)
  if (Object.hasOwn(GAP_MS, ticket.entry)) return GAP_MS[ticket.entry] * (Number(ticket.gap) > 0 ? Number(ticket.gap) : 1);
  const entry = ctx.entryOf?.(line.pid);
  if (Object.hasOwn(GAP_MS, entry)) return GAP_MS[entry];
  const prevSpoken = String(prev?.text ?? "").replace(STAGE_CUE_RE, "").trim();
  if (/被打断/.test(cuesOf(prev?.text)) || /[—–-]$/.test(prevSpoken) || /打断|抢话|抢白|紧接/.test(cuesOf(line?.text))) return GAP_MS.cut;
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
/** 按文字、声音、语速和指导缓存票据。接话方式随票据一起用,避免换音色、重标后套用旧的停顿。 */
const sources = new Map();
/** 每张即时合成的票据只有首次播放值得手动缓冲;预取、缓存、重试和重播交给原生播放器。 */
const freshStreams = new WeakSet();
let audio = null;
let stream = null;
// 取票期间，audio.src 可能仍属于上一句。只有本句已赋值才能原位续播。
let hasLineSource = false;
let unlocked = false;
let bar = null;
/** 当前剧本:{ scriptId, title, lines: [{pid, role, text}], lineEl(pid), myRoles(), annotationOf(pid), awaitsAnnotation(pid), voiceFor(role), speedFor(role), openVoices(role), onError } */
let ctx = null;
let index = -1;
/** idle | loading | playing | paused | cue(轮到我) | ended */
let phase = "idle";
/** 切句令牌:异步取地址/play() 回来时已经换句了就作罢 */
let run = 0;
/** 本句已因播放出错重新换过一次地址 */
let retried = false;
let litLine = null;
let mediaBound = false;
/** 当前句和已预取的后两句。窗口内沿用已经发起的合成,中途标注刷新不多扣一次;换声音/语速仍即时生效。 */
const queued = new Map();
let activeSourceKey = null;

function closeStream() {
  if (!stream) return;
  stream.close();
  stream = null;
  hasLineSource = false;
  audio.removeAttribute("src");
  audio.load();
}

/** MSE 不可用时先用本张票据原生播放，不额外触发合成。原生仍失败才按过期票据处理。 */
function fallbackStream() {
  if (!stream) return;
  const token = ++run;
  const { src } = stream;
  closeStream();
  audio.src = src;
  hasLineSource = true;
  if (isPlaybackActive()) void playCurrentAudio(token);
}

// WebKit 可能先拒绝 play()，Chromium 可能先派发 error。统一处理，换源时 run 和
// hasLineSource 会同步更新，随后到达的旧事件不会再换一张票。
function recoverPlayback() {
  if (!hasLineSource) return;
  if (stream) return fallbackStream();
  if (!isPlaybackActive()) return;
  if (retried) return fail(new Error("音频播放失败"));
  retried = true;
  void playAt(index, { auto: autoLine, refresh: true, keepRetry: true });
}

function sharedAudio() {
  if (audio) return audio;
  audio = new Audio();
  audio.preload = "auto";
  audio.addEventListener("ended", () => {
    if (!ctx || !hasLineSource || !audio.ended || !["playing", "loading", "paused"].includes(phase)) return;
    run++;
    if (chainPlayback && index + 1 < ctx.lines.length) void playAt(index + 1, { auto: true, join: true });
    else setPhase("ended");
  });
  audio.addEventListener("error", () => {
    if (audio.error) recoverPlayback();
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
  const text = [item.voice, item.phrasing, item.performance, item.scene, item.distance, item.entry].map((v) => v ?? "").join("\u0001");
  return digest(text);
}

function digest(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

function sourceKey(line) {
  const voiceId = ctx.voiceFor?.(line.role) ?? "";
  const speed = ctx.speedFor?.(line.role) ?? 1;
  return { voiceId, speed, key: `${ctx.scriptId}:${line.pid}:${digest(line.text)}:${line.role}:${voiceId}:${speed}` };
}

function trimQueue(keepKeys = null) {
  for (const [key, entry] of queued) {
    if (keepKeys?.has(key)) continue;
    queued.delete(key);
    entry.controller?.abort();
  }
}

function source(line, { refresh = false, prefetch = false } = {}) {
  const { voiceId, speed, key } = sourceKey(line);
  const current = queued.get(key);
  // 预取失败只在真正轮到这句时再试,避免每条新标注都触发一轮重试。
  if (current && !refresh && (!current.failed || prefetch) && Date.now() - current.at < SRC_TTL_MS) return current.promise;
  current?.controller?.abort();
  const cacheKey = `${key}:${guidanceKey(line.pid)}`;
  const hit = sources.get(cacheKey);
  if (hit && !refresh && Date.now() < hit.cacheUntil) {
    queued.set(key, hit);
    return hit.promise;
  }
  const controller = new AbortController();
  const entry = {
    controller,
    at: Date.now(),
    promise: requestLineAudio(ctx.scriptId, line.pid, {
      voiceId,
      speed,
      prefetch,
      signal: controller.signal,
    }).then((ticket) => {
      controller.signal.throwIfAborted();
      entry.controller = null;
      entry.cacheUntil = entry.at + (ticket.refining ? REFINING_TTL_MS : SRC_TTL_MS);
      if (!prefetch && ticket.streaming === true && !ticket.cached) freshStreams.add(ticket);
      sources.set(cacheKey, entry);
      while (sources.size > MAX_SOURCES) sources.delete(sources.keys().next().value);
      return ticket;
    }),
  };
  sources.delete(cacheKey);
  queued.set(key, entry);
  entry.promise.catch(() => { entry.failed = true; });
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
 * 连读时预取接下来两句(对戏时跳过我的台词)。服务端可在有空位时生成候选，
 * 提前两句开始合成,轮到播的时候多半已经挑好;只提前一句往往还在合成,播的就是没挑过的第一遍。
 * 优先预取有标注的台词。标注延迟时只允许紧接着要播的那一句先合成。
 */
function prefetchAfter(at, { trimOnly = false, due = false } = {}) {
  if (!ctx || !chainPlayback) return;
  const keep = new Set(activeSourceKey ? [activeSourceKey] : []);
  const targets = [];
  for (let i = 0, next = at; i < PREFETCH_AHEAD; i++) {
    next = upcoming(next);
    if (next < 0) break;
    const line = ctx.lines[next];
    const { key } = sourceKey(line);
    if (tooLong(line) || (!(due && i === 0) && !queued.has(key) && ctx.awaitsAnnotation?.(line.pid))) continue;
    keep.add(key);
    targets.push(line);
  }
  trimQueue(keep);
  // 改音色、语速或角色只取消过时的预取。选声音期间标注也可能陆续到达，
  // 不为每次临时选择合成一遍；下一句真正开播时按最终选择取票。
  if (trimOnly || document.querySelector("dialog.voice-dialog[open]")) return;
  for (const line of targets) {
    source(line, { prefetch: true }).catch(() => {}); // 失败等真播到这句时再报
  }
}

/** join:上一句自然结束后连读,按本句的接话方式留气口;busy:已因语音服务忙重试过几次 */
async function playAt(at, { auto = false, join = false, refresh = false, keepRetry = false, busy = 0 } = {}) {
  if (!ctx || at < 0 || at >= ctx.lines.length) return;
  const started = performance.now();
  const token = ++run;
  closeStream();
  hasLineSource = false;
  if (!keepRetry) retried = false;
  index = at;
  autoLine = auto;
  const line = ctx.lines[at];
  const cue = auto && rehearsing() && isMine(line);
  activeSourceKey = cue ? null : sourceKey(line).key;
  // 切到新句时取消不再需要的在途合成;若正好命中已在预取的本句或即将预取的窗口则保留复用
  const keep = new Set([activeSourceKey]);
  if (chainPlayback) {
    for (let i = 0, next = at; i < PREFETCH_AHEAD; i++) {
      next = upcoming(next);
      if (next < 0) break;
      keep.add(sourceKey(ctx.lines[next]).key);
    }
  }
  trimQueue(keep);
  const el = sharedAudio();
  if (!el.paused) el.pause();
  // 在高亮、滚动等同步布局工作之前就发请求。当前句即使还没标到也可以用已有指导开口。
  const request = cue || tooLong(line) ? null : source(line, { refresh });
  showLine(line);
  if (cue) {
    setPhase("cue");
    prefetchAfter(at);
    return;
  }
  if (!request) return handleLongLine(line, at, auto);
  setPhase("loading");
  let ticket;
  try {
    ticket = await request;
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
  // 一拿到地址就让浏览器缓冲。即使预取晚到,也按这张票的停顿减掉取票已用时间。
  if (freshStreams.delete(ticket) && !retried) stream = openMp3Stream(el, ticket.src, fallbackStream);
  if (!stream) el.src = ticket.src;
  el.defaultPlaybackRate = prefs.rate;
  el.playbackRate = prefs.rate;
  hasLineSource = true;
  if (join) {
    const remaining = gapBefore(at, ticket) / prefs.rate - (performance.now() - started);
    if (remaining > 0) {
      await new Promise((resolve) => setTimeout(resolve, remaining));
      if (token !== run) return;
    }
  }
  await playCurrentAudio(token);
}

function handleLongLine(line, at, auto) {
  if (!auto || !chainPlayback) return fail(new Error(`这句超过 ${MAX_TTS_CHARS} 字,暂不支持示范朗读`));
  ctx.onInfo?.(`已跳过「${line.role}」超过 ${MAX_TTS_CHARS} 字的长段落`);
  if (at + 1 >= ctx.lines.length) return setPhase("ended");
  const token = run;
  queueMicrotask(() => {
    if (token === run) void playAt(at + 1, { auto: true, join: true });
  });
}

async function playCurrentAudio(token) {
  setPhase("loading");
  if (stream) {
    await stream.ready;
    if (token !== run) return;
  }
  try {
    await audio.play();
  } catch (error) {
    if (token !== run) return;
    if (error?.name === "NotSupportedError") return recoverPlayback();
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
  const next = chainPlayback ? upcoming(index) : -1;
  if (next >= 0 && ctx.awaitsAnnotation?.(ctx.lines[next].pid)) {
    const nextKey = sourceKey(ctx.lines[next]).key;
    setTimeout(() => {
      if (token !== run || phase !== "playing" || !chainPlayback || upcoming(index) !== next) return;
      if (sourceKey(ctx.lines[next]).key === nextKey) prefetchAfter(index, { due: true });
    }, ANNOTATION_GRACE_MS);
  }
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
        trimQueue(activeSourceKey ? new Set([activeSourceKey]) : null);
        if (phase === "cue") setPhase("ended");
      }
    } else if (act === "rehearse") {
      prefs.rehearse = !prefs.rehearse;
      savePrefs();
      if (!prefs.rehearse && phase === "cue") setPhase("ended");
      if (phase === "playing") prefetchAfter(index);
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
  return phase === "playing" || phase === "loading";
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
  const nextState = phase === "loading" ? (hasLineSource ? "缓冲中…" : "生成中…") : phase === "cue" ? "轮到你了" : phase === "paused" ? "已暂停" : "";
  if (state.textContent !== nextState) state.textContent = nextState;
  bar.classList.toggle("cue", phase === "cue");
  bar.classList.toggle("loading", phase === "loading");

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
  if (next === "ended") {
    closeStream();
    trimQueue();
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
  if (button) setButtonState(button, phase === "playing" ? "playing" : phase === "loading" ? "loading" : phase === "paused" ? "paused" : "idle");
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
  hasLineSource = false;
  activeSourceKey = null;
  trimQueue();
  if (stream) closeStream();
  else if (audio) {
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
  if (!hasLineSource) {
    trimQueue(activeSourceKey ? new Set([activeSourceKey]) : null);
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
  if (phase === "playing" || phase === "cue") prefetchAfter(index, { trimOnly: true });
  syncLineButton();
  renderBar();
}

/** 标注有变化时补预取刚标到的后面几句,不影响已经开播或在途的请求。 */
export function annotationsChanged({ offline = false } = {}) {
  if (ctx && !offline && (phase === "playing" || phase === "cue")) prefetchAfter(index);
}
