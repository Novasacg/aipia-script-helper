import { tokenSignature } from "./session.js?v=4";
import { api } from "./api.js?v=44";
import { getToken } from "./settings.js?v=10";
import { appendStatusBadges, bookFace, clearFailedCovers, updateCover } from "./book-cover.js?v=6";
import * as shelfFilter from "./library-filter.js?v=6";

const SHELF_CACHE_KEY = "pia.shelfCache.v1";
const SHELF_CACHE_META_KEY = "pia.shelfCacheMeta";
const TAG_VOCAB_CACHE_KEY = "pia.tagVocab.v1";
const SHELF_CACHE_MAX_ITEMS = 1500;
const SHELF_CACHE_MAX_CHARS = 512 * 1024;
const INITIAL_RENDER_BATCH = 36;
const CHUNK_RENDER_SIZE = 60;

const delIconTemplate = (() => {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "ui-icon");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", "0 0 24 24");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M7 7l10 10M17 7 7 17");
  svg.append(path);
  return svg;
})();

/** 识别本站分享链接，或服务端支持的爱Pia戏本号及详情页链接(支持分享文案/全角数字/无协议头链接)。 */
function normalizeDigits(text) {
  return text.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}
function parseScriptUrl(raw) {
  let candidate = raw;
  if (/^(?:www\.|m\.)?aipiaxi\.com\//i.test(candidate)) candidate = `https://${candidate}`;
  try {
    const u = new URL(candidate);
    if (u.origin === location.origin && u.pathname === "/") {
      const id = decodeURIComponent(u.hash.slice(1));
      return /^[\w-]{1,64}$/.test(id) ? { id, shared: true } : null;
    }
    if (!["aipiaxi.com", "www.aipiaxi.com", "m.aipiaxi.com"].includes(u.hostname)) return null;
    const m = u.pathname.match(/^\/article-detail\/(\d+)/) ??
      u.pathname.match(/^\/article\/(\d+)\/detail/) ??
      u.pathname.match(/^\/Index\/post\/id\/(\d+)/i);
    return m && m[1].length <= 64 ? { id: m[1] } : null;
  } catch {
    return null;
  }
}
export function scriptRef(input) {
  const s = normalizeDigits(String(input ?? "")).trim();
  if (!s) return null;
  if (/^\d{1,64}$/.test(s)) return { id: s };
  const direct = parseScriptUrl(s);
  if (direct) return direct;
  // 分享文案中嵌入的 URL(如「《剧名》https://www.aipiaxi.com/article-detail/123456」)
  const urlMatch = s.match(/https?:\/\/[^\s"'<>]+/i) ?? s.match(/(?:www\.|m\.)?aipiaxi\.com\/[^\s"'<>]+/i);
  if (urlMatch) {
    const cleaned = urlMatch[0].replace(/[，。,.;；!！?？)）\]】》"'`]+$/, "");
    const fromUrl = parseScriptUrl(cleaned);
    if (fromUrl) return fromUrl;
  }
  const idMatch = s.match(/(?:本号|剧本号|剧号|房间号|ID)\s*[:：#]?\s*(\d{3,})/i);
  if (idMatch && idMatch[1].length <= 64) return { id: idMatch[1] };
  return null;
}

export function validReadPos(pos) {
  return pos && Number.isInteger(pos.i) && pos.i >= 0 && Number.isInteger(pos.p) && pos.p >= 0 && pos.p <= 100
    ? { i: pos.i, p: pos.p }
    : null;
}

export function createShelf({
  $, on, appState, currentScriptId, currentView, clearCurrent, setView, showStatus, isAbortError, fetchScript, openFromLibrary, openOnboarding, syncChipFade,
}) {
  const loadingRows = Array.from($("script-list").children);
  let listRequestSeq = 0;
  let coversDuringListRequest = null;
  let progressDuringListRequest = null;
  let sortedItems = null;
  let sortedSource = null;
  let listedItems = [];
  const renderedRows = new Map();
  let libraryItems = null; // 最近一次拉到的书架;null = 还没加载
  let libraryStatus = "loading"; // loading | error | ready
  let libraryError = "";
  let shelfActivitySeq = 0;
  let shelfRemoving = false;
  let cachedListEtag = "";
  let hydratedFromCache = false;
  let shelfCacheSaveTimer = 0;
  let renderSeq = 0;
  let renderFrame = 0;
  let stopRestoreScroll = null;
  const listEl = $("script-list");
  const viewSwitch = $("shelf-views");

  function clearShelfCache() {
    clearTimeout(shelfCacheSaveTimer);
    shelfCacheSaveTimer = 0;
    cachedListEtag = "";
    hydratedFromCache = false;
    try {
      localStorage.removeItem(SHELF_CACHE_KEY);
      localStorage.removeItem(SHELF_CACHE_META_KEY);
    } catch {}
  }

  function saveShelfCache(items, etag = cachedListEtag) {
    clearTimeout(shelfCacheSaveTimer);
    shelfCacheSaveTimer = 0;
    const sig = tokenSignature(getToken());
    if (!sig || !Array.isArray(items) || items.length > SHELF_CACHE_MAX_ITEMS) {
      clearShelfCache();
      return;
    }
    const cleanEtag = typeof etag === "string" ? etag : "";
    try {
      const payload = JSON.stringify({ sig, etag: cleanEtag, items });
      if (payload.length > SHELF_CACHE_MAX_CHARS) {
        clearShelfCache();
        return;
      }
      localStorage.setItem(SHELF_CACHE_KEY, payload);
      localStorage.setItem(SHELF_CACHE_META_KEY, JSON.stringify({ sig, etag: cleanEtag }));
    } catch {
      clearShelfCache();
    }
  }

  function scheduleShelfCacheSave(items, etag, delayMs = 0) {
    clearTimeout(shelfCacheSaveTimer);
    shelfCacheSaveTimer = setTimeout(() => {
      shelfCacheSaveTimer = 0;
      if (libraryItems === items) saveShelfCache(items, etag);
    }, delayMs);
  }

  function invalidateShelfEtag({ immediate = false } = {}) {
    cachedListEtag = "";
    try { localStorage.removeItem(SHELF_CACHE_META_KEY); } catch {}
    if (!libraryItems) return;
    if (immediate) {
      saveShelfCache(libraryItems, "");
      return;
    }
    scheduleShelfCacheSave(libraryItems, "", 1500);
  }

  function hydrateCache({ render = true } = {}) {
    try {
      const rawVocab = localStorage.getItem(TAG_VOCAB_CACHE_KEY);
      if (rawVocab && !shelfFilter.vocabulary()) shelfFilter.setVocabulary(JSON.parse(rawVocab), { pruneUrl: false });
    } catch {}
    const sig = tokenSignature(getToken());
    if (!sig) return false;
    try {
      const raw = localStorage.getItem(SHELF_CACHE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.sig !== sig || !Array.isArray(parsed.items)) return false;
      const etag = typeof parsed.etag === "string" ? parsed.etag : "";
      libraryItems = parsed.items;
      libraryStatus = "ready";
      libraryError = "";
      cachedListEtag = etag;
      hydratedFromCache = true;
      syncCloudReadingFromList(libraryItems);
      if (render) renderLibrary();
      return true;
    } catch {
      clearShelfCache();
      return false;
    }
  }

  function cancelPendingRender() {
    renderSeq++;
    if (renderFrame) {
      cancelAnimationFrame(renderFrame);
      renderFrame = 0;
    }
    stopRestoreScroll?.();
    stopRestoreScroll = null;
  }
  function setShelfView(view) {
    listEl.dataset.view = view === "list" ? "list" : "cover";
    for (const button of viewSwitch.children) {
      const selected = button.value === listEl.dataset.view;
      button.setAttribute("aria-checked", String(selected));
      button.tabIndex = selected ? 0 : -1;
    }
  }
  try { setShelfView(localStorage.getItem("pia.shelfView")); } catch { setShelfView("cover"); }

  let coverSync = null;
  let coverSyncPromise = null;
  let coverSyncSessionSeq = 0;

  function hasCoverCandidates(items) {
    return Boolean(
      items?.some((item) => item.cover === undefined && item.source !== "upload" && /^\d+$/.test(item.id)),
    );
  }

  function syncCovers(items = libraryItems, ul = listEl) {
    if (!appState.readerUnlocked || !getToken() || currentView() !== "library") return;
    if (!items?.length) return coverSync?.pause();
    if (!hasCoverCandidates(items)) {
      coverSync?.update([], ul);
      return;
    }
    if (coverSync) {
      coverSync.update(items, ul);
      return;
    }
    if (coverSyncPromise) return;
    const seq = coverSyncSessionSeq;
    coverSyncPromise = import("./cover-sync.js?v=5").then(({ createCoverSync }) => {
      coverSyncPromise = null;
      if (seq !== coverSyncSessionSeq || !appState.readerUnlocked || !getToken()) return;
      coverSync = createCoverSync({
        api,
        session: () => appState.readerUnlocked && getToken(),
        apply(id, cover) {
          const item = libraryItems?.find((entry) => String(entry.id) === id);
          if (!item) return;
          item.cover = cover;
          coversDuringListRequest?.set(id, cover);
          invalidateShelfEtag();
          const row = listEl.querySelector(`li[data-id="${CSS.escape(id)}"]`);
          if (row) updateCover(row.querySelector(".cover"), item, { mini: listEl.dataset.view !== "cover" });
          const mini = $("continue-cover");
          if (mini.dataset.id === id) updateCover(mini.firstElementChild, item, { mini: true, eager: true });
        },
      });
      if (libraryItems && currentView() === "library") coverSync.update(listedItems, listEl);
    }).catch(() => {
      coverSyncPromise = null;
    });
  }
  // 书架「管理」模式:点行是勾选、不是打开;勾选的本号
  let shelfManaging = false;
  const shelfPicked = new Set();

  /* ── 云端阅读状态(最近阅读时间 + 阅读位置):完全存于服务端书架,内存仅做乐观更新与同页防乱序 ── */
  const cloudReading = new Map(); // id -> { lastReadAt: string | null, readPos: { i, p } | null }
  const pendingProgress = new Map();
  const unsyncedProgress = new Map(); // id -> { readPos, lastReadAt, seq }
  const confirmedProgressSeq = new Map(); // id -> highest server-confirmed seq in this page session
  const progressClientSession = (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
    ? crypto.randomUUID().slice(0, 16)
    : `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const progressSeqs = new Map(); // id -> monotonic seq in this page session
  let lastListSyncAt = 0;

  const parseTimeMs = (iso) => (typeof iso === "string" && iso ? Date.parse(iso) || 0 : 0);

  function readPosOf(id) {
    const rec = cloudReading.get(String(id));
    if (rec) return rec.readPos;
    const item = libraryItems?.find((entry) => String(entry.id) === String(id));
    return validReadPos(item?.readPos);
  }

  function lastReadMsOf(item) {
    const rec = cloudReading.get(String(item.id));
    return parseTimeMs(rec?.lastReadAt ?? item.lastReadAt);
  }

  function activityMsOf(item) {
    return Math.max(lastReadMsOf(item), parseTimeMs(item.addedAt));
  }

  function applyReadingToLibraryItem(id, { lastReadAt, readPos }) {
    const key = String(id);
    const prev = cloudReading.get(key);
    const nextRec = {
      lastReadAt: lastReadAt !== undefined ? (typeof lastReadAt === "string" && lastReadAt ? lastReadAt : null) : (prev?.lastReadAt ?? null),
      readPos: readPos !== undefined ? validReadPos(readPos) : (prev?.readPos ?? null),
    };
    if (prev?.lastReadAt !== nextRec.lastReadAt) sortedItems = null;
    cloudReading.set(key, nextRec);
    progressDuringListRequest?.set(key, nextRec);
    const item = libraryItems?.find((entry) => String(entry.id) === key);
    if (item) {
      if (nextRec.lastReadAt) item.lastReadAt = nextRec.lastReadAt;
      else delete item.lastReadAt;
      if (nextRec.readPos) item.readPos = nextRec.readPos;
      else delete item.readPos;
      invalidateShelfEtag();
    }
    return nextRec;
  }

  function syncCloudReadingFromList(list) {
    const keepIds = new Set();
    const activeId = currentScriptId() ? String(currentScriptId()) : "";
    let patched = false;
    for (const item of list) {
      const key = String(item.id);
      keepIds.add(key);
      const pending = progressDuringListRequest?.get(key) ?? pendingProgress.get(key) ?? unsyncedProgress.get(key);
      if (pending) {
        // 刚保存的进度还在发往云端:保留本页较新值,避免较早出发的列表响应把界面闪回旧进度
        if (pending.lastReadAt) item.lastReadAt = pending.lastReadAt;
        else delete item.lastReadAt;
        if (pending.readPos) item.readPos = pending.readPos;
        else delete item.readPos;
        cloudReading.set(key, { lastReadAt: pending.lastReadAt, readPos: pending.readPos });
        patched = true;
        continue;
      }
      const existing = cloudReading.get(key);
      const serverReadAt = typeof item.lastReadAt === "string" && item.lastReadAt ? item.lastReadAt : null;
      const serverPos = validReadPos(item.readPos);
      if (activeId && key === activeId && existing && parseTimeMs(existing.lastReadAt) > parseTimeMs(serverReadAt)) {
        // 启动并行预取时 GET /api/scripts/:id 可能先于旧的 GET /api/scripts 返回:保留更新的打开时间
        item.lastReadAt = existing.lastReadAt;
        if (existing.readPos) item.readPos = existing.readPos;
        patched = true;
        continue;
      }
      cloudReading.set(key, { lastReadAt: serverReadAt, readPos: serverPos });
    }
    for (const key of Array.from(cloudReading.keys())) {
      if (!keepIds.has(key) && !pendingProgress.has(key) && key !== activeId) {
        cloudReading.delete(key);
      }
    }
    return patched;
  }

  function clearCloudReadingFor(ids) {
    for (const rawId of ids) {
      const key = String(rawId);
      cloudReading.delete(key);
      progressDuringListRequest?.delete(key);
      pendingProgress.delete(key);
      unsyncedProgress.delete(key);
      confirmedProgressSeq.delete(key);
    }
  }

  function snapshotOf(full) {
    const key = String(full.id);
    const rec = cloudReading.get(key);
    const readPos = rec?.readPos ?? validReadPos(full.readPos);
    const lastReadAt = rec?.lastReadAt ?? (typeof full.lastReadAt === "string" && full.lastReadAt ? full.lastReadAt : undefined);
    return {
      id: full.id,
      ...(typeof full.addedAt === "string" && full.addedAt ? { addedAt: full.addedAt } : {}),
      ...(lastReadAt ? { lastReadAt } : {}),
      ...(readPos ? { readPos } : {}),
    };
  }

  function maybeClearPending(key, state) {
    const cur = pendingProgress.get(key);
    if (cur === state && !cur.inFlight && cur.keepaliveInFlight === 0 && !cur.queued && cur.settledSeq >= cur.seq) {
      pendingProgress.delete(key);
    }
  }

  function markProgressConfirmed(key, seq) {
    confirmedProgressSeq.set(key, Math.max(confirmedProgressSeq.get(key) ?? 0, seq));
    const unsynced = unsyncedProgress.get(key);
    if (unsynced && seq >= unsynced.seq) unsyncedProgress.delete(key);
  }

  function markProgressFailed(key, seq, pos, lastReadAt) {
    // 已有更新序号落盘或已发出更新进度时,丢弃过期失败记录,避免联网重试把进度倒退
    if (seq <= (confirmedProgressSeq.get(key) ?? 0)) return;
    if (seq < (progressSeqs.get(key) ?? 0)) return;
    const prev = unsyncedProgress.get(key);
    if (!prev || seq >= prev.seq) unsyncedProgress.set(key, { readPos: pos, lastReadAt, seq });
  }

  function hasUnsyncedProgress(id) {
    return unsyncedProgress.has(String(id));
  }

  function hasUnconfirmedProgress(id) {
    const key = String(id);
    if (unsyncedProgress.has(key)) return true;
    const pending = pendingProgress.get(key);
    if (!pending) return false;
    // 最新序号已通过 keepalive 发出时不再重复触发(例如 goLibrary -> clearCurrent 连续调用)
    if (pending.keepaliveSeq >= pending.seq) return false;
    return Boolean(pending.inFlight || pending.queued || pending.seq > (confirmedProgressSeq.get(key) ?? 0));
  }

  function retryPendingProgress() {
    if (!appState.readerUnlocked || !getToken() || !unsyncedProgress.size) return;
    for (const [key, entry] of Array.from(unsyncedProgress.entries())) {
      if (entry.seq !== progressSeqs.get(key) || entry.seq <= (confirmedProgressSeq.get(key) ?? 0)) {
        unsyncedProgress.delete(key);
        continue;
      }
      if (pendingProgress.has(key)) continue;
      saveCloudProgress(key, entry.readPos);
    }
  }

  function saveCloudProgress(id, pos, { keepalive = false } = {}) {
    const clean = validReadPos(pos);
    if (!clean || !appState.readerUnlocked || !getToken()) return;
    const key = String(id);
    let state = pendingProgress.get(key);
    // 一次位置变更只分配一个序号。离线重发、离页 keepalive 均沿用它。
    const last = state ?? unsyncedProgress.get(key);
    const retry = last && last.seq === progressSeqs.get(key) &&
      last.readPos.i === clean.i && last.readPos.p === clean.p;
    if (retry && state && (!keepalive || state.keepaliveSeq === state.seq)) return;
    const seq = retry ? last.seq : (progressSeqs.get(key) ?? 0) + 1;
    progressSeqs.set(key, seq);
    unsyncedProgress.delete(key);
    const nowIso = retry ? last.lastReadAt : new Date().toISOString();
    applyReadingToLibraryItem(key, { lastReadAt: nowIso, readPos: clean });

    if (!state) {
      state = { seq: 0, settledSeq: 0, keepaliveSeq: 0, inFlight: false, keepaliveInFlight: 0, queued: null, readPos: clean, lastReadAt: nowIso };
      pendingProgress.set(key, state);
    }
    state.seq = seq;
    state.readPos = clean;
    state.lastReadAt = nowIso;
    const payload = (targetPos, targetSeq) => ({
      ...targetPos,
      clientSession: progressClientSession,
      clientSeq: targetSeq,
    });

    if (keepalive) {
      // 返回书架 / 切后台 / 关闭页面时用 keepalive 直发,不等前序请求排队,确保云端落盘
      state.queued = null;
      state.keepaliveSeq = seq;
      state.keepaliveInFlight += 1;
      void api.saveReadProgress(key, payload(clean, seq), { keepalive: true }).then((res) => {
        if (res?.ok) markProgressConfirmed(key, seq);
        const cur = pendingProgress.get(key);
        if (cur === state && cur.seq === seq && res?.ok) {
          applyReadingToLibraryItem(key, { lastReadAt: res.lastReadAt ?? nowIso, readPos: res.readPos ?? clean });
        }
      }).catch(() => {
        if (pendingProgress.get(key) === state) markProgressFailed(key, seq, clean, nowIso);
      }).finally(() => {
        state.keepaliveInFlight = Math.max(0, state.keepaliveInFlight - 1);
        state.settledSeq = Math.max(state.settledSeq, seq);
        maybeClearPending(key, state);
      });
      return;
    }

    if (state.inFlight) {
      state.queued = clean;
      return;
    }
    state.inFlight = true;
    const pump = async (targetPos, targetSeq) => {
      try {
        const res = await api.saveReadProgress(key, payload(targetPos, targetSeq));
        if (res?.ok) markProgressConfirmed(key, targetSeq);
        const cur = pendingProgress.get(key);
        if (cur === state && cur.seq === targetSeq && res?.ok) {
          applyReadingToLibraryItem(key, { lastReadAt: res.lastReadAt ?? cur.lastReadAt, readPos: res.readPos ?? targetPos });
        }
      } catch {
        if (pendingProgress.get(key) === state) markProgressFailed(key, targetSeq, targetPos, state.lastReadAt);
        /* 离线或偶发网络波动不打断阅读;网络恢复或离页时自动重发 */
      }
      const cur = pendingProgress.get(key);
      state.settledSeq = Math.max(state.settledSeq, targetSeq);
      if (cur !== state) return;
      if (cur.queued) {
        const nextPos = cur.queued;
        const nextSeq = cur.seq;
        cur.queued = null;
        await pump(nextPos, nextSeq);
        return;
      }
      cur.inFlight = false;
      maybeClearPending(key, state);
    };
    void pump(clean, seq);
  }

  /** 最近打开或刚加入书架的排最前(与服务端 listLibrary 排序规则一致) */
  function sortedLibrary() {
    if (!libraryItems) return [];
    if (sortedItems && sortedSource === libraryItems) return sortedItems;
    sortedSource = libraryItems;
    sortedItems = libraryItems
      .map((item, index) => ({
        item,
        index,
        at: activityMsOf(item),
        hasRead: lastReadMsOf(item) > 0 ? 1 : 0,
      }))
      .sort((a, b) => b.at - a.at || b.hasRead - a.hasRead || a.index - b.index)
      .map(({ item }) => item);
    return sortedItems;
  }

  /** 只按搜索框过滤(不含分类筛选):支持剧名、本号、角色名和标签 */
  function librarySearchMatches(query, ref) {
    const items = sortedLibrary();
    if (!query) return items;
    if (ref) return items.filter((item) => String(item.id) === ref.id);
    const q = query.toLowerCase();
    return items.filter((item) =>
      item.title.toLowerCase().includes(q) ||
      String(item.id).includes(q) ||
      (Array.isArray(item.roleNames) && item.roleNames.some((r) => String(r).toLowerCase().includes(q))) ||
      shelfFilter.tagText(item.tags).toLowerCase().includes(q),
    );
  }

  /** 搜索 + 分类筛选;本号/链接精确查找不受筛选影响 */
  function computeListing() {
    const query = $("script-url").value.trim();
    const ref = query ? scriptRef(query) : null;
    const searched = librarySearchMatches(query, ref);
    const items = ref || !shelfFilter.filterActive() ? searched : searched.filter(shelfFilter.itemPasses);
    return { query, ref, searched, items };
  }

  function libraryMatches() {
    return computeListing().items;
  }

  function syncOmni({ query, ref, searched, items } = computeListing()) {
    const btn = $("btn-fetch");
    const hint = $("omni-hint");
    $("omni-clear").hidden = !$("script-url").value;
    if (btn.dataset.busy) return;
    const filtering = shelfFilter.filterActive() && Boolean(libraryItems);
    const label = filtering ? shelfFilter.filterLabel() : "";
    if (!query) {
      btn.textContent = "添加";
      btn.disabled = false;
      hint.textContent = filtering ? `筛选「${label}」:${items.length} 个` : "";
    } else if (ref) {
      const owned = searched[0];
      btn.textContent = owned || ref.shared ? "打开" : "添加";
      btn.disabled = false;
      const outside = owned && filtering && !shelfFilter.itemPasses(owned) ? "(不在当前筛选内)" : "";
      hint.textContent = owned ? `本号 ${ref.id} 已在书架${outside},回车直接打开`
        : ref.shared ? "回车打开分享的剧本并加入书架" : `回车添加本号 ${ref.id}`;
    } else {
      const count = items.length;
      btn.textContent = "打开";
      btn.disabled = count === 0;
      if (filtering) {
        const all = searched.length;
        hint.textContent = count
          ? `在「${label}」中找到 ${count} 个,回车打开第一个`
          : all
            ? `当前筛选下没有匹配,全部书架里有 ${all} 个`
            : "书架里没有匹配的剧本。添加新剧本请粘贴剧本本号或链接";
      } else {
        hint.textContent = count
          ? `书架里找到 ${count} 个,回车打开第一个`
          : "书架里没有匹配的剧本。添加新剧本请粘贴剧本本号或链接";
      }
    }
  }

  /** 「3 小时前」这类粗略时间,书架上够用了 */
  function timeAgo(ts) {
    const minutes = Math.round((Date.now() - ts) / 60000);
    if (minutes < 2) return "刚刚";
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    const days = Math.round(hours / 24);
    return days < 30 ? `${days} 天前` : new Date(ts).toLocaleDateString("zh-CN");
  }

  /** 书架顶部的「继续阅读」:云端最近读到一半的那本,一键接着读 */
  function renderContinueCard() {
    const card = $("continue-card");
    const query = $("script-url").value.trim();
    let last = null;
    let lastAt = 0;
    if (!query && !shelfFilter.filterActive() && libraryItems) {
      for (const item of libraryItems) {
        const readAt = lastReadMsOf(item);
        if (!readAt) continue;
        const pos = readPosOf(item.id);
        if (!pos || pos.p < 3 || pos.p >= 97) continue;
        if (readAt > lastAt) {
          last = item;
          lastAt = readAt;
        }
      }
    }
    const pos = last ? readPosOf(last.id) : null;
    card.hidden = !pos;
    if (card.hidden) return;
    card.href = `#${encodeURIComponent(last.id)}`;
    card.onclick = (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      appState.enteredFromLibrary = true;
      if (location.hash === event.currentTarget.hash) {
        event.preventDefault();
        openFromLibrary(event.currentTarget.hash.slice(1));
      }
    };
    const mini = $("continue-cover");
    mini.dataset.id = String(last.id);
    mini.replaceChildren(bookFace(last, { mini: true, eager: true, highPriority: true }));
    $("continue-title").textContent = last.title;
    $("continue-meta").textContent = `读到 ${pos.p}% · ${timeAgo(lastAt)}`;
    $("continue-progress").style.width = `${pos.p}%`;
  }

  function renderLibrary({ restoreScrollY = null } = {}) {
    cancelPendingRender();
    // 阅读器直链或正在阅读时书架处于 display:none,推迟到回到书架再绘,避免隐藏封面与正文争抢带宽
    if (currentView() !== "library") return;
    const myRenderSeq = renderSeq;
    renderContinueCard();
    const ul = $("script-list");
    // 重绘会换掉节点:记住键盘焦点停在哪一本的哪个按钮上(以及在列表中的位置,删本后可落到下一本),画完放回去
    const active = document.activeElement;
    const focusedRow = active instanceof Element ? active.closest("#script-list li[data-id]") : null;
    const focusedIndex = focusedRow ? [...ul.children].indexOf(focusedRow) : -1;
    const focusPart = active?.classList?.contains("del") ? ".del" : ".grow";
    ul.textContent = "";
    renderedRows.clear();
    const listing = computeListing();
    const { items } = listing;
    listedItems = items;
    renderShelfFilter(listing);
    syncOmni(listing);
    const filtering = shelfFilter.filterActive();
    $("shelf-count").textContent = !libraryItems?.length
      ? ""
      : filtering ? `${items.length} / ${libraryItems.length}` : String(libraryItems.length);
    viewSwitch.hidden = !libraryItems?.length;
    const empty = (text, actions = []) => {
      const li = document.createElement("li");
      li.className = "empty";
      if (libraryItems?.length === 0) {
        li.classList.add("empty-shelf");
        const mark = document.createElement("span");
        mark.className = "empty-mark";
        mark.setAttribute("aria-hidden", "true");
        mark.textContent = "「」";
        li.append(mark);
      }
      const message = document.createElement("span");
      message.textContent = text;
      li.append(message);
      const group = document.createElement("div");
      group.className = "empty-actions";
      for (const [label, action] of actions) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "chip-btn empty-action";
        b.textContent = label;
        b.onclick = action;
        group.append(b);
      }
      if (actions.length) li.append(group);
      ul.append(li);
      syncCovers([], ul);
    };
    if (!libraryItems?.length && shelfManaging) setShelfManaging(false);
    renderShelfManage(items);
    if (!libraryItems) {
      if (libraryStatus === "error") {
        return empty(`书架加载失败:${libraryError}`, [["重试", () => void refreshList(null, { manual: true })]]);
      }
      ul.append(...loadingRows);
      return;
    }
    if (!libraryItems.length) {
      const actions = [];
      if (openOnboarding) actions.push(["查看新手引导", event => openOnboarding({ restoreTo: event.currentTarget })]);
      actions.push(["导入本地文档", () => $("file-input").click()]);
      return empty("书架还是空的。在上面粘贴剧本链接或本号，或导入本地文档，剧本就会出现在这里", actions);
    }

    if (!items.length) {
      if (!filtering) return empty("没有匹配的剧本");
      const clear = ["清除筛选", () => { shelfFilter.clearFilter(); renderLibrary(); $("script-list").querySelector("a.grow")?.focus(); }];
      const query = $("script-url").value.trim();
      if (!query) return empty(`没有「${shelfFilter.filterLabel()}」的剧本`, [clear]);
      return empty("没有匹配的剧本", [clear, ["清空搜索", () => { $("script-url").value = ""; renderLibrary(); $("script-url").focus(); }]]);
    }
    const syncLimit = focusedIndex >= 0
      ? Math.min(items.length, Math.max(INITIAL_RENDER_BATCH, focusedIndex + 12))
      : Math.min(items.length, INITIAL_RENDER_BATCH);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < syncLimit; i++) frag.append(libraryRow(items[i], i));
    ul.append(frag);
    syncCovers(items, ul);
    if (focusedRow) {
      const rows = [...ul.children];
      const row = rows.find((li) => li.dataset.id === focusedRow.dataset.id)
        ?? rows[Math.min(focusedIndex, rows.length - 1)];
      if (row) {
        (row.querySelector(focusPart) ?? row.querySelector(".grow"))?.focus({ preventScroll: true });
      } else {
        $("script-url")?.focus({ preventScroll: true });
      }
    }
    const wantScrollY = typeof restoreScrollY === "number" && restoreScrollY > 0 ? restoreScrollY : null;
    let restorePending = wantScrollY !== null;
    const clearScrollWatch = () => {
      restorePending = false;
      stopRestoreScroll?.();
      stopRestoreScroll = null;
    };
    const applyRestoreScroll = (finalBatch) => {
      if (!restorePending || myRenderSeq !== renderSeq || currentView() !== "library") return;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - innerHeight);
      if (maxScroll >= wantScrollY || finalBatch) {
        scrollTo(0, wantScrollY);
        clearScrollWatch();
      }
    };
    if (restorePending) {
      const cancelOnUserInput = () => clearScrollWatch();
      window.addEventListener("wheel", cancelOnUserInput, { passive: true, once: true });
      window.addEventListener("touchstart", cancelOnUserInput, { passive: true, once: true });
      window.addEventListener("pointerdown", cancelOnUserInput, { passive: true, once: true });
      stopRestoreScroll = () => {
        window.removeEventListener("wheel", cancelOnUserInput);
        window.removeEventListener("touchstart", cancelOnUserInput);
        window.removeEventListener("pointerdown", cancelOnUserInput);
      };
      requestAnimationFrame(() => applyRestoreScroll(syncLimit >= items.length));
    }
    if (syncLimit < items.length) {
      let offset = syncLimit;
      const appendNextChunk = () => {
        renderFrame = 0;
        if (myRenderSeq !== renderSeq || currentView() !== "library") return;
        const end = Math.min(items.length, offset + CHUNK_RENDER_SIZE);
        const batchFrag = document.createDocumentFragment();
        const added = [];
        for (let i = offset; i < end; i++) {
          const row = libraryRow(items[i], i);
          added.push(row);
          batchFrag.append(row);
        }
        ul.append(batchFrag);
        coverSync?.observeRows(added);
        offset = end;
        applyRestoreScroll(offset >= items.length);
        if (offset < items.length) renderFrame = requestAnimationFrame(appendNextChunk);
      };
      renderFrame = requestAnimationFrame(appendNextChunk);
    }
  }

  function renderShelfFilter(listing) {
    const panel = $("shelf-filter");
    const toggle = $("btn-filter");
    const summary = $("shelf-active-filters");
    const hasItems = Boolean(libraryItems?.length && shelfFilter.vocabulary());
    const open = hasItems && toggle.getAttribute("aria-expanded") === "true";
    toggle.hidden = !hasItems;
    toggle.setAttribute("aria-expanded", String(open));
    panel.dataset.open = String(open);
    const selections = hasItems ? shelfFilter.activeSelections() : [];
    const n = selections.length;
    toggle.textContent = n ? `筛选 · ${n}` : "筛选";
    toggle.setAttribute("aria-label", n ? `筛选,已选 ${n} 项` : "筛选");
    if (n) toggle.dataset.active = "true";
    else delete toggle.dataset.active;
    summary.hidden = open || !n;
    summary.replaceChildren();
    if (!summary.hidden) {
      const addAction = (label, action, ariaLabel) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "chip-btn";
        button.textContent = label;
        if (ariaLabel) button.setAttribute("aria-label", ariaLabel);
        button.onclick = () => {
          shelfActivitySeq++;
          action();
          renderLibrary();
          (summary.firstElementChild ?? toggle).focus({ preventScroll: true });
        };
        summary.append(button);
      };
      for (const { dim, key, label } of selections) {
        addAction(`${label} ×`, () => shelfFilter.removeSelection(dim, key), `移除${label}筛选`);
      }
      addAction("清除筛选", shelfFilter.clearFilter);
    }

    if (!open) {
      panel.hidden = true;
      return;
    }
    const { ref, searched } = listing ?? computeListing();
    const pool = ref ? libraryItems : searched;
    shelfFilter.renderFilter(panel, pool, () => { shelfActivitySeq++; renderLibrary(); }, { allItems: libraryItems });
    panel.querySelectorAll(".facet-chips").forEach(syncChipFade);
  }

  function libraryRow(item, index = 0) {
    const li = document.createElement("li");
    li.dataset.id = item.id;
    renderedRows.set(item.id, li);

    const grow = document.createElement("a");
    grow.className = "grow";
    grow.href = `#${encodeURIComponent(item.id)}`;
    // 用浏览器原生的 hash 跳转(可新标签打开、可后退);hashchange 负责打开
    grow.onclick = (event) => {
      if (shelfManaging) {
        event.preventDefault();
        toggleShelfPick(item.id);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      appState.enteredFromLibrary = true;
      if (location.hash === event.currentTarget.hash) {
        event.preventDefault();
        openFromLibrary(event.currentTarget.hash.slice(1));
      }
    };
    const coverView = listEl.dataset.view === "cover";
    if (shelfManaging) {
      const picked = shelfPicked.has(item.id);
      li.classList.add("picking");
      li.classList.toggle("picked", picked);
      grow.setAttribute("role", "checkbox");
      grow.setAttribute("aria-checked", String(picked));
      grow.removeAttribute("href");
      grow.tabIndex = 0;
      grow.onkeydown = (event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        toggleShelfPick(item.id);
      };
      const tick = document.createElement("span");
      tick.className = "pick-box";
      tick.setAttribute("aria-hidden", "true");
      if (coverView) grow.append(tick);
      else {
        tick.onclick = (event) => {
          event.preventDefault();
          toggleShelfPick(item.id);
          grow.focus({ preventScroll: true });
        };
        li.append(tick);
      }
    }
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = item.title;
    name.title = item.title;
    const meta = document.createElement("span");
    meta.className = "meta";
    const bits = rowBits(item);
    if (!coverView) {
      meta.append(document.createTextNode(bits.join(" · ")));
      appendStatusBadges(meta, item);
    }
    const pos = readPosOf(item.id);
    if (pos?.p >= 3) {
      const read = document.createElement("span");
      read.className = "meta-read";
      read.textContent = pos.p >= 97 ? "已读完" : `读到 ${pos.p}%`;
      if (coverView) meta.prepend(read);
      else meta.append(read);
    }
    const tagLine = shelfFilter.tagText(item.tags);
    if (!coverView && tagLine) {
      const tags = document.createElement("span");
      tags.className = "meta-tags";
      tags.textContent = tagLine;
      meta.append(tags);
    }
    const progress = pos?.p ?? 0;
    const eager = coverView ? index < 10 : index < 8;
    const highPriority = coverView && index < 2;
    if (coverView) {
      const count = document.createElement("span");
      count.className = "meta-count";
      count.textContent = item.source === "upload" ? bits.join(" · ") : bits[1];
      meta.append(count);
      grow.append(bookFace(item, { progress, eager, highPriority }), name, meta);
    } else {
      const details = document.createElement("span");
      details.className = "row-main";
      details.append(name, meta);
      grow.append(bookFace(item, { mini: true, eager }), details);
    }

    const del = document.createElement("button");
    del.type = "button";
    del.className = "del";
    del.append(delIconTemplate.cloneNode(true));
    del.title = "移出书架";
    del.setAttribute("aria-label", `移出《${item.title}》`);
    del.onclick = (event) => {
      event.stopPropagation();
      void removeFromShelf(item);
    };
    if (shelfManaging) li.append(grow);
    else li.append(grow, del);
    updateLibraryRowLabel(li, item, tagLine);
    return li;
  }

  const rowBits = item => [item.source === "upload" ? "文件导入" : `本号 ${item.id}`, `${item.dialogueCount} 句`];

  function updateLibraryRowLabel(row, item, tagLine = shelfFilter.tagText(item.tags)) {
    const progress = readPosOf(item.id)?.p ?? 0;
    const label = [item.title, ...rowBits(item), progress >= 97 ? "已读完" : `阅读进度 ${progress}%`,
      item.hasAnnotations ? "已标注" : "未标注", item.maybeTruncated && "可能不完整", tagLine].filter(Boolean).join("，");
    const grow = row.querySelector(".grow");
    grow.title = label;
    grow.setAttribute("aria-label", label);
    if (listEl.dataset.view === "cover") grow.querySelector(".name").title = label;
  }

  /* ── 书架管理:批量移出 ── */
  const isFinished = (item) => (readPosOf(item.id)?.p ?? 0) >= 97;

  function setShelfManaging(on) {
    shelfManaging = on;
    shelfPicked.clear();
    const btn = $("btn-manage-shelf");
    btn.textContent = on ? "完成" : "管理";
    btn.setAttribute("aria-pressed", String(on));
    document.documentElement.classList.toggle("shelf-managing", on);
  }

  function toggleShelfPick(id) {
    if (shelfRemoving) return;
    shelfActivitySeq++;
    setPicked(id, !shelfPicked.has(id));
    renderShelfManage(listedItems);
  }

  function setPicked(id, picked) {
    if (shelfPicked.has(id) === picked) return;
    if (picked) shelfPicked.add(id);
    else shelfPicked.delete(id);
    const row = renderedRows.get(id);
    row?.classList.toggle("picked", picked);
    row?.querySelector(".grow")?.setAttribute("aria-checked", String(picked));
  }

  /** 管理条:已选几本、全选当前列出的、选已读完的、移出 */
  function renderShelfManage(listed) {
    $("btn-manage-shelf").hidden = !libraryItems?.length;
    $("btn-manage-shelf").disabled = shelfRemoving;
    const bar = $("shelf-manage-bar");
    bar.hidden = !shelfManaging;
    if (!shelfManaging) return;
    // 别处刷新书架后,已经不在架上的不再算选中
    const onShelf = new Set((libraryItems ?? []).map((item) => item.id));
    for (const id of Array.from(shelfPicked)) if (!onShelf.has(id)) shelfPicked.delete(id);
    const n = shelfPicked.size;
    const listedIds = new Set(listed.map((item) => item.id));
    const hiddenPicked = [...shelfPicked].filter((id) => !listedIds.has(id)).length;
    $("shelf-picked").textContent = !n
      ? "点选要移出的剧本"
      : hiddenPicked > 0 ? `已选 ${n} 本（含 ${hiddenPicked} 本不在当前筛选内）` : `已选 ${n} 本`;
    const allPicked = listed.length > 0 && listed.every((item) => shelfPicked.has(item.id));
    const pickAll = $("btn-shelf-pick-all");
    pickAll.textContent = allPicked ? "取消全选" : listed.length === libraryItems.length ? "全选" : `全选列出的 ${listed.length} 本`;
    pickAll.disabled = shelfRemoving || !listed.length;
    const finished = listed.filter(isFinished);
    const pickRead = $("btn-shelf-pick-read");
    pickRead.hidden = !finished.length || finished.every((item) => shelfPicked.has(item.id));
    pickRead.textContent = `选已读完的 ${finished.length} 本`;
    pickRead.disabled = shelfRemoving;
    $("btn-shelf-done").disabled = shelfRemoving;
    const remove = $("btn-shelf-remove");
    remove.disabled = shelfRemoving || n === 0;
    remove.textContent = shelfRemoving ? "移出中…" : n ? `移出 ${n} 本` : "移出书架";
  }

  /** @param {string | null} singleTitle */
  async function restoreRemovedSnapshots(snapshots, singleTitle = null) {
    const restoredIds = [];
    try {
      for (let i = 0; i < snapshots.length; i += 500) {
        const chunk = snapshots.slice(i, i + 500);
        const ids = chunk.map((entry) => entry.id);
        const res = await api.restoreScripts(ids, chunk);
        if (Array.isArray(res?.restored)) restoredIds.push(...res.restored);
        else if (res?.ok !== false) restoredIds.push(...ids);
      }
      if (restoredIds.length === 0) {
        showStatus(singleTitle ? `《${singleTitle}》已被彻底删除，无法放回书架` : "所选剧本已被彻底删除，无法放回书架", true);
      } else if (restoredIds.length < snapshots.length) {
        showStatus(`已放回 ${restoredIds.length} 本，另有 ${snapshots.length - restoredIds.length} 本已被彻底删除`);
      } else {
        showStatus(singleTitle ? `《${singleTitle}》已放回书架` : `${restoredIds.length} 本剧本已放回书架`);
      }
    } catch (err) {
      if (restoredIds.length > 0) {
        showStatus(`已放回 ${restoredIds.length} 本，其余撤销失败:${err.message}`, true);
      } else {
        showStatus(`撤销失败:${err.message}`, true);
      }
    }
    await refreshList();
  }

  async function removePickedFromShelf() {
    if (shelfRemoving) return;
    const items = (libraryItems ?? []).filter((item) => shelfPicked.has(item.id));
    if (!items.length) return;
    const snapshots = items.map(snapshotOf);
    const ids = items.map((item) => item.id);
    const remove = $("btn-shelf-remove");
    shelfRemoving = true;
    renderShelfManage(listedItems);
    const removedIds = [];
    const attempted = new Set();
    const session = getToken();
    let removeErr = null;
    try {
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        for (const id of chunk) attempted.add(id);
        const result = await api.removeScripts(chunk);
        if (Array.isArray(result?.removed)) removedIds.push(...result.removed);
        else if (result?.ok !== false) removedIds.push(...chunk);
        if (result?.ok === false || result?.failed?.length || (result?.removed && result.removed.length !== chunk.length)) removeErr = new Error("请稍后重试");
      }
    } catch (err) {
      removeErr = err;
    }
    if (!appState.readerUnlocked || session !== getToken()) return;
    if (removeErr) {
      // 响应丢失时服务器可能已经写入部分条目，只为已尝试且确认不在架上的本生成撤销。
      invalidateShelfEtag({ immediate: true });
      const fresh = await refreshList(null, { quiet: true });
      if (!appState.readerUnlocked || session !== getToken()) return;
      if (fresh) {
        const remaining = new Set(fresh.map(item => item.id));
        removedIds.length = 0;
        for (const id of attempted) if (!remaining.has(id)) removedIds.push(id);
        if (removedIds.length === ids.length) removeErr = null;
      } else {
        removeErr = new Error("未能核对全部结果，请刷新书架确认");
      }
    }
    shelfRemoving = false;
    if (!removedIds.length) {
      renderShelfManage(listedItems);
      if (removeErr && !isAbortError(removeErr)) showStatus(`移出书架失败:${removeErr.message}`, true);
      return;
    }
    const openId = currentScriptId();
    if (openId && removedIds.includes(openId)) clearCurrent({ clearHash: true });
    clearCloudReadingFor(removedIds);
    const gone = new Set(removedIds);
    const removedItems = items.filter((item) => gone.has(item.id));
    const removedSnapshots = snapshots.filter((snap) => gone.has(snap.id));
    const hadRemoveFocus = document.activeElement === remove;
    libraryItems = (libraryItems ?? []).filter((item) => !gone.has(item.id));
    invalidateShelfEtag({ immediate: true });
    for (const id of removedIds) shelfPicked.delete(id);
    renderLibrary();
    if (hadRemoveFocus) {
      ($("script-list").querySelector(".grow") ?? $("btn-shelf-done") ?? $("script-url"))?.focus({ preventScroll: true });
    }
    const singleTitle = removedItems.length === 1 ? removedItems[0].title : null;
    const message = removeErr
      ? `已移出 ${removedIds.length} 本，其余 ${ids.length - removedIds.length} 本未完成：${removeErr.message}`
      : singleTitle ? `已移出《${singleTitle}》` : `已移出 ${removedItems.length} 本剧本`;
    showStatus(message, {
      layer: "undo",
      action: {
        label: removeErr ? "撤销已移出" : "撤销",
        run: () => restoreRemovedSnapshots(removedSnapshots, singleTitle),
      },
    });
    if (!removeErr) void refreshList();
  }

  let listAbort = null;
  let pendingList = null;
  const findItem = (id) => libraryItems?.find((item) => String(item.id) === String(id));

  // 直链和添加后的首次打开常与列表并发。后台等已有请求完成，仅在旧快照缺本时再补取。
  async function ensureListed(id) {
    const seq = listRequestSeq;
    if (pendingList) await pendingList;
    if (seq !== listRequestSeq || !appState.readerUnlocked || findItem(id)) return;
    await refreshList();
  }

  function refreshList(prefetched = null, options = {}) {
    // 返回书架或恢复可见时可以复用。增删后的刷新和手动重试始终启动新请求。
    if (options.reusePending && pendingList) return pendingList;
    const task = requestList(prefetched, options).finally(() => {
      if (pendingList === task) pendingList = null;
    });
    pendingList = task;
    return task;
  }

  /** @param {Promise<unknown> | null} prefetched */
  async function requestList(prefetched = null, { quiet = false, manual = false } = {}) {
    if (!appState.readerUnlocked) return;
    if (manual) {
      clearFailedCovers();
      if (!shelfFilter.vocabulary()) void loadTagVocabulary();
    }
    if (!libraryItems && libraryStatus === "error") {
      libraryStatus = "loading";
      libraryError = "";
      renderLibrary();
    }
    listAbort?.abort();
    const ctrl = new AbortController();
    listAbort = ctrl;
    const requestSeq = ++listRequestSeq;
    const recentProgress = new Map();
    progressDuringListRequest = recentProgress;
    const recentCovers = new Map();
    coversDuringListRequest = recentCovers;
    const isCurrentRequest = () => appState.readerUnlocked && requestSeq === listRequestSeq;
    try {
      const pre = prefetched && typeof prefetched.then === "function" ? await prefetched : null;
      if (!isCurrentRequest()) return;
      let res = pre ?? (await api.listScriptsConditional({ signal: ctrl.signal, etag: cachedListEtag }));
      if (!isCurrentRequest()) return;
      const cacheMatches304 = Boolean(libraryItems && res?.sentEtag && res.sentEtag === cachedListEtag);
      if (res?.notModified && !cacheMatches304) {
        clearShelfCache();
        res = await api.listScriptsConditional({ signal: ctrl.signal });
        if (!isCurrentRequest()) return;
      }
      if (res?.notModified) {
        lastListSyncAt = Date.now();
        libraryStatus = "ready";
        libraryError = "";
        if (res.etag && res.etag !== cachedListEtag) {
          cachedListEtag = res.etag;
          scheduleShelfCacheSave(libraryItems, cachedListEtag, 0);
        }
        if (manual) {
          renderLibrary();
          if (!quiet) showStatus("书架已是最新");
        } else {
          syncCovers(listedItems, listEl);
        }
        return libraryItems;
      }
      const list = Array.isArray(res) ? res : res?.items;
      const nextEtag = typeof res?.etag === "string" ? res.etag : "";
      lastListSyncAt = Date.now();
      libraryStatus = "ready";
      libraryError = "";
      if (!Array.isArray(list)) throw new Error("书架数据不完整");
      const next = list;
      let locallyPatched = false;
      // 列表请求可能比刚完成的补写更早读取服务器；保留本页已经确认的封面。
      for (const item of next) {
        if (item.cover === undefined && recentCovers.has(String(item.id))) {
          item.cover = recentCovers.get(String(item.id));
          locallyPatched = true;
        }
      }
      if (syncCloudReadingFromList(next)) locallyPatched = true;
      const persistEtag = locallyPatched ? "" : nextEtag;
      const hadItems = Boolean(libraryItems);
      const changed = !hadItems || JSON.stringify(next) !== JSON.stringify(libraryItems);
      cachedListEtag = persistEtag;
      if (!changed) {
        scheduleShelfCacheSave(libraryItems, persistEtag, 0);
        if (manual) {
          renderLibrary();
          if (!quiet) showStatus("书架已是最新");
        } else {
          syncCovers(listedItems, listEl);
        }
        return libraryItems;
      }
      libraryItems = next;
      renderLibrary();
      // 先完成首屏绘制,再异步写入本地快照,避免在首绘前执行同步大对象序列化
      scheduleShelfCacheSave(next, persistEtag, 0);
      return next;
    } catch (err) {
      if (!isCurrentRequest()) return;
      if (!libraryItems) {
        libraryStatus = "error";
        libraryError = err.message || "网络错误";
        renderLibrary();
      }
      if (!quiet) showStatus(`加载书架失败:${err.message}`);
    } finally {
      if (progressDuringListRequest === recentProgress) progressDuringListRequest = null;
      if (coversDuringListRequest === recentCovers) coversDuringListRequest = null;
    }
  }

  /** 移出书架不再弹确认框:立刻生效,提示里给「撤销」(保留移出前的阅读进度与排序) */
  async function removeFromShelf(item) {
    const snapshot = snapshotOf(libraryItems?.find(entry => entry.id === item.id) ?? item);
    try {
      await api.deleteScript(item.id);
    } catch (err) {
      if (!isAbortError(err)) showStatus(`移出书架失败:${err.message}`, true);
      return;
    }
    if (currentScriptId() === item.id) {
      clearCurrent({ clearHash: true });
      appState.enteredFromLibrary = false;
      setView("library");
    }
    clearCloudReadingFor([item.id]);
    if (libraryItems) {
      libraryItems = libraryItems.filter((entry) => entry.id !== item.id);
      invalidateShelfEtag({ immediate: true });
    }
    renderLibrary();
    showStatus(`已移出《${item.title}》`, {
      layer: "undo",
      action: {
        label: "撤销",
        run: () => restoreRemovedSnapshots([snapshot], item.title),
      },
    });
    void refreshList();
  }

  /** @param {Promise<unknown> | null} prefetched */
  async function loadTagVocabulary(prefetched = null) {
    const prevVocab = shelfFilter.vocabulary();
    if (prevVocab && !prefetched) return prevVocab;
    let nextVocab;
    try {
      nextVocab = (await prefetched) ?? (await api.tagVocabulary({ priority: "low" }));
    } catch {
      return prevVocab; // 词表拿不到就不显示筛选,书架照常可用
    }
    if (!nextVocab) return prevVocab;
    const prevJson = prevVocab ? JSON.stringify(prevVocab) : "";
    const nextJson = JSON.stringify(nextVocab);
    if (nextJson === prevJson) return prevVocab;
    const hadFilter = shelfFilter.filterActive();
    const hasQuery = Boolean($("script-url")?.value.trim());
    shelfFilter.setVocabulary(nextVocab, { pruneUrl: true });
    try { localStorage.setItem(TAG_VOCAB_CACHE_KEY, nextJson); } catch {}
    if (!appState.readerUnlocked || !libraryItems) return shelfFilter.vocabulary();
    // 封面视图无筛选且无搜索词时只刷新筛选控件,避免词表晚到把已渲染好的封面卡片整棵推倒重画
    if (listEl.dataset.view === "cover" && !hadFilter && !shelfFilter.filterActive() && !hasQuery) {
      for (const item of listedItems) {
        const row = renderedRows.get(item.id);
        if (row) updateLibraryRowLabel(row, item);
      }
      const listing = computeListing();
      renderShelfFilter(listing);
      syncOmni(listing);
    } else {
      renderLibrary();
    }
    return shelfFilter.vocabulary();
  }

  function clearSession() {
    cancelPendingRender();
    clearShelfCache();
    coverSyncSessionSeq++;
    coverSyncPromise = null;
    coverSync?.stop();
    listRequestSeq++;
    listAbort?.abort();
    pendingList = null;
    libraryItems = sortedSource = sortedItems = null;
    listedItems = [];
    renderedRows.clear();
    libraryStatus = "loading";
    libraryError = "";
    shelfRemoving = false;
    cloudReading.clear();
    pendingProgress.clear();
    unsyncedProgress.clear();
    confirmedProgressSeq.clear();
    progressSeqs.clear();
    lastListSyncAt = 0;
    setShelfManaging(false);
    $("script-list").replaceChildren();
    viewSwitch.hidden = true;
    renderShelfFilter();
    $("shelf-count").textContent = "";
    $("continue-card").hidden = true;
  }

  /* 窄屏书架搜索框用短 placeholder,完整说明保留在 aria-label */
  function initOmniPlaceholder() {
    const input = $("script-url");
    const mq = matchMedia("(max-width: 640px)");
    const sync = () => {
      input.dataset.phLong ??= input.placeholder;
      input.placeholder = mq.matches ? input.dataset.phShort : input.dataset.phLong;
    };
    mq.addEventListener("change", sync);
    sync();
  }

  function bindControls() {
    initOmniPlaceholder();
    viewSwitch.onclick = event => {
      const view = event.target.closest("button")?.value;
      if (!view || view === listEl.dataset.view) return;
      shelfActivitySeq++;
      setShelfView(view);
      try { localStorage.setItem("pia.shelfView", view); } catch {}
      renderLibrary();
    };
    viewSwitch.onkeydown = event => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      let button = viewSwitch.querySelector('[aria-checked="false"]');
      if (event.key === "Home") button = viewSwitch.firstElementChild;
      if (event.key === "End") button = viewSwitch.lastElementChild;
      button.click();
      button.focus();
    };
    const clearOmni = () => {
      shelfActivitySeq++;
      $("script-url").value = "";
      renderLibrary();
    };
    on("script-url", "onkeydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") fetchScript();
      else if (e.key === "Escape" && e.target.value) {
        e.preventDefault();
        clearOmni();
      }
    });
    on("omni-clear", "onclick", () => {
      clearOmni();
      $("script-url").focus();
    });
    let omniInputFrame = 0;
    on("script-url", "oninput", () => {
      shelfActivitySeq++;
      if ((libraryItems?.length ?? 0) <= 80) {
        renderLibrary();
        return;
      }
      if (omniInputFrame) return;
      omniInputFrame = requestAnimationFrame(() => {
        omniInputFrame = 0;
        renderLibrary();
      });
    });
    on("btn-refresh-list", "onclick", async () => {
      const button = $("btn-refresh-list");
      if (button.classList.contains("is-spinning")) return;
      button.classList.add("is-spinning");
      button.setAttribute("aria-busy", "true");
      try {
        await Promise.all([refreshList(null, { manual: true }), new Promise(resolve => setTimeout(resolve, 420))]);
      } finally {
        button.classList.remove("is-spinning");
        button.removeAttribute("aria-busy");
      }
    });
    on("btn-shelf-done", "onclick", () => {
      setShelfManaging(false);
      renderLibrary();
      $("btn-manage-shelf").focus({ preventScroll: true });
    });
    on("btn-manage-shelf", "onclick", () => {
      if (shelfRemoving) return;
      shelfActivitySeq++;
      setShelfManaging(!shelfManaging);
      renderLibrary();
    });
    on("btn-shelf-pick-all", "onclick", () => {
      if (shelfRemoving) return;
      shelfActivitySeq++;
      const listed = listedItems;
      const allPicked = listed.every((item) => shelfPicked.has(item.id));
      for (const item of listed) setPicked(item.id, !allPicked);
      renderShelfManage(listed);
    });
    on("btn-shelf-pick-read", "onclick", () => {
      if (shelfRemoving) return;
      shelfActivitySeq++;
      for (const item of listedItems) if (isFinished(item)) setPicked(item.id, true);
      renderShelfManage(listedItems);
    });
    on("btn-shelf-remove", "onclick", () => void removePickedFromShelf());
    const panel = $("shelf-filter");
    panel.addEventListener("scroll", event => {
      if (event.target.matches(".facet-chips")) syncChipFade(event.target);
    }, { capture: true, passive: true });
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => panel.querySelectorAll(".facet-chips").forEach(syncChipFade)).observe(panel);
    }
    on("btn-filter", "onclick", () => {
      shelfActivitySeq++;
      const open = $("btn-filter").getAttribute("aria-expanded") !== "true";
      $("btn-filter").setAttribute("aria-expanded", String(open));
      renderShelfFilter();
      if (open) $("shelf-filter").querySelector(".facet-chip")?.focus();
    });
    window.addEventListener("online", retryPendingProgress);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) coverSync?.pause();
      else if (currentView() === "library") syncCovers(listedItems);
    });
  }

  return {
    leaveLibrary() {
      cancelPendingRender();
      coverSync?.pause();
    },
    bindControls, clearSession, hydrateCache, renderLibrary, refreshList, libraryMatches, syncOmni,
    hasLocalProgress: id => pendingProgress.has(String(id)) || unsyncedProgress.has(String(id)),
    readPosOf, saveCloudProgress, hasUnsyncedProgress, hasUnconfirmedProgress, applyReadingToLibraryItem, removeFromShelf, loadTagVocabulary,
    readFilterFromUrl: shelfFilter.readFilterFromUrl,
    cachedEtag: () => cachedListEtag,
    hasHydratedItems: () => hydratedFromCache && Array.isArray(libraryItems),
    findItem, ensureListed,
    get lastSyncAt() { return lastListSyncAt; },
    get activitySeq() { return shelfActivitySeq; },
    get managing() { return shelfManaging; },
    setShelfManaging,
  };
}
