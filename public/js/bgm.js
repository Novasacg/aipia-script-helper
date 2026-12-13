import { timeoutSignal } from "./request-signal.js?v=1";
// 公开网页详情含 bgm; /article/v2/:id/detail 没有, /bgmlist?download=1 则要求原站登录。
// 播放地址带有效期,仅在本次打开期间保留,刷新列表重新获取;不改剧本正文或标注缓存。
const AUDIO_ORIGIN = "https://xaudio.aipiaxi.com";
const LOOP_KEY = "pia.bgmLoop";

function normalizeCue(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/^(?:bgm|背景音乐|音乐|配乐)\s*[:：\-—·.\s]*/i, "")
    .replace(/[《》【】[\]()（）「」『』""''·—\-_\s.,，。!！?？]/g, "");
}

function readLoopPref() {
  try { return localStorage.getItem(LOOP_KEY) === "1"; } catch { return false; }
}
function saveLoopPref(on) {
  try { localStorage.setItem(LOOP_KEY, on ? "1" : "0"); } catch { /* ignore */ }
}

function playableTracks(items) {
  const seen = new Set();
  return items.slice(0, 200).flatMap((item, index) => {
    if (!item || typeof item.url !== "string") return [];
    let url;
    try { url = new URL(item.url); } catch { return []; }
    if (url.origin !== AUDIO_ORIGIN || url.username || url.password) return [];
    const id = String(item.id ?? url.pathname);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{
      id, url: url.href,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : `BGM ${index + 1}`,
      seconds: Number.isFinite(item.duration) && item.duration > 0 ? Math.floor(item.duration / 1000) : 0,
    }];
  });
}

function durationLabel(seconds) {
  if (!seconds) return "";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return `${hours ? `${hours}:${String(minutes).padStart(2, "0")}` : minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function createBgmPlayer(panel, { onTracksChange } = {}) {
  // 旧缓存页面可能还没有 BGM 区域。
  if (!panel) return { setScript() {}, clear() {}, stop() {}, refresh() {}, hasTracks: () => false, playByCue: async () => null };
  const list = panel.querySelector(".bgm-list");
  const status = panel.querySelector(".bgm-status");
  const count = panel.querySelector(".bgm-count");
  const refresh = panel.querySelector(".bgm-refresh");
  const loopBtn = panel.querySelector(".bgm-loop");
  const audio = panel.querySelector("audio");
  let scriptId = "";
  let tracks = [];
  let selectedId = null;
  let requestSeq = 0;
  let controller = null;

  const syncLoop = (on) => {
    audio.loop = on;
    if (loopBtn) {
      loopBtn.setAttribute("aria-pressed", String(on));
      loopBtn.title = on ? "已开启单曲循环" : "单曲循环";
    }
  };
  syncLoop(readLoopPref());
  loopBtn?.addEventListener("click", () => {
    const next = !audio.loop;
    syncLoop(next);
    saveLoopPref(next);
  });

  function message(text = "") {
    status.textContent = text;
    status.hidden = !text;
  }

  function syncButtons() {
    for (const [index, button] of [...list.querySelectorAll("button")].entries()) {
      const track = tracks[index];
      const selected = track.id === selectedId;
      const playing = selected && !audio.paused && !audio.ended;
      button.classList.toggle("current", selected);
      button.setAttribute("aria-pressed", String(playing));
      button.setAttribute("aria-label", `${playing ? "暂停" : "播放"} BGM：${track.name}`);
      button.querySelector(".bgm-action").textContent = playing ? "Ⅱ" : "▶";
    }
  }

  function stop() {
    selectedId = null;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    audio.hidden = true;
    syncButtons();
  }

  async function toggle(track) {
    const seq = requestSeq;
    message();
    if (selectedId !== track.id) {
      audio.pause();
      selectedId = track.id;
      audio.src = track.url;
      audio.hidden = false;
    } else if (!audio.paused && !audio.ended) {
      audio.pause();
      syncButtons();
      return "paused";
    }
    syncButtons();
    try {
      await audio.play();
      if (seq !== requestSeq || selectedId !== track.id) return "aborted";
      syncButtons();
      return "playing";
    } catch (error) {
      if (seq !== requestSeq || selectedId !== track.id || error.name === "AbortError") return "aborted";
      audio.pause();
      const blocked = error.name === "NotAllowedError";
      message(blocked
        ? "请点击下方播放器的播放按钮。"
        : "BGM 播放失败，地址可能已过期，请刷新列表后重试。");
      syncButtons();
      return blocked ? "blocked" : "error";
    }
  }

  function renderList() {
    list.replaceChildren();
    count.textContent = tracks.length ? `${tracks.length} 首` : "";
    tracks.forEach((track, index) => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "bgm-track";
      button.title = track.name;
      for (const [className, text] of [
        ["bgm-index", String(index + 1).padStart(2, "0")],
        ["bgm-name", track.name], ["bgm-duration", durationLabel(track.seconds)], ["bgm-action", "▶"],
      ]) {
        const span = document.createElement("span");
        span.className = className;
        span.textContent = text;
        if (className === "bgm-action") span.setAttribute("aria-hidden", "true");
        button.append(span);
      }
      button.addEventListener("click", () => void toggle(track));
      row.append(button);
      list.append(row);
    });
    syncButtons();
    onTracksChange?.(tracks);
  }

  async function load() {
    if (!scriptId) return;
    const seq = ++requestSeq;
    controller?.abort();
    const pending = new AbortController();
    controller = pending;
    stop();
    tracks = [];
    renderList();
    refresh.disabled = true;
    panel.setAttribute("aria-busy", "true");
    message("正在获取 BGM…");
    try {
      // 沿用正文的浏览器直连方式,不向原站发送本站的登录令牌或 Cookie。
      const response = await fetch(`https://api.aipiaxi.com/article/v1/web/${encodeURIComponent(scriptId)}/detail?preview=0`, {
        headers: { accept: "application/json" },
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
        signal: timeoutSignal(20_000, pending.signal),
      });
      if (!response.ok) throw new Error("upstream unavailable");
      const result = await response.json();
      if (seq !== requestSeq) return;
      if ((result.r !== undefined && Number(result.r) !== 0)
        || String(result.data?.id) !== scriptId || !Array.isArray(result.data?.bgm)) {
        throw new Error("invalid BGM response");
      }
      tracks = playableTracks(result.data.bgm);
      renderList();
      message(tracks.length ? "" : result.data.bgm.length
        ? "原站的 BGM 地址暂不可播放，请稍后刷新。" : "这个剧本暂无 BGM。");
    } catch {
      if (seq !== requestSeq || pending.signal.aborted) return;
      message("BGM 加载失败，请刷新重试；原站受限的剧本需在原站查看。");
    } finally {
      if (seq === requestSeq) {
        controller = null;
        refresh.disabled = false;
        panel.removeAttribute("aria-busy");
      }
    }
  }

  function clear() {
    ++requestSeq;
    controller?.abort();
    controller = null;
    stop();
    scriptId = "";
    tracks = [];
    renderList();
    message();
    panel.hidden = true;
    panel.removeAttribute("aria-busy");
    refresh.disabled = false;
  }

  refresh.addEventListener("click", () => void load());
  for (const event of ["play", "pause", "ended"]) audio.addEventListener(event, syncButtons);
  audio.addEventListener("error", () => {
    if (!selectedId || !audio.error) return;
    audio.pause();
    message("BGM 播放失败，地址可能已过期，请刷新列表后重试。");
  });

  function matchTrack(cueText) {
    if (!tracks.length) return null;
    const raw = String(cueText ?? "").trim();
    const norm = normalizeCue(raw);
    if (norm) {
      const exact = tracks.find((t) => normalizeCue(t.name) === norm);
      if (exact) return exact;
    }
    const explicitNum = raw.match(/(?:bgm|背景音乐|音乐|配乐|第)\s*[:：\-—·.\s]*0*(\d{1,3})\b/i) ?? raw.match(/^0*(\d{1,3})$/);
    if (explicitNum) {
      const n = Number(explicitNum[1]);
      // 先找曲名中明确标了「BGM2 / BGM:2 / BGM 02 / 02.」的曲目,避免纯数字「2」误撞「2026开场·BGM1」
      const tagged = tracks.find((t) => {
        const m = t.name.match(/(?:bgm|背景音乐|音乐|配乐|第)\s*[:：\-—·.\s]*0*(\d{1,3})(?:\D|$)/i) ?? t.name.match(/^0*(\d{1,3})(?:[\s.、\-—_]|$)/);
        return m && Number(m[1]) === n;
      });
      if (tagged) return tagged;
      if (n >= 1 && n <= tracks.length) return tracks[n - 1];
    }
    if (norm && !/^\d+$/.test(norm) && norm.length >= 2) {
      const contains = tracks.find((t) => {
        const tn = normalizeCue(t.name);
        return tn && tn.length >= 2 && (tn.includes(norm) || norm.includes(tn));
      });
      if (contains) return contains;
    }
    const fallbackNum = raw.match(/^0*(\d{1,3})\b/);
    if (fallbackNum) {
      const idx = Number(fallbackNum[1]) - 1;
      if (idx >= 0 && idx < tracks.length) return tracks[idx];
    }
    return null;
  }

  async function playByCue(cueText) {
    const track = matchTrack(cueText);
    if (!track) return null;
    const state = await toggle(track);
    return { track, state };
  }

  return {
    clear, stop,
    refresh: (expectedId = scriptId) => { if (String(expectedId) === scriptId) void load(); },
    hasTracks: () => tracks.length > 0,
    playByCue,
    setScript(doc) {
      clear();
      if (!doc || doc.source === "upload" || !/^\d+$/.test(String(doc.id))) return;
      scriptId = String(doc.id);
      panel.hidden = false;
      void load();
    },
  };
}
