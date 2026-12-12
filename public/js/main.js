import { logoutAllSessions, rememberAccount, saveExpiredReader } from "./session.js?v=4";
import { HttpError, api, fetchAipiaxiDetail, setUnauthorizedHandler, uploadFileSSE } from "./api.js?v=44";
import { createRequestScope } from "./request-scope.js?v=3";
import { getAnnPrefs, getToken, setReadingAccount, setToken } from "./settings.js?v=10";
import { initThemeSegments } from "./theme.js?v=7";
import { createShelf, scriptRef } from "./shelf.js?v=22";

// 非首屏模块(阅读器控制器、引导、书签与确认弹窗)按需懒加载,保持书架首屏轻量
const loadReaderController = () => import("./reader-controller.js?v=10");
const loadOnboarding = () => import("./onboarding.js?v=5");
const loadBookmarklet = () => import("./bookmarklet.js?v=8");
const loadDialog = () => import("./dialog.js?v=6");

const READER_CSS_HREF = document.getElementById("reader-css")?.href
  ?? document.getElementById("reader-assets")?.content?.getElementById("reader-css")?.getAttribute("href")
  ?? "/css/reader.css?v=4";
const SITE_FONTS_HREF = "/css/font-assets.css?v=2";

const $ = (id) => document.getElementById(id);

let readerCtrl = null;
let readerCtrlPromise = null;
let readerCssReady = false;
let readerCssPromise = null;
let shelf = null;

/** 容错绑定:元素缺失(如浏览器缓存了旧版页面)时跳过而不是让整个初始化崩掉 */
const on = (id, event, handler) => {
  const el = $(id);
  if (el) el[event] = handler;
  else console.warn(`元素缺失,跳过绑定: #${id}(页面可能是旧缓存,请强制刷新)`);
};

const appState = {
  isAdminUser: false,
  libraryScrollY: 0,
  enteredFromLibrary: false,
  bmOperation: 0,
  uploadAbort: null,
  openPop: null,
  readerUnlocked: false,
  onboardingNeeded: false,
  ttsEnabled: false,
  handlingUnauthorized: false,
  bmEnabled: false,
  bmStatus: null,
  bmFresh: null,
  bmBusy: false,
  bmCopyTimer: null,
  bootScriptPrefetch: null,
};

const readerScope = createRequestScope();

/** 阅读器字体(思源宋体分片):仅在进入阅读器或点开剧本时异步挂载,绝不在书架首页触发分片下载 */
function ensureReaderFonts() {
  let link = $("site-fonts");
  if (!link) {
    link = document.createElement("link");
    link.id = "site-fonts";
    link.rel = "stylesheet";
    link.href = SITE_FONTS_HREF;
    link.media = "print";
    link.addEventListener("load", () => { link.media = "all"; }, { once: true });
    document.head.append(link);
  }
  if (link.sheet) link.media = "all";
}

/** 阅读器样式:进入阅读器前等待加载就绪,避免 FOUC 与排版测量/阅读位置恢复偏差 */
function ensureReaderStyles() {
  let existing = $("reader-css");
  if (existing?.sheet || existing?.dataset.state === "loaded") {
    readerCssReady = true;
    return Promise.resolve();
  }
  if (existing?.dataset.state === "error") {
    existing.remove();
    existing = null;
    readerCssPromise = null;
  }
  if (readerCssReady) return Promise.resolve();
  if (readerCssPromise) return readerCssPromise;
  const link = existing ?? (() => {
    const el = document.createElement("link");
    el.id = "reader-css";
    el.rel = "stylesheet";
    el.href = READER_CSS_HREF;
    document.head.append(el);
    return el;
  })();
  readerCssPromise = new Promise((resolve, reject) => {
    if (link.sheet || link.dataset.state === "loaded") {
      readerCssReady = true;
      resolve();
      return;
    }
    const onLoad = () => {
      cleanup();
      link.dataset.state = "loaded";
      readerCssReady = true;
      resolve();
    };
    const onError = () => {
      cleanup();
      readerCssPromise = null;
      link.remove();
      reject(new Error("阅读器样式加载失败"));
    };
    const cleanup = () => {
      link.removeEventListener("load", onLoad);
      link.removeEventListener("error", onError);
    };
    link.addEventListener("load", onLoad, { once: true });
    link.addEventListener("error", onError, { once: true });
  });
  return readerCssPromise;
}

function ensureReader() {
  const stylesP = ensureReaderStyles();
  if (readerCtrl) return stylesP.then(() => readerCtrl);
  // 从书架进入时复用直链的模块清单，入口还在下载就能并行取依赖。直链启动时模板已经移空。
  if (!readerCtrlPromise) {
    const modules = $("reader-assets")?.content?.querySelectorAll('link[rel="modulepreload"]');
    if (modules?.length) document.head.append(...modules);
  }
  readerCtrlPromise ??= Promise.all([stylesP, loadReaderController()])
    .then(([, { createReaderController }]) => {
      const ctrl = createReaderController({
        $, on, appState, readerScope, shelf, currentView, setView, showStatus,
        closePopover, bindPopover, menuAction, refreshMe, isAbortError, isMissingError,
        settle, prefersReducedMotion, syncChipFade, ensureReaderFonts,
      });
      ctrl.bindControls();
      ctrl.syncAuthState();
      readerCtrl = ctrl;
      return ctrl;
    })
    .catch((err) => {
      readerCtrlPromise = null;
      throw err;
    });
  return readerCtrlPromise;
}

/* 普通提示、持续任务和每次移出的撤销分别计时，切视图只清普通提示。 */
const notices = new Map();

function hideStatus(key = "notice") {
  const entry = notices.get(key);
  if (!entry) return;
  notices.delete(key);
  const { el, timer } = entry;
  clearTimeout(timer);
  const hadFocus = el.contains(document.activeElement);
  if (key === "notice") {
    el.hidden = true;
    el.querySelector(".status-action").onclick = null;
    el.querySelector(".status-close").onclick = null;
  } else el.remove();
  if (hadFocus && appState.readerUnlocked) {
    const target = currentView() === "reader" ? $("btn-back") : $("shelf-title");
    target?.focus({ preventScroll: true });
  }
}

function showStatus(message, options = false) {
  const { sticky = false, action = null, layer = "notice" } = typeof options === "object" ? options : { sticky: options };
  const key = layer === "undo" ? Symbol("undo") : layer;
  let entry = notices.get(key);
  if (!entry) {
    const el = layer === "notice" ? $("status") : $("status").cloneNode(true);
    if (layer !== "notice") {
      el.removeAttribute("id");
      for (const child of el.children) child.removeAttribute("id");
      el.dataset.layer = layer;
      $("status-stack").prepend(el);
    }
    entry = { el, timer: null };
    notices.set(key, entry);
    const pause = () => clearTimeout(entry.timer);
    const resume = () => {
      pause();
      if (!entry.sticky && notices.get(key) === entry && !el.matches(":hover, :focus-within")) {
        entry.timer = setTimeout(() => hideStatus(key), entry.duration);
      }
    };
    el.onmouseenter = el.onfocusin = pause;
    el.onmouseleave = resume;
    el.onfocusout = () => queueMicrotask(resume);
    entry.resume = resume;
  }
  const { el } = entry;
  entry.sticky = sticky;
  entry.duration = action ? 7000 : 5000;
  const [text, button, close] = el.children;
  text.textContent = message;
  button.hidden = !action;
  button.textContent = action?.label ?? "";
  const dismiss = () => { if (notices.get(key) === entry && entry.dismiss === dismiss) hideStatus(key); };
  entry.dismiss = dismiss;
  button.onclick = async () => {
    dismiss();
    try { await action?.run(); } catch (error) { reportActionError(error); }
  };
  close.hidden = !sticky || layer === "task";
  close.onclick = dismiss;
  el.classList.toggle("has-action", Boolean(action));
  el.classList.toggle("is-sticky", sticky);
  el.hidden = false;
  entry.resume();
  return dismiss;
}

function clearTransientStatus() {
  hideStatus();
}

const isAbortError = (err) => err?.name === "AbortError";
const isMissingError = (err) => err instanceof HttpError && err.status === 404;

const settle = (promise) => promise.then(
  (value) => ({ value, error: null }),
  (error) => ({ value: null, error }),
);

const prefersReducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/* 窄屏筛选条与角色 chip 横向滚动:按滚动位置给左右边缘加渐隐，提示还有更多 */
function syncChipFade(el = $("role-chips")) {
  if (!el) return;
  const max = el.scrollWidth - el.clientWidth;
  el.classList.toggle("fade-start", max > 2 && el.scrollLeft > 2);
  el.classList.toggle("fade-end", max - el.scrollLeft > 2);
}

/* ── 两个视图:书架(首页)/ 阅读 ── */
const currentView = () => document.documentElement.dataset.view === "reader" ? "reader" : "library";

function setView(view) {
  const prev = currentView();
  if (prev === "library" && view === "reader") appState.libraryScrollY = scrollY;
  const hiddenRoot = prev !== view ? (view === "reader" ? $("library") : $("main")) : null;
  const hadFocusInHidden = Boolean(hiddenRoot && document.activeElement && hiddenRoot.contains(document.activeElement));
  document.documentElement.dataset.view = view;
  closePopover({ restoreFocus: false });
  syncViewInert();
  if (prev !== view) clearTransientStatus();
  if (prev !== view && view === "reader") {
    shelf.leaveLibrary();
    clearBookmarkletResult();
    if (hadFocusInHidden) $("btn-back")?.focus({ preventScroll: true });
  }
  if (prev !== view && view === "library") {
    readerCtrl?.onLeaveToLibrary();
    // 刚保存的云端进度与最近阅读时间已同步到内存书架,回到书架立刻重画并在分片补齐至原位置后恢复滚动
    shelf.renderLibrary({ restoreScrollY: appState.libraryScrollY });
    if (hadFocusInHidden) $("shelf-title")?.focus({ preventScroll: true });
  }
}

function syncViewInert() {
  const view = currentView();
  $("library").inert = !appState.readerUnlocked || view !== "library";
  $("main").inert = !appState.readerUnlocked || view !== "reader";
  readerCtrl?.syncViewInert();
}

function clearCurrent({ clearHash = false, skipProgressFlush = false } = {}) {
  if (readerCtrl) return readerCtrl.clearCurrent({ clearHash, skipProgressFlush });
  const readerToken = readerScope.advance();
  closePopover({ restoreFocus: false });
  document.title = "走本记";
  if (clearHash && location.hash) {
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  }
  return readerToken;
}

/** 从书架打开:走 hash,浏览器后退键自然回到书架 */
function openFromLibrary(id) {
  appState.enteredFromLibrary = currentView() === "library";
  const hash = `#${encodeURIComponent(id)}`;
  if (location.hash === hash) openFromHash();
  else location.hash = hash;
}

function goLibrary() {
  readerCtrl?.flushReadingPos({ keepalive: true });
  if (appState.enteredFromLibrary && location.hash) {
    history.back();
    return;
  }
  clearCurrent({ clearHash: true });
  setView("library");
  void shelf.refreshList(null, { reusePending: true });
}

/** 打开剧本:并行拉取正文/标注/分析、阅读器样式与控制器,样式就绪后再切换视图防 FOUC */
async function openScript(id) {
  clearTransientStatus();
  const readerToken = clearCurrent();
  const known = shelf.findItem(id);
  const pre = appState.bootScriptPrefetch && String(appState.bootScriptPrefetch.id) === String(id) ? appState.bootScriptPrefetch : null;
  appState.bootScriptPrefetch = null;
  const stylesP = ensureReaderStyles();
  const ctrlP = ensureReader();
  ctrlP.catch(() => {});
  const scriptP = pre?.scriptP ?? readerScope.run(readerToken, (signal) => api.getScript(id, { signal, priority: "high" }));
  const annP = pre?.annP ?? settle(readerScope.run(readerToken, (signal) => api.getAnnotations(id, { signal, priority: "low" })));
  const anaP = pre?.anaP ?? settle(readerScope.run(readerToken, (signal) => api.getAnalysis(id, { signal, priority: "low" })));
  // 防止在 stylesP/ctrlP 先失败时触发 unhandledrejection
  scriptP.catch(() => {});

  const revealReaderSkeleton = () => {
    setView("reader");
    scrollTo(0, 0);
    if (known) {
      $("bar-title").textContent = known.title;
      document.title = `${known.title} - 走本记`;
    }
    $("reader").innerHTML = `
      <div class="reader-skeleton" role="status">
        <span class="visually-hidden">正在加载剧本…</span>
        <i class="pia-skel"></i><i class="pia-skel"></i>
        <i class="pia-skel"></i><i class="pia-skel"></i>
        <i class="pia-skel"></i><i class="pia-skel"></i>
      </div>`;
  };

  if (readerCssReady) {
    revealReaderSkeleton();
  } else {
    const slowTimer = setTimeout(() => {
      if (readerScope.isCurrent(readerToken) && !readerCssReady) showStatus("正在打开剧本…");
    }, 250);
    try {
      await stylesP;
    } catch (err) {
      clearTimeout(slowTimer);
      if (!readerScope.isCurrent(readerToken) || isAbortError(err)) return;
      readerScope.cancel(readerToken);
      showStatus(`打开失败:${err.message}`, {
        sticky: true,
        action: { label: "重试", run: () => { if (readerScope.isCurrent(readerToken)) return openScript(id); } },
      });
      return;
    }
    clearTimeout(slowTimer);
    if (!readerScope.isCurrent(readerToken)) return;
    clearTransientStatus();
    revealReaderSkeleton();
  }

  let ctrl;
  try {
    ctrl = await ctrlP;
  } catch (err) {
    if (!readerScope.isCurrent(readerToken) || isAbortError(err)) return;
    readerScope.cancel(readerToken);
    const reader = $("reader");
    reader.textContent = "";
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "打开失败,请返回书架重试";
    reader.append(empty);
    showStatus(`打开失败:${err.message}`, true);
    return;
  }
  if (!readerScope.isCurrent(readerToken)) return;
  await ctrl.finishOpenScript({ id, readerToken, scriptP, annP, anaP });
}

/** 输入框:粘贴本号/链接即可添加;输入文字则在书架里搜索 */
async function fetchScript() {
  const input = $("script-url");
  const query = input.value.trim();
  if (!query) {
    input.focus();
    showStatus("粘贴剧本链接或本号即可添加");
    return;
  }
  const ref = scriptRef(query);
  if (!ref) {
    const first = shelf.libraryMatches()[0];
    if (first) openFromLibrary(first.id);
    else showStatus("书架里没有匹配的剧本;添加新剧本请粘贴本号或链接");
    return;
  }
  if (ref.shared || shelf.findItem(ref.id)) {
    input.value = "";
    openFromLibrary(ref.id);
    return;
  }
  const btn = $("btn-fetch");
  if (btn.dataset.busy) return;
  btn.disabled = true;
  btn.dataset.busy = "1";
  btn.textContent = "添加中…";
  const startToken = readerScope.current();
  const startActivity = shelf.activitySeq;
  const session = getToken();
  try {
    // 添加只需要标题和本号，进入阅读器时再取一次带进度、标签和制作信息的完整正文。
    const doc = await api.addScript(query, { summaryOnly: true }).catch(async (err) => {
      // 服务器没有这个本(服务器不连爱Pia戏):浏览器自己去取详情,再交给服务器入库
      if (!(err instanceof HttpError) || err.code !== "fetch_in_browser") throw err;
      const detail = await fetchAipiaxiDetail(ref.id);
      if (getToken() !== session) throw new DOMException("Session changed", "AbortError");
      return api.addScriptFromBrowser(query, detail, { summaryOnly: true });
    });
    if (input.value.trim() === query) input.value = "";
    void shelf.refreshList();
    // 期间用户已经打开了别的剧本,或正在搜索/筛选/管理书架:不抢走当前操作,给个入口
    if (!readerScope.isCurrent(startToken) || currentView() !== "library" || shelf.managing || shelf.activitySeq !== startActivity) {
      showStatus(`已加入书架:《${doc.title || doc.id}》`, {
        action: { label: "打开", run: () => openFromLibrary(doc.id) },
      });
      return;
    }
    if (!doc.fromCache) showStatus("已添加到书架");
    openFromLibrary(doc.id);
  } catch (err) {
    if (!isAbortError(err)) showStatus(err.message, true);
  } finally {
    delete btn.dataset.busy;
    btn.disabled = false;
    shelf.syncOmni();
  }
}

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const ALLOWED_UPLOAD_EXTS = new Set(["txt", "md", "docx", "pdf"]);

function validateUploadFile(file) {
  if (file.size > MAX_UPLOAD_BYTES) return "文件过大(上限 20MB)";
  const name = String(file.name ?? "");
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
  if (ext === "doc") return "旧版 .doc 暂不支持,请另存为 .docx 后再上传";
  if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
    return ext ? `不支持的文件类型:.${ext}(支持 txt / md / docx / pdf)` : "不支持的文件类型(缺少扩展名,支持 txt / md / docx / pdf)";
  }
  return "";
}

/* ── 上传文件 AI 导入(流式进度,支持取消和拖拽上传) ── */
async function uploadSelectedFile(file, { extraFiles = 0 } = {}) {
  if (!file) return;
  if (appState.uploadAbort) {
    showStatus("已有文件正在导入，请等待完成或先取消当前导入");
    return;
  }
  const invalid = validateUploadFile(file);
  if (invalid) {
    $("file-input").value = "";
    showStatus(invalid, true);
    return;
  }
  const btn = $("btn-upload");
  const controller = new AbortController();
  appState.uploadAbort = controller;
  btn.disabled = true;
  const cancelAction = { label: "取消", run: () => controller.abort() };
  const suffix = extraFiles > 0 ? "（每次仅支持导入 1 个文件）" : "";
  showStatus(`正在处理《${file.name}》…${suffix}`, { layer: "task", sticky: true, action: cancelAction });
  let result = null;
  let errMsg = "";
  const startToken = readerScope.current();
  const startActivity = shelf.activitySeq;
  try {
    await uploadFileSSE(file, (event, data) => {
      if (event === "stage") showStatus(data.message, { layer: "task", sticky: true, action: cancelAction });
      else if (event === "progress") showStatus(`AI 整理中 ${data.done}/${data.total} 段…`, { layer: "task", sticky: true, action: cancelAction });
      else if (event === "done") result = data;
      else if (event === "error") errMsg = data?.message ?? "导入失败";
    }, { signal: controller.signal });
    if (errMsg) {
      showStatus(`导入失败:${errMsg}`, true);
    } else if (result) {
      void shelf.refreshList();
      void refreshMe();
      const done = `已导入《${result.title}》(${result.dialogueCount} 句台词)`;
      if (!readerScope.isCurrent(startToken) || currentView() !== "library" || shelf.managing || shelf.activitySeq !== startActivity) {
        showStatus(done, { action: { label: "打开", run: () => openFromLibrary(result.id) } });
        return;
      }
      showStatus(done);
      openFromLibrary(result.id);
    } else {
      showStatus("导入未完成,请重试", true);
    }
  } catch (err) {
    if (isAbortError(err)) {
      if (appState.readerUnlocked) showStatus("已取消导入");
    } else showStatus(`导入失败:${err.message}`, true);
  } finally {
    hideStatus("task");
    appState.uploadAbort = null;
    $("file-input").value = "";
    btn.disabled = false;
  }
}

async function uploadFile() {
  const input = $("file-input");
  const file = input.files && input.files[0];
  if (file) await uploadSelectedFile(file);
}

/* ── 弹出层:账号菜单 / 显示设置 / 更多。同一时间只开一个,点外面或 Esc 收起 ── */
const POP_FOCUSABLE = "button:not([disabled]):not([tabindex='-1']), input:not([disabled]), a[href]";

function showPopover(button, panel) {
  closePopover({ restoreFocus: false });
  panel.hidden = false;
  button.setAttribute("aria-expanded", "true");
  appState.openPop = { button, panel };
  const first = [...panel.querySelectorAll(POP_FOCUSABLE)].find((el) => el.getClientRects().length > 0);
  first?.focus({ preventScroll: true });
}

function closePopover({ restoreFocus = true } = {}) {
  if (!appState.openPop) return;
  const { button, panel } = appState.openPop;
  appState.openPop = null;
  const hadFocus = panel.contains(document.activeElement);
  panel.hidden = true;
  button.setAttribute("aria-expanded", "false");
  if (restoreFocus && hadFocus) button.focus({ preventScroll: true });
}

function bindPopover(buttonId, panelId) {
  const button = $(buttonId);
  const panel = $(panelId);
  if (!button || !panel) return;
  if (panel.matches("#more-menu, #account-menu")) {
    panel.addEventListener("keydown", (event) => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = [...panel.querySelectorAll(POP_FOCUSABLE)].filter((el) => el.getClientRects().length);
      if (!items.length) return;
      event.preventDefault();
      event.stopPropagation(); // Up/down move between menu items; left/right stay within the theme group.
      const i = items.indexOf(document.activeElement);
      let next = 0;
      if (event.key === "End") next = items.length - 1;
      if (event.key === "ArrowDown") next = (i + 1) % items.length;
      if (event.key === "ArrowUp") next = (i - 1 + items.length) % items.length;
      items[next].focus({ preventScroll: true });
    }, { capture: true });
  }
  button.addEventListener("click", () => {
    if (appState.openPop?.panel === panel) closePopover();
    else showPopover(button, panel);
  });
  panel.addEventListener("focusout", (event) => {
    const next = event.relatedTarget;
    if (activeTour && next?.closest(".ob-card")) return;
    if (appState.openPop?.panel === panel && next && !panel.contains(next) && next !== button) {
      closePopover({ restoreFocus: false });
    }
  });
}

/** 菜单项:先收起菜单(焦点回到触发按钮),再执行动作,弹窗关闭后焦点能回来 */
function menuAction(id, action) {
  on(id, "onclick", async () => {
    closePopover();
    try { await action(); } catch (error) { reportActionError(error); }
  });
}

function reportActionError(error) {
  if (isAbortError(error)) return;
  showStatus(error instanceof TypeError ? "组件加载失败，请检查网络后重试" : `操作失败：${error.message || "请重试"}`, true);
}

/* ── 我的身份与今日用量 ── */
function quotaRow(label, { used = 0, limit = 0 }, unit) {
  const row = document.createElement("li");
  const name = document.createElement("span");
  name.textContent = label;
  const count = document.createElement("span");
  count.className = "quota-count";
  row.append(name, count);

  if (limit > 0) {
    const full = used >= limit;
    row.classList.toggle("quota-full", full);
    count.textContent = `${used} / ${limit} ${unit}${full ? " · 已用完" : ""}`;
    const bar = document.createElement("progress");
    bar.max = limit;
    bar.value = Math.min(used, limit);
    bar.setAttribute("aria-label", label + "已用额度");
    bar.setAttribute("aria-valuetext", count.textContent);
    row.append(bar);
  } else {
    count.textContent = `${used} ${unit} · 不限额`;
    row.className = "quota-unlimited";
  }
  return row;
}

function renderMe(me) {
  appState.ttsEnabled = Boolean(me?.tts);
  const quota = `今日标注 ${me.used}${me.limit > 0 ? `/${me.limit}` : ""} 次`;
  const exhausted = me.limit > 0 && me.used >= me.limit;
  $("me-status").textContent = quota;
  $("me-status").classList.toggle("warn", exhausted);
  $("account-name").textContent = me.name || "我的";
  const quotas = me.quotas ?? {};
  const rows = [quotaRow("标注", quotas.annotate ?? me, "次")];
  if (quotas.analyze) rows.push(quotaRow("分析", quotas.analyze, "次"));
  if (quotas.upload) rows.push(quotaRow("导入", quotas.upload, "次"));
  if (me.tts && quotas.tts) rows.push(quotaRow("朗读", quotas.tts, "句"));
  $("account-quota").replaceChildren(...rows);
  $("admin-link").hidden = !me.isAdmin;
  appState.isAdminUser = Boolean(me.isAdmin);
  $("btn-tags").textContent = appState.isAdminUser ? "编辑标签…" : "标签纠错…";
  // 有声剧制作台只给管理员
  $("btn-studio").hidden = !(appState.isAdminUser && me.tts);
  // 示范朗读:服务端配了语音密钥才在「演」标注后显示 ▶(只影响之后渲染的标注)
  readerCtrl?.syncAuthState();
  $("btn-tts-here").hidden = !me.tts;
  $("btn-tts-voices").hidden = !me.tts;
  const rolePlay = $("btn-role-play");
  if (rolePlay) rolePlay.hidden = !me.tts;
  $("btn-role-voices").hidden = !me.tts;
}

let meSeq = 0;
async function refreshMe() {
  if (!appState.readerUnlocked) return;
  const seq = ++meSeq;
  try {
    const me = await api.me();
    if (appState.readerUnlocked && seq === meSeq) renderMe(me);
  } catch {
    /* 用量只是提示,失败不打扰 */
  }
}

/* ── 登录门:口令验证通过才进入应用 ── */
function clearSessionView() {
  activeTour?.close();
  appState.onboardingNeeded = false;
  appState.ttsEnabled = false;
  appState.readerUnlocked = false;
  appState.bootScriptPrefetch = null;
  appState.uploadAbort?.abort();
  readerCtrl?.onClearSession();
  meSeq++;
  clearBookmarkletResult();
  for (const key of notices.keys()) hideStatus(key);
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  shelf.clearSession();
  $("me-status").textContent = "";
  $("account-quota").textContent = "";
  $("admin-link").hidden = true;
  syncBookmarkletImport({ bookmarkletImportEnabled: false });
}

function goToLogin(expired = false) {
  const url = new URL(location.href);
  url.pathname = "/login.html";
  if (expired) {
    url.searchParams.set("loginExpired", "1");
    url.hash = "";
  }
  location.replace(url);
}

function handleUnauthorized() {
  if (appState.handlingUnauthorized) return;
  appState.handlingUnauthorized = true;
  saveExpiredReader();
  setToken("");
  clearSessionView();
  clearCurrent();
  syncViewInert();
  goToLogin(true);
}

setUnauthorizedHandler(handleUnauthorized);

/** 地址栏 #本号 决定视图:有本号读剧本(分享链接 / 管理后台「打开」),没有就是书架 */
function openFromHash() {
  activeTour?.close();
  if (!appState.readerUnlocked) return;
  const raw = (location.hash || "").replace(/^#/, "");
  if (!raw) {
    appState.enteredFromLibrary = false;
    clearCurrent();
    setView("library");
    return;
  }
  try {
    const id = decodeURIComponent(raw).trim();
    if (id) void openScript(id);
    else {
      clearCurrent();
      setView("library");
    }
  } catch {
    clearCurrent();
    setView("library");
    showStatus("链接中的剧本本号无效", true);
  }
}

/* ── 书签导入凭据:/api/me 只给状态;明文只在「生成」后留在内存里(不写存储、不进 data-*) ── */
function syncBookmarkletImport(me) {
  const section = $("bookmarklet-section");
  const help = $("btn-bookmarklet-help");
  appState.bmEnabled = me?.bookmarkletImportEnabled !== false;
  appState.bmStatus = me?.bookmarklet ?? null;
  appState.bmFresh = null;
  if (help) help.hidden = !appState.bmEnabled;
  if (section && !appState.bmEnabled) {
    section.hidden = true;
    help?.setAttribute("aria-expanded", "false");
  }
  renderBookmarklet();
}

function bmDate(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("zh-CN");
}

function renderBookmarklet() {
  const status = $("bm-status");
  const gen = $("bm-generate");
  const revoke = $("bm-revoke");
  const result = $("bm-result");
  const link = $("bookmarklet");
  if (!status || !gen || !revoke || !result || !link) return;
  const state = appState.bmStatus?.status ?? "none";
  const unsupported = state === "unsupported";
  const active = state === "active";
  let text = "";
  status.classList.remove("warn");
  if (unsupported) text = "共享口令登录不支持书签导入，请用个人账号登录。";
  else if (active) text = `书签有效，${bmDate(appState.bmStatus.expiresAt)} 到期。`;
  else if (state === "expired") { text = "书签已过期，请重新生成。"; status.classList.add("warn"); }
  else if (appState.bmStatus?.legacyRevoked) { text = "旧书签已失效，请重新生成"; status.classList.add("warn"); }
  else text = "尚未生成书签。";
  status.textContent = text;
  gen.hidden = unsupported;
  gen.textContent = active ? "重新生成" : "生成书签";
  gen.disabled = appState.bmBusy;
  revoke.hidden = !active;
  revoke.disabled = appState.bmBusy;
  result.hidden = !appState.bmFresh;
  link.href = appState.bmFresh?.href ?? "#";
}

function clearBookmarkletResult() {
  appState.bmOperation++;
  appState.bmFresh = null;
  renderBookmarklet();
}

async function generateBookmarklet() {
  const session = getToken();
  if (appState.bmBusy || !appState.readerUnlocked) return;
  const operation = ++appState.bmOperation;
  const valid = () => operation === appState.bmOperation && appState.readerUnlocked &&
    session === getToken() && currentView() === "library" && !$("bookmarklet-section").hidden;
  if (appState.bmStatus?.status === "active") {
    const { askConfirm } = await loadDialog();
    if (!(await askConfirm({
      title: "重新生成书签?",
      body: "旧书签会立即失效，书签栏里的旧书签需要删除并换成新的。新书签只显示一次。",
      confirmText: "重新生成",
    }))) return;
  }
  if (!valid()) return;
  appState.bmFresh = null;
  appState.bmBusy = true;
  renderBookmarklet();
  try {
    // 先加载书签模块再轮换凭据,避免弱网加载失败导致旧书签白白作废
    const { bookmarkletHref } = await loadBookmarklet();
    if (!valid()) return;
    const r = await api.rotateBookmarkletToken();
    if (!appState.readerUnlocked || session !== getToken()) return;
    appState.bmStatus = { status: "active", expiresAt: r.expiresAt };
    if (!valid()) return;
    const href = bookmarkletHref(r.token);
    if (href === "#") throw new Error("书签凭据格式不正确");
    appState.bmFresh = { href, expiresAt: r.expiresAt };
  } catch (e) {
    if (!isAbortError(e)) showStatus(`生成失败:${e.message}`, true);
  } finally {
    appState.bmBusy = false;
    renderBookmarklet();
  }
  if (appState.bmFresh) $("bookmarklet").focus();
}

async function revokeBookmarklet() {
  if (appState.bmBusy || !appState.readerUnlocked) return;
  const { askConfirm } = await loadDialog();
  if (!(await askConfirm({
    title: "停用书签?",
    body: "当前书签会立即失效，书签导入将无法使用，直到重新生成。",
    confirmText: "停用",
    danger: true,
  }))) return;
  appState.bmBusy = true;
  renderBookmarklet();
  try {
    const r = await api.revokeBookmarkletToken();
    if (!appState.readerUnlocked) return;
    appState.bmFresh = null;
    appState.bmStatus = r?.bookmarklet ?? { status: "none", expiresAt: null };
  } catch (e) {
    if (!isAbortError(e)) showStatus(`停用失败:${e.message}`, true);
  } finally {
    appState.bmBusy = false;
    renderBookmarklet();
  }
  $("bm-generate").focus();
}

async function copyBookmarklet() {
  const href = appState.bmFresh?.href;
  if (!href) return;
  const live = $("bm-live");
  const btn = $("bm-copy");
  let ok = false;
  try {
    await navigator.clipboard.writeText(href);
    ok = true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = href;
    ta.readOnly = true;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
  }
  live.textContent = ok ? "已复制" : "复制失败，请长按上面的链接手动复制";
  if (ok) {
    if (btn) {
      btn.textContent = "已复制 ✓";
      clearTimeout(appState.bmCopyTimer);
      appState.bmCopyTimer = setTimeout(() => { btn.textContent = "复制书签代码"; }, 2500);
    }
    showStatus("书签代码已复制");
  } else {
    showStatus("复制失败，请长按上方书签按钮手动复制", true);
  }
  setTimeout(() => { if (live.textContent) live.textContent = ""; }, 3000);
}

/* ── 新手引导 ── */
let activeTour = null;

async function openOnboarding({ firstRun = false, restoreTo } = {}) {
  if (activeTour || !appState.readerUnlocked) return;
  if (firstRun && document.querySelector("dialog[open]")) return openFromHash();
  const session = getToken();
  const tourController = new AbortController();
  const request = () => settle(api.getOnboardingDemo({ silentAuth: true, signal: tourController.signal }));
  let demoP = request();
  activeTour = { close: () => { tourController.abort(); activeTour = null; } };
  let startTour;
  try {
    ({ startTour } = await loadOnboarding());
  } catch {
    if (tourController.signal.aborted) return;
    activeTour.close();
    if (firstRun) openFromHash();
    showStatus("新手引导暂时没能打开，可稍后从账号菜单重试。");
    return;
  }
  if (tourController.signal.aborted) return;
  if (!appState.readerUnlocked || session !== getToken()) return activeTour.close();
  if (firstRun && document.querySelector("dialog[open]")) return openFromHash();
  const priorHash = location.hash;
  const priorScriptId = currentView() === "reader" ? readerCtrl?.getCurrentScriptId() : null;
  const priorLibraryY = currentView() === "library" ? scrollY : appState.libraryScrollY;
  const savedPrefs = getAnnPrefs();
  const query = $("script-url").value;
  const cameFromEmpty = restoreTo?.matches(".empty-action");
  if (currentView() === "reader") clearCurrent();
  setView("library");
  const exitDemo = () => {
    if (readerCtrl) {
      readerCtrl.exitDemoReader(savedPrefs);
    } else {
      document.body.classList.remove("onboarding-demo");
      setView("library");
    }
  };
  const tour = startTour({
    bookmarkletEnabled: appState.bmEnabled, ttsEnabled: appState.ttsEnabled,
    async loadDemo() {
      demoP ??= request();
      const result = await demoP;
      if (result.error) { demoP = null; throw result.error; }
      return result.value;
    },
    async enterDemoReader(bundle) {
      const readerToken = clearCurrent();
      const ctrl = await ensureReader();
      // 慢网下用户可能在等待阅读器模块期间退出引导:同时校验 signal 和 token,绝不把示范本延迟打开
      if (tourController.signal.aborted || !readerScope.isCurrent(readerToken)) return;
      await ctrl.enterDemoReader(bundle, { readerToken, signal: tourController.signal });
    },
    applyDemoAnnotations: () => readerCtrl?.applyDemoAnnotations() ?? false,
    clearDemoAnnotations: () => readerCtrl?.clearDemoAnnotations(),
    showLibrary: exitDemo,
    closePanels() {
      closePopover({ restoreFocus: false });
      readerCtrl?.closeDemoPanels();
    },
    onDone(action) {
      tourController.abort();
      activeTour = null;
      if ($("script-url").value !== query) {
        $("script-url").value = query;
        shelf.renderLibrary();
      }
      exitDemo();
      appState.libraryScrollY = priorLibraryY;
      if (!priorHash) scrollTo(0, priorLibraryY);
      if (!action || !appState.readerUnlocked || session !== getToken()) return;
      if (appState.onboardingNeeded) {
        appState.onboardingNeeded = false;
        void api.completeOnboarding(action).catch(() => {
          if (session === getToken()) appState.onboardingNeeded = true;
        });
      }
      if (priorScriptId) void openScript(priorScriptId);
      else if (priorHash) openFromHash();
      else {
        const button = cameFromEmpty ? document.querySelector(".empty-action") : restoreTo;
        (firstRun || !button?.isConnected ? $("script-url") : button).focus({ preventScroll: true });
      }
    },
  });
  activeTour = {
    close() {
      tourController.abort();
      tour.close();
    },
  };
}

function unlock(me, { listP = null, vocabP = null } = {}) {
  hideStatus("task");
  rememberAccount(me);
  setReadingAccount(me.slug ?? me.name);
  appState.readerUnlocked = true;
  syncViewInert();
  syncBookmarkletImport(me);
  renderMe(me);
  const hadFilter = Boolean(location.search);
  shelf.readFilterFromUrl();
  if (!shelf.hasHydratedItems() || hadFilter) shelf.renderLibrary();
  void shelf.refreshList(listP);
  void shelf.loadTagVocabulary(vocabP);
  appState.onboardingNeeded = me?.onboarding?.needed === true;
  if (appState.onboardingNeeded) {
    void openOnboarding({ firstRun: true, restoreTo: currentView() === "library" ? $("script-url") : null });
  } else openFromHash();
}

/** 用已存会话令牌恢复登录;复用 <head> 启动预取,免去等待模块下载后再发起首轮网络请求 */
async function tryRestore() {
  const token = getToken();
  if (!token) return goToLogin();
  const boot = window.__piaBoot;
  delete window.__piaBoot;
  const bootMatch = Boolean(boot && boot.token === token);
  const meP = api.me(bootMatch ? { prefetched: boot.me, prefetchedToken: boot.token } : {});
  const listP = api.listScriptsConditional({
    silentAuth: true,
    ...(bootMatch
      ? { prefetched: boot.scripts, prefetchedToken: boot.token, etag: boot.scriptsEtag }
      : { etag: shelf.cachedEtag() }),
  }).catch(() => null);
  const vocabP = api.tagVocabulary({
    silentAuth: true,
    priority: "low",
    ...(bootMatch ? { prefetched: boot.vocab, prefetchedToken: boot.token } : {}),
  }).catch(() => null);
  const rawHash = (location.hash || "").replace(/^#/, "");
  const bootId = rawHash && /^[\w-]+$/.test(rawHash) ? rawHash : "";
  if (bootId) {
    void ensureReader().catch(() => {});
    const idMatch = bootMatch && boot.scriptId === bootId;
    const scriptP = api.getScript(bootId, {
      silentAuth: true,
      ...(idMatch ? { prefetched: boot.script, prefetchedToken: boot.token } : {}),
    });
    const annP = settle(api.getAnnotations(bootId, {
      silentAuth: true,
      ...(idMatch ? { prefetched: boot.annotations, prefetchedToken: boot.token } : {}),
    }));
    const anaP = settle(api.getAnalysis(bootId, {
      silentAuth: true,
      ...(idMatch ? { prefetched: boot.analysis, prefetchedToken: boot.token } : {}),
    }));
    // 防止在 /api/me 失败放弃预取时触发 unhandledrejection
    scriptP.catch(() => {});
    appState.bootScriptPrefetch = { id: bootId, scriptP, annP, anaP };
  }
  let me;
  try {
    me = await meP;
    if (getToken() !== token) return;
  } catch (e) {
    if (getToken() !== token) return;
    appState.bootScriptPrefetch = null;
    const message = e instanceof TypeError ? "无法连接服务器,请确认服务已启动" : "服务暂时不可用,请稍后再试";
    showStatus(message, { layer: "task", sticky: true, action: { label: "重试", run: tryRestore } });
    return;
  }
  // 身份已确认:即使后续界面初始化出错也先放行,不困在登录门
  try {
    unlock(me, { listP, vocabP });
  } catch (e) {
    appState.bootScriptPrefetch = null;
    console.error("界面初始化异常", e);
    showStatus(`界面初始化出错:${e?.message || e}(请强制刷新 Cmd+Shift+R)`, true);
  }
}

const isTyping = (target) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/** 全局快捷键:Esc 收起弹层,/ 搜书架,其余阅读器快捷键委托给懒加载控制器 */
function onGlobalKey(event) {
  if (activeTour) return;
  if (event.defaultPrevented || !appState.readerUnlocked || document.querySelector("dialog[open]")) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    readerCtrl?.handleGlobalKey(event);
    return;
  }
  if (event.key === "Escape") {
    if (appState.openPop) {
      event.preventDefault();
      closePopover();
    } else if (readerCtrl?.handleGlobalKey(event)) {
      return;
    } else if (shelf.managing && currentView() === "library") {
      event.preventDefault();
      shelf.setShelfManaging(false);
      shelf.renderLibrary();
      $("btn-manage-shelf").focus();
    } else if (!$("status").hidden) {
      event.preventDefault();
      hideStatus();
    }
    return;
  }
  if (appState.openPop || event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
  if (event.key === "/" && currentView() === "library") {
    event.preventDefault();
    $("script-url").focus();
  } else if (currentView() === "reader") {
    readerCtrl?.handleGlobalKey(event);
  }
}

/* ── 初始化 ── */
function init() {
  history.scrollRestoration = "manual";
  initThemeSegments();

  // 书架与账号(返回书架按钮不依赖阅读器控制器,弱网或模块加载失败时仍可随时退回)
  on("btn-back", "onclick", goLibrary);
  bindPopover("account-btn", "account-menu");
  menuAction("btn-onboarding", () => openOnboarding({ restoreTo: $("account-btn") }));
  menuAction("btn-logout", async () => {
    const { askConfirm } = await loadDialog();
    if (!(await askConfirm({ title: "退出登录？", confirmLabel: "退出登录" }))) return;
    clearSessionView();
    clearCurrent({ clearHash: true });
    syncViewInert();
    await logoutAllSessions();
    goToLogin();
  });
  on("bookmarklet", "onclick", (e) => {
    e.preventDefault();
    showStatus(matchMedia("(pointer: coarse)").matches
      ? "手机上请用「复制书签代码」，再按下方步骤编辑书签"
      : "请把这个按钮【拖动】到浏览器书签栏，然后到原剧本页点击它");
  });
  on("btn-bookmarklet-help", "onclick", () => {
    const section = $("bookmarklet-section");
    section.hidden = !section.hidden;
    $("btn-bookmarklet-help").setAttribute("aria-expanded", String(!section.hidden));
    // 收起时清掉明文链接，减少 token 停留在页面上的时间
    if (section.hidden) clearBookmarkletResult();
  });
  on("bm-generate", "onclick", () => generateBookmarklet().catch(reportActionError));
  on("bm-revoke", "onclick", () => revokeBookmarklet().catch(reportActionError));
  on("bm-copy", "onclick", () => void copyBookmarklet());
  on("btn-fetch", "onclick", fetchScript);
  on("btn-upload", "onclick", () => $("file-input").click());
  on("file-input", "onchange", uploadFile);
  shelf.bindControls();

  // 桌面鼠标悬停在有效剧本卡片上时提前预热阅读器样式，真实点按时再拉取阅读器控制器，
  // 既提前消除 CSS 等待，又避免在手机滑动书架时误触发模块加载。
  const warmCssOnHover = (event) => {
    if (shelf.managing || event.pointerType !== "mouse" || readerCssReady || readerCssPromise) return;
    if (event.currentTarget === $("script-list") && !event.target.closest?.("a.grow")) return;
    void ensureReaderStyles().catch(() => {});
  };
  const warmOnOpenIntent = (event) => {
    if (shelf.managing) return;
    if (event.currentTarget === $("script-list") && !event.target.closest?.("a.grow")) return;
    if (!readerCtrl && !readerCtrlPromise) void ensureReader().catch(() => {});
  };
  $("script-list")?.addEventListener("pointerover", warmCssOnHover, { passive: true });
  $("continue-card")?.addEventListener("pointerover", warmCssOnHover, { passive: true });
  $("script-list")?.addEventListener("pointerdown", warmOnOpenIntent, { passive: true });
  $("continue-card")?.addEventListener("pointerdown", warmOnOpenIntent, { passive: true });

  // 书架拖拽上传剧本文件
  const libEl = $("library");
  if (libEl) {
    let dragDepth = 0;
    const hasFiles = (e) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    libEl.addEventListener("dragenter", (e) => {
      if (!appState.readerUnlocked || currentView() !== "library" || !hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      libEl.classList.add("drop-active");
    });
    libEl.addEventListener("dragover", (e) => {
      if (!appState.readerUnlocked || currentView() !== "library" || !hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    });
    libEl.addEventListener("dragleave", () => {
      if (dragDepth > 0 && --dragDepth === 0) libEl.classList.remove("drop-active");
    });
    libEl.addEventListener("drop", (e) => {
      dragDepth = 0;
      libEl.classList.remove("drop-active");
      if (!appState.readerUnlocked || currentView() !== "library") return;
      const files = e.dataTransfer?.files;
      const file = files?.[0];
      if (!file) return;
      e.preventDefault();
      void uploadSelectedFile(file, { extraFiles: Math.max(0, (files?.length ?? 1) - 1) });
    });
  }

  document.addEventListener("pointerdown", (event) => {
    if (!appState.openPop || (activeTour && event.target.closest(".ob-card"))) return;
    if (appState.openPop.panel.contains(event.target) || appState.openPop.button.contains(event.target)) return;
    closePopover({ restoreFocus: false });
  });
  document.addEventListener("keydown", onGlobalKey);
  window.addEventListener("pagehide", () => {
    clearBookmarkletResult();
    readerCtrl?.flushReadingPos({ keepalive: true });
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      readerCtrl?.flushReadingPos({ keepalive: true });
    } else if (appState.readerUnlocked && currentView() === "reader") {
      readerCtrl?.onResumeVisibility();
    } else if (appState.readerUnlocked && currentView() === "library" && Date.now() - shelf.lastSyncAt >= 5000) {
      void shelf.refreshList(null, { quiet: true, reusePending: true });
    }
  });
  const initialToken = getToken();
  const revalidateBfcacheSession = async () => {
    const token = getToken();
    if (!token || token !== initialToken) {
      clearSessionView();
      if (location.hash) history.replaceState(null, "", `${location.pathname}${location.search}`);
      location.reload();
      return;
    }
    appState.readerUnlocked = false;
    syncViewInert();
    try {
      const me = await api.me();
      if (getToken() !== token) return;
      appState.readerUnlocked = true;
      syncViewInert();
      renderMe(me);
      if (currentView() === "library") void shelf.refreshList(null, { quiet: true, reusePending: true });
    } catch (err) {
      if (appState.handlingUnauthorized || getToken() !== token) return;
      const message = err instanceof TypeError ? "无法连接服务器,请确认网络后重试" : "会话校验失败,请稍后重试";
      showStatus(message, { layer: "task", sticky: true, action: { label: "重试", run: () => void revalidateBfcacheSession() } });
    }
  };
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    void revalidateBfcacheSession();
  });
  window.addEventListener("storage", (event) => {
    if (event.key === null || (event.key === "pia.token" && event.oldValue !== event.newValue)) {
      clearSessionView();
      // 跨标签页切换账号时清掉原账号正在阅读的 #本号,防止新账号刷新后自动把旧账号剧本收入书架
      if (location.hash) history.replaceState(null, "", `${location.pathname}${location.search}`);
      location.reload();
    }
  });
  window.addEventListener("hashchange", openFromHash);

  // 先用本地书架快照首帧上屏(stale-while-revalidate),再复用 <head> 预取校验会话并静默刷新。
  if (getToken()) shelf.hydrateCache({ render: currentView() === "library" });
  tryRestore().catch((error) => showStatus(error.message, true));
}

function bootApp() {
  shelf = createShelf({
    $, on, appState,
    currentScriptId: () => readerCtrl?.getCurrentScriptId() ?? null,
    flushCurrentProgress: () => readerCtrl?.flushReadingPos(),
    currentView,
    clearCurrent, setView, showStatus, isAbortError, fetchScript, openFromLibrary, openOnboarding, syncChipFade,
  });
  init();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootApp, { once: true });
} else {
  bootApp();
}
