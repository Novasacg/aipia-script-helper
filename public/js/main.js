import { logoutAllSessions } from "./session.js?v=2";
import { cleanDescription } from "./http.js?v=1";
import { HttpError, annotateSSE, api, fetchAipiaxiDetail, setUnauthorizedHandler, uploadFileSSE, watchAnnotationSSE } from "./api.js?v=37";
import { applyAnnPrefsState, applyAnnotations, clearLineToggle, initAnnotationControls, setLinePlayer, syncAnnotationToggles } from "./annotations.js?v=22";
import { applyMyRoles, renderScript } from "./reader.js?v=18";
import { createRequestScope } from "./request-scope.js?v=1";
import { renderRoleChips, roleColor } from "./roles.js?v=4";
import {
  getAnnPrefs, getMyRoles, getRoleSpeeds, getRoleVoices, getToken,
  setMyRoles, setReadingAccount, setToken,
} from "./settings.js?v=8";
import { initThemeSegments } from "./theme.js?v=7";
import { initReaderFontSize, initReaderBold } from "./reader-font.js?v=6";
import { createShelf, scriptRef, validReadPos } from "./shelf.js?v=13";
import { createAnalysisPanel } from "./analysis-panel.js?v=13";
import { openOutlineDialog } from "./outline-dialog.js?v=5";
import { askConfirm } from "./dialog.js?v=5";
import { annotationsChanged, handleTtsKey, isSpeakable, playFrom, refreshLinePlayer, stopLineAudio, toggleLine } from "./tts.js?v=33";
import { createBgmPlayer } from "./bgm.js?v=4";

// 非首屏重型弹窗按需懒加载,减少首屏 JS 下载体积和模块瀑布往返
const loadOnboarding = () => import("./onboarding.js?v=5");
const loadPrintExport = () => import("./print-export.js?v=38");
const loadPromptDialog = () => import("./prompt-dialog.js?v=8");
const loadTagDialog = () => import("./tag-dialog.js?v=7");
const loadVoices = () => import("./voices.js?v=34");
const loadBookmarklet = () => import("./bookmarklet.js?v=7");

const $ = (id) => document.getElementById(id);
const bgmPlayer = createBgmPlayer($("bgm-panel"), {
  onTracksChange: (tracks) => syncBgmPills(tracks.length > 0),
});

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
  statusTimer: null,
  statusAction: null,
  statusSticky: false,
  statusDuration: 5000,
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

const readerState = {
  current: null,
  annotationRun: null,
  annotationReattach: null, // 断线等待重连期间,示范朗读仍等待标注。
  annotationRunSeq: 0,
  annotationProgressHideTimer: null,
  annStatus: "none",
  annotationItems: {},
  titleObserver: null,
  posSaveTimer: null,
  mineScrollTimer: null,
  nextMineFrame: 0,
  readMeterFrame: 0,
  backgroundHintShown: false,
};

const readerScope = createRequestScope();
const ANNOTATION_REVEAL_INTERVAL_MS = 40;

/* ── 状态提示(可带一个操作按钮,如「撤销」) ── */
function scheduleStatusHide(ms = appState.statusDuration) {
  clearTimeout(appState.statusTimer);
  if (!appState.statusSticky && !$("status").hidden) appState.statusTimer = setTimeout(hideStatus, ms);
}
function showStatus(message, options = false) {
  const { sticky = false, action = null } = typeof options === "object" ? options : { sticky: options };
  const el = $("status");
  $("status-text").textContent = message;
  const actionBtn = $("status-action");
  const closeBtn = $("status-close");
  appState.statusAction = action;
  appState.statusSticky = Boolean(sticky);
  appState.statusDuration = action ? 7000 : 5000;
  actionBtn.hidden = !action;
  actionBtn.textContent = action?.label ?? "";
  if (closeBtn) closeBtn.hidden = !appState.statusSticky;
  el.classList.toggle("has-action", Boolean(action));
  el.classList.toggle("is-sticky", appState.statusSticky);
  el.hidden = false;
  scheduleStatusHide();
}
function hideStatus() {
  clearTimeout(appState.statusTimer);
  appState.statusAction = null;
  appState.statusSticky = false;
  const el = $("status");
  const hadFocus = Boolean(el && document.activeElement && el.contains(document.activeElement));
  el.classList.remove("has-action", "is-sticky");
  el.hidden = true;
  if (hadFocus && appState.readerUnlocked) {
    const target = currentView() === "reader" ? $("btn-back") : $("shelf-title");
    target?.focus({ preventScroll: true });
  }
}
function clearTransientStatus() {
  if (!appState.statusAction) hideStatus();
}

const isAbortError = (err) => err?.name === "AbortError";
const isMissingError = (err) => err instanceof HttpError && err.status === 404;
const isReaderCurrent = (readerToken) =>
  readerScope.isCurrent(readerToken) && readerState.current?.readerToken === readerToken;

function readerRequest(readerToken, request) {
  const controller = new AbortController();
  const unregister = readerScope.register(readerToken, controller);
  return Promise.resolve()
    .then(() => request(controller.signal))
    .finally(unregister);
}

const settle = (promise) => promise.then(
  (value) => ({ value, error: null }),
  (error) => ({ value: null, error }),
);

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
    clearBookmarkletResult();
    if (hadFocusInHidden) $("btn-back")?.focus({ preventScroll: true });
  }
  if (prev !== view && view === "library") {
    stopLineAudio();
    bgmPlayer.stop();
    // 刚保存的云端进度与最近阅读时间已同步到内存书架,回到书架立刻重画不等待网络
    shelf.renderLibrary();
    if (hadFocusInHidden) $("shelf-title")?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      if (currentView() === "library") scrollTo(0, appState.libraryScrollY);
    });
  }
}

function syncViewInert() {
  const view = currentView();
  $("library").inert = !appState.readerUnlocked || view !== "library";
  $("main").inert = !appState.readerUnlocked || view !== "reader";
  analysis.syncAnalysisPanel();
}

function setReaderEmpty(message) {
  const reader = $("reader");
  reader.textContent = "";
  if (!message) return;
  const empty = document.createElement("div");
  empty.className = "empty-state";
  empty.textContent = message;
  reader.append(empty);
}

const cssScrollTimeline = typeof CSS !== "undefined" && Boolean(CSS.supports?.("animation-timeline", "scroll(root block)"));

function updateReadMeter() {
  readerState.readMeterFrame = 0;
  const meter = $("read-meter");
  if (!readerState.current || currentView() !== "reader" || scrollY <= 4) {
    meter.hidden = true;
    return;
  }
  const max = document.documentElement.scrollHeight - innerHeight;
  meter.hidden = max <= 20;
  if (!meter.hidden && !cssScrollTimeline) {
    meter.firstElementChild.style.transform = `scaleX(${Math.min(1, Math.max(0, scrollY / max))})`;
  }
}

function scheduleReadMeter() {
  if (readerState.readMeterFrame) return;
  readerState.readMeterFrame = requestAnimationFrame(updateReadMeter);
}

function clearCurrent({ clearHash = false } = {}) {
  flushReadingPos({ keepalive: true });
  stopLineAudio();
  for (const dialog of document.querySelectorAll("dialog[open]#outline-dialog, dialog[open].voice-dialog, dialog[open].tag-dialog")) {
    dialog.close();
  }
  clearTimeout(readerState.mineScrollTimer);
  if (readerState.readMeterFrame) {
    cancelAnimationFrame(readerState.readMeterFrame);
    readerState.readMeterFrame = 0;
  }
  const readerToken = readerScope.advance();
  bgmPlayer.clear();

  if (readerState.annotationRun?.progressTimer) clearInterval(readerState.annotationRun.progressTimer);
  cancelAnnotationReveal(readerState.annotationRun);
  readerState.annotationRun = null;
  if (readerState.annotationReattach?.timer) clearTimeout(readerState.annotationReattach.timer);
  readerState.annotationReattach = null;
  if (readerState.annotationProgressHideTimer) clearTimeout(readerState.annotationProgressHideTimer);
  readerState.annotationProgressHideTimer = null;

  readerState.annStatus = "none";
  readerState.annotationItems = {};
  readerState.current = null;
  updateReadMeter();
  analysis.reset();
  closePopover({ restoreFocus: false });
  readerState.titleObserver?.disconnect();

  $("reader-header").hidden = true;
  $("reader-title").textContent = "";
  $("bar-title").textContent = "";
  $("reader-bar").classList.remove("show-title");
  setDescription("");
  $("source-badge").textContent = "";
  $("source-badge").hidden = true;
  $("role-chips").textContent = "";
  setAnnProgress("");
  setAnnMeter(null);
  document.body.classList.remove("has-mine");
  document.title = "走本记";
  setReaderEmpty("");
  renderAnnButtons();
  updateNextMine();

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
  flushReadingPos({ keepalive: true });
  if (appState.enteredFromLibrary && location.hash) {
    history.back();
    return;
  }
  clearCurrent({ clearHash: true });
  setView("library");
  void shelf.refreshList();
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
    const doc = await api.addScript(query).catch(async (err) => {
      // 服务器没有这个本(服务器不连爱Pia戏):浏览器自己去取详情,再交给服务器入库
      if (!(err instanceof HttpError) || err.code !== "fetch_in_browser") throw err;
      const detail = await fetchAipiaxiDetail(ref.id);
      if (getToken() !== session) throw new DOMException("Session changed", "AbortError");
      return api.addScriptFromBrowser(query, detail);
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
  showStatus(`正在处理《${file.name}》…${suffix}`, { sticky: true, action: cancelAction });
  let result = null;
  let errMsg = null;
  const startToken = readerScope.current();
  const startActivity = shelf.activitySeq;
  try {
    await uploadFileSSE(file, (event, data) => {
      if (event === "stage") showStatus(data.message, { sticky: true, action: cancelAction });
      else if (event === "progress") showStatus(`AI 整理中 ${data.done}/${data.total} 段…`, { sticky: true, action: cancelAction });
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

/** 简介默认收成两行;只有确实被截断时才显示「展开」 */
function setDescription(text) {
  const desc = $("reader-desc");
  const toggle = $("desc-toggle");
  desc.textContent = text;
  desc.hidden = !text;
  desc.classList.remove("expanded");
  toggle.hidden = true;
  toggle.setAttribute("aria-expanded", "false");
  toggle.textContent = "展开";
  if (!text) return;
  requestAnimationFrame(() => {
    toggle.hidden = desc.scrollHeight <= desc.clientHeight + 2;
  });
}

async function applyLoadedAnnotations(doc, readerToken, annP, { restorePos = false, initialPos = null } = {}) {
  const { value: ann, error } = await annP;
  if (!isReaderCurrent(readerToken)) return;
  if (error) {
    if (isAbortError(error)) return;
    if (isMissingError(error)) readerState.annStatus = "none";
    else {
      readerState.annStatus = "error";
      showStatus(`加载标注失败:${error.message}`, true);
    }
  } else if (ann?.items && Object.keys(ann.items).length) {
    readerState.annotationItems = { ...ann.items };
    applyAnnotations(readerState.current.lineEls, ann.items);
    readerState.annStatus = ann.complete === false ? "partial" : "complete";
  } else {
    // An empty partial has nothing the user can resume from.
    readerState.annotationItems = {};
    readerState.annStatus = "none";
  }
  renderAnnButtons();
  // 标注插进正文会撑高版面,等它们上屏后再回到上次读到的位置
  if (restorePos) restoreReadingPos(doc.id, readerToken, initialPos);
  updateNextMine();
  // 后台还在标(刷新前发起的,或别人正在标同一本):自动接回进度
  if (!error && ann?.running) void annotate(false, undefined, { mode: "watch", running: ann.running });
}

async function retryLoadAnnotations() {
  if (!readerState.current || readerState.annStatus !== "error") return;
  const { doc, readerToken } = readerState.current;
  readerState.annStatus = "loading";
  renderAnnButtons();
  const annP = settle(readerRequest(readerToken, (signal) => api.getAnnotations(doc.id, { signal })));
  await applyLoadedAnnotations(doc, readerToken, annP);
}

/* ── 打开剧本 ── */
async function openScript(id) {
  clearTransientStatus();
  const readerToken = clearCurrent();
  setView("reader");
  scrollTo(0, 0);
  // 书架里已有的信息先上屏,正文到了再补全,点进来不会对着空白等
  const known = shelf.findItem(id);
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
  // 三个请求并行发起:标注/分析只依赖 id,不必等正文返回再串行请求;若启动预取已命中同本号则直接复用
  const pre = appState.bootScriptPrefetch && String(appState.bootScriptPrefetch.id) === String(id) ? appState.bootScriptPrefetch : null;
  appState.bootScriptPrefetch = null;
  const scriptP = pre?.scriptP ?? readerRequest(readerToken, (signal) => api.getScript(id, { signal }));
  const annP = pre?.annP ?? settle(readerRequest(readerToken, (signal) => api.getAnnotations(id, { signal })));
  const anaP = pre?.anaP ?? settle(readerRequest(readerToken, (signal) => api.getAnalysis(id, { signal })));
  try {
    const doc = await scriptP;
    if (!readerScope.isCurrent(readerToken)) return;
    const hasServerPos = Object.prototype.hasOwnProperty.call(doc, "readPos");
    const initialPos = hasServerPos ? validReadPos(doc.readPos) : shelf.readPosOf(doc.id);
    shelf.applyReadingToLibraryItem(doc.id, {
      lastReadAt: doc.lastReadAt || new Date().toISOString(),
      ...(hasServerPos ? { readPos: initialPos } : {}),
    });
    showDoc(doc, readerToken, initialPos);
    // 打开成功后把地址栏同步到 #本号(便于复制分享、刷新保持、浏览器后退);
    // 后退/前进触发的打开(此时 location.hash 已等于目标)不再入栈,天然防循环。
    const hash = "#" + encodeURIComponent(id);
    if (location.hash !== hash) history.pushState(null, "", hash);
    // 书架里已有这本就不必再扫一遍全书架;只有新打开的分享链接才刷新书架
    if (!known) void shelf.refreshList();

    await Promise.all([
      applyLoadedAnnotations(doc, readerToken, annP, { restorePos: true, initialPos }),
      analysis.applyLoadedAnalysis(readerToken, anaP),
    ]);
  } catch (err) {
    if (!readerScope.isCurrent(readerToken) || isAbortError(err)) return;
    readerScope.cancel(readerToken);
    setReaderEmpty("打开失败,请返回书架重试");
    showStatus(`打开失败:${err.message}`, true);
  }
}

const currentRoles = (id) => readerState.current?.demo ? readerState.current.demoRoles : getMyRoles(id);

function showDoc(doc, readerToken, initialPos = null, demo = false) {
  if (!readerScope.isCurrent(readerToken)) return;
  stopLineAudio();
  const { lineEls } = renderScript($("reader"), demo ? { ...doc, paragraphs: doc.paragraphs.filter(p => p.type !== "image") } : doc);
  if (!readerScope.isCurrent(readerToken)) return;
  readerState.current = { doc, lineEls, readerToken, demo, demoRoles: [], savedPos: initialPos, lastY: scrollY };
  if (!demo) bgmPlayer.setScript(doc);

  $("reader-header").hidden = false;
  readerState.annStatus = "loading";
  analysis.reset({ loading: !demo });
  $("reader-title").textContent = doc.title;
  $("bar-title").textContent = doc.title;
  setDescription(cleanDescription(doc.description, doc.title));
  const badge = $("source-badge");
  badge.hidden = !doc.maybeTruncated;
  badge.textContent = doc.maybeTruncated ? "可能不完整 · 建议用书签导入全文" : "";

  showDocChips(doc);
  readerState.current.mineLines = applyMyRoles($("reader"), currentRoles(doc.id));
  syncAnnotationToggles($("reader"));
  document.title = `${doc.title} - 走本记`;
  renderAnnButtons();
  observeTitle();
  updateNextMine();
  updateReadMeter();
}

function showDocChips(doc) {
  const realRoles = doc.roles.filter((r) => !r.voiceEffect); // 干音角色是音效,不上"我的角色"
  const container = $("role-chips");
  renderRoleChips(container, realRoles, currentRoles(doc.id), (roleName) => {
    const cur = currentRoles(doc.id);
    const next = cur.includes(roleName) ? cur.filter((r) => r !== roleName) : [...cur, roleName];
    readerState.current.mineCursor = null;
    if (readerState.current.demo) readerState.current.demoRoles = next;
    else setMyRoles(doc.id, next);
    readerState.current.mineLines = applyMyRoles($("reader"), next);
    refreshLinePlayer();
    syncAnnotationToggles($("reader"));
    // 保留原来的节点，让键盘焦点继续停在刚切换的角色上。
    realRoles.forEach((role, index) => {
      const chip = container.children[index];
      const selected = next.includes(role.name);
      chip.classList.toggle("mine", selected);
      chip.setAttribute("aria-pressed", String(selected));
    });
    updateNextMine();
  });
  syncChipFade(container);
}

/* 窄屏角色 chip 横向滚动:按滚动位置给左右边缘加渐隐，提示还有更多 */
function syncChipFade(el = $("role-chips")) {
  const max = el.scrollWidth - el.clientWidth;
  el.classList.toggle("fade-start", max > 2 && el.scrollLeft > 2);
  el.classList.toggle("fade-end", max - el.scrollLeft > 2);
}
function initChipFade() {
  const el = $("role-chips");
  el.addEventListener("scroll", () => syncChipFade(el), { passive: true });
  if (typeof ResizeObserver === "function") new ResizeObserver(() => syncChipFade(el)).observe(el);
}

/* ── 顶栏标题:页头大标题滚出视野后,顶栏才显示小标题 ── */
function observeTitle() {
  readerState.titleObserver?.disconnect();
  if (!("IntersectionObserver" in window)) {
    $("reader-bar").classList.add("show-title");
    return;
  }
  const barHeight = $("reader-bar").offsetHeight || 52;
  readerState.titleObserver = new IntersectionObserver(([entry]) => {
    $("reader-bar").classList.toggle("show-title", !entry.isIntersecting);
  }, { rootMargin: `-${barHeight}px 0px 0px 0px` });
  readerState.titleObserver.observe($("reader-title"));
}

/* ── 阅读位置:记住读到哪,下次打开接着读 ── */
// 阅读线比跳转落点(scroll-margin-top = 顶栏 + 14px)略低:跳过去的那段算「正在读」,反复打开不会往前漂
const readingLineY = () => $("reader-bar").getBoundingClientRect().bottom + 18;

/** 视口顶部(顶栏下沿)正在读的段落 */
function topBlock() {
  const blocks = $("reader").children;
  const y = readingLineY();
  let lo = 0;
  let hi = blocks.length - 1;
  let found = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].getBoundingClientRect().bottom > y) {
      found = blocks[mid];
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return found;
}

function scheduleSavePos() {
  if (!readerState.current) return;
  clearTimeout(readerState.posSaveTimer);
  readerState.posSaveTimer = setTimeout(() => flushReadingPos(), 500);
}

function flushReadingPos({ keepalive = false } = {}) {
  clearTimeout(readerState.posSaveTimer);
  readerState.posSaveTimer = null;
  if (!appState.readerUnlocked || !getToken() || !readerState.current || currentView() !== "reader") return;
  if (readerState.current.demo) return;
  if (readerState.current.resettingToTop) {
    if (scrollY <= 4) {
      readerState.current.resettingToTop = false;
      readerState.current.lastY = scrollY;
    }
    return;
  }
  const needsFlush = keepalive
    ? shelf.hasUnconfirmedProgress(readerState.current.doc.id)
    : shelf.hasUnsyncedProgress(readerState.current.doc.id);
  if (scrollY === (readerState.current.lastY ?? 0) && !needsFlush) return;
  const block = topBlock();
  const index = block?.dataset.paragraphIndex ?? block?.querySelector("[data-paragraph-index]")?.dataset.paragraphIndex;
  const max = document.documentElement.scrollHeight - innerHeight;
  const percent = max > 0 ? Math.round(Math.min(1, Math.max(0, scrollY / max)) * 100) : 0;
  const nextPos = { i: Math.max(0, Math.floor(Number(index ?? 0) || 0)), p: percent };
  readerState.current.lastY = scrollY;
  if (!needsFlush && readerState.current.savedPos && readerState.current.savedPos.i === nextPos.i && readerState.current.savedPos.p === nextPos.p) return;
  readerState.current.savedPos = nextPos;
  shelf.saveCloudProgress(readerState.current.doc.id, nextPos, { keepalive });
}

function restoreReadingPos(id, readerToken, initialPos = null) {
  const pos = initialPos ?? shelf.readPosOf(id);
  // 用户已经自己往下翻了就不打扰
  if (!pos || pos.p < 3 || pos.p >= 97 || scrollY > 40) return;
  const target = $("reader").querySelector(`[data-paragraph-index="${pos.i}"]`);
  if (!target) return;
  // 长正文有 content-visibility,先跳一次让浏览器落实布局,下一帧再校正
  target.scrollIntoView({ block: "start" });
  if (readerState.current?.readerToken === readerToken) readerState.current.lastY = scrollY;
  requestAnimationFrame(() => {
    if (!isReaderCurrent(readerToken)) return;
    target.scrollIntoView({ block: "start" });
    readerState.current.lastY = scrollY;
    showStatus(`接着上次读到的位置(${pos.p}%)`, {
      action: {
        label: "从头读",
        run: () => {
          if (!isReaderCurrent(readerToken)) return;
          const cur = readerState.current;
          cur.resettingToTop = true;
          clearTimeout(readerState.posSaveTimer);
          readerState.posSaveTimer = null;
          cur.savedPos = { i: 0, p: 0 };
          cur.lastY = 0;
          shelf.saveCloudProgress(id, { i: 0, p: 0 });
          scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
          setTimeout(() => {
            if (readerState.current === cur) cur.resettingToTop = false;
          }, 1200);
        },
      },
    });
  });
}

/* ── 我的下一句:选了角色后,一键跳到自己下一句台词(快捷键 N / Shift+N 上一句) ── */
function getMineLines() {
  if (readerState.current?.mineLines) return readerState.current.mineLines;
  const lines = [...$("reader").querySelectorAll(".dialogue.mine")];
  if (readerState.current) readerState.current.mineLines = lines;
  return lines;
}

function findMine(direction, lines = getMineLines(), y = readingLineY()) {
  if (!lines.length) return null;
  const cursor = readerState.current?.mineCursor ? lines.indexOf(readerState.current.mineCursor) : -1;
  if (cursor >= 0) return lines[cursor + direction] ?? null;
  // 按 DOM 顺序二分查找,滚动时仅触碰 O(log N) 个元素,保持离屏 content-visibility:auto 跳过布局
  if (direction > 0) {
    let lo = 0, hi = lines.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].getBoundingClientRect().top > y + 6) {
        ans = mid;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    return ans >= 0 ? lines[ans] : null;
  }
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].getBoundingClientRect().top < y - 6) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans >= 0 ? lines[ans] : null;
}

// 等平滑跳转结束再校验落点。手动翻到别处后，从新的阅读位置继续找台词。
function syncMineAfterScroll() {
  const line = readerState.current?.mineCursor;
  if (!line) return;
  const margin = parseFloat(getComputedStyle(line).scrollMarginTop);
  const targetY = scrollY + line.getBoundingClientRect().top - margin;
  const maxY = document.documentElement.scrollHeight - innerHeight;
  const reachableY = Math.max(0, Math.min(maxY, targetY));
  if (Math.abs(scrollY - reachableY) > 6) {
    readerState.current.mineCursor = null;
    updateNextMine();
  }
}

function updateNextMine() {
  if (readerState.nextMineFrame) return;
  readerState.nextMineFrame = requestAnimationFrame(() => {
    readerState.nextMineFrame = 0;
    const nav = $("mine-nav");
    const prevBtn = $("prev-mine");
    const btn = $("next-mine");
    const countEl = $("next-mine-count");
    const active = Boolean(readerState.current) && currentView() === "reader" && document.body.classList.contains("has-mine");
    const lines = active ? getMineLines() : [];
    const y = lines.length ? readingLineY() : 0;
    const next = lines.length ? findMine(1, lines, y) : null;
    const prev = lines.length ? findMine(-1, lines, y) : null;
    const any = Boolean(next || prev);
    if (nav) nav.hidden = !any;
    if (prevBtn) prevBtn.hidden = !prev;
    btn.hidden = !next;
    document.body.classList.toggle("has-next-mine", any);
    if (next) {
      btn.style.setProperty("--dot", next.style.color || "var(--accent)");
      if (countEl) {
        const idx = lines.indexOf(next);
        countEl.textContent = idx >= 0 && lines.length > 1 ? `${idx + 1}/${lines.length}` : "";
      }
    } else if (countEl) {
      countEl.textContent = "";
    }
  });
}

function jumpToMine(direction = 1) {
  const target = findMine(direction);
  if (!target) {
    showStatus(direction > 0 ? "后面没有你的台词了" : "前面没有你的台词了");
    return;
  }
  const activeNavBtn = document.activeElement === $("next-mine") || document.activeElement === $("prev-mine")
    ? document.activeElement
    : null;
  clearTimeout(readerState.mineScrollTimer);
  readerState.current.mineCursor?.classList.remove("jump-flash");
  readerState.current.mineCursor = target;
  updateNextMine();
  const far = Math.abs(target.getBoundingClientRect().top - readingLineY()) > innerHeight * 2;
  target.scrollIntoView({ block: "start", behavior: far || prefersReducedMotion() ? "auto" : "smooth" });
  target.classList.remove("jump-flash");
  void target.offsetWidth;
  target.classList.add("jump-flash");
  setTimeout(() => target.classList.remove("jump-flash"), 1600);
  if (activeNavBtn) {
    requestAnimationFrame(() => {
      if (activeNavBtn.hidden && target.isConnected) {
        if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
        target.focus({ preventScroll: true });
      }
    });
  }
}

const prefersReducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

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
  on(id, "onclick", () => {
    closePopover();
    action();
  });
}

/* ── AI 标注:服务端后台任务。刷新/关页面只断开观看,任务照常跑完;只有「暂停」才真正停止 ── */

const ANNOTATION_REATTACH_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

/** 服务端用 error 事件明确报告的失败(区别于网络断开) */
class AnnotationServerError extends Error {}

/** 正文里有标注时才显示演/景/心快捷开关 */
function syncAnnPresence() {
  document.body.classList.toggle("has-ann-content", Object.keys(readerState.annotationItems).length > 0);
}

/** 按当前标注 run + readerState.annStatus 渲染标注按钮的形态 */
function renderAnnButtons() {
  const annBtn = $("btn-annotate"), reBtn = $("btn-reannotate");
  if (!annBtn || !reBtn) return;
  syncAnnPresence();
  const run = readerState.annotationRun && isAnnotationRunCurrent(readerState.annotationRun) ? readerState.annotationRun : null;
  const reattaching = Boolean(readerState.annotationReattach && isReaderCurrent(readerState.annotationReattach.readerToken));
  let label = "";
  let title = "";
  let quiet = false;
  if (!readerState.current) label = "";
  else if (run) {
    label = run.cancelRequested ? "正在暂停…" : run.canCancel ? "暂停" : "他人标注中";
    title = run.canCancel ? "暂停后已标部分会保留,随时可以继续" : "这次标注由别人发起,完成后会自动显示";
    quiet = true;
  } else if (reattaching) {
    label = "重连中…";
    title = "连接中断,正在重新接回后台标注";
    quiet = true;
  } else if (readerState.annStatus === "error") label = "重试加载标注";
  else if (readerState.annStatus === "partial") {
    label = "继续标注";
    title = "接着上次停下的地方继续生成";
  } else if (readerState.annStatus === "none") {
    label = "生成标注";
    title = "AI 为每句台词写 演(表演)/ 景(场景)/ 心(潜台词)提示";
  }
  annBtn.hidden = !label;
  annBtn.textContent = label;
  annBtn.title = title;
  annBtn.classList.toggle("quiet", quiet);
  annBtn.disabled = Boolean((run && (!run.canCancel || run.cancelRequested)) || reattaching);
  reBtn.disabled = readerState.current?.demo || Boolean(run) || reattaching || !(readerState.annStatus === "complete" || readerState.annStatus === "partial");
}

/** short:手机顶栏放不下整句时显示的简写(如「21/201」) */
function setAnnProgress(text, title = "", short = "") {
  const progress = $("ann-progress");
  progress.textContent = text;
  progress.title = title;
  progress.hidden = !text;
  if (short) progress.dataset.short = short;
  else delete progress.dataset.short;
}

/** 顶栏下沿的细进度条;null 隐藏,0~1 为比例,"busy" 为不确定进度 */
function setAnnMeter(value) {
  const meter = $("ann-meter");
  meter.hidden = value === null;
  meter.classList.toggle("busy", value === "busy");
  meter.firstElementChild.style.width = typeof value === "number" ? `${Math.round(value * 1000) / 10}%` : "";
}

function isAnnotationRunCurrent(run) {
  return readerState.annotationRun === run &&
    isReaderCurrent(run.readerToken) &&
    readerState.current?.doc.id === run.scriptId &&
    readerState.current?.lineEls === run.lineEls;
}

/** 这本正在标注(含断线后等着接回):示范朗读遇到还没标到的句子先等 */
function annotationLive(scriptId) {
  const run = readerState.annotationRun;
  if (run && isAnnotationRunCurrent(run) && run.terminal === "pending") return run.scriptId === scriptId;
  return readerState.annotationReattach?.scriptId === scriptId && isReaderCurrent(readerState.annotationReattach.readerToken);
}

/** 清空屏幕上的旧标注(重新标注前用) */
function clearAnnotations(lineEls = readerState.current?.lineEls) {
  if (!lineEls) return;
  for (const lineEl of lineEls.values()) {
    lineEl.classList.remove("has-ann");
    clearLineToggle(lineEl);
    const bar = lineEl.nextElementSibling;
    if (bar && bar.classList.contains("ann-bar")) bar.remove();
  }
}

function restoreAnnotationSnapshot(run) {
  if (!isAnnotationRunCurrent(run)) return;
  clearAnnotations(run.lineEls);
  readerState.annotationItems = { ...run.previousItems };
  applyAnnotations(run.lineEls, readerState.annotationItems);
  readerState.annStatus = run.previousStatus;
  refreshLinePlayer();
}

/** 暂停:请服务端停止后台任务。已标部分由服务端落盘,结果经流里的 cancelled 事件送达 */
async function pauseAnnotate() {
  const run = readerState.annotationRun;
  if (!run || !isAnnotationRunCurrent(run) || !run.canCancel || run.cancelRequested) return;
  run.cancelRequested = true;
  renderAnnButtons();
  try {
    await api.cancelAnnotation(run.scriptId);
  } catch (err) {
    if (!isAnnotationRunCurrent(run)) return;
    run.cancelRequested = false;
    renderAnnButtons();
    // 404:任务刚好已经结束,流里会收到 done
    if (!(err instanceof HttpError && err.status === 404)) showStatus(`暂停失败:${err.message}`, true);
  }
}

function cancelAnnotationReveal(run) {
  const wait = run?.revealWait;
  if (!wait) return;
  clearTimeout(wait.timer);
  run.revealWait = null;
  wait.resolve(false);
}

async function waitForAnnotationReveal(run) {
  const waitMs = Math.max(0, run.lastRevealAt + ANNOTATION_REVEAL_INTERVAL_MS - Date.now());
  if (waitMs > 0) {
    const ready = await new Promise((resolve) => {
      const wait = {
        timer: setTimeout(() => {
          if (run.revealWait === wait) run.revealWait = null;
          resolve(true);
        }, waitMs),
        resolve,
      };
      run.revealWait = wait;
    });
    if (!ready) return false;
  }
  if (!isAnnotationRunCurrent(run)) return false;
  run.lastRevealAt = Date.now();
  return true;
}

/**
 * 跑一次标注会话。
 * - start:发起生成;若别的标签页/用户已在标同一本,服务端自动让我们旁观。
 * - watch:只接回进行中的后台任务(刷新后、断线重连时),不会发起新的生成。
 */
async function annotate(force, hint, { mode = "start", running = null, attempt = 0 } = {}) {
  if (readerState.current?.demo) return;
  if (!readerState.current || readerState.annotationRun || readerState.annStatus === "loading" || readerState.annStatus === "error") return;
  const controller = new AbortController();
  const run = {
    readerToken: readerState.current.readerToken,
    scriptId: readerState.current.doc.id,
    lineEls: readerState.current.lineEls,
    controller,
    unregister: null,
    runId: ++readerState.annotationRunSeq,
    mode,
    attempt,
    force: running ? Boolean(running.force) : force,
    canCancel: running ? running.canCancel !== false : true,
    previousStatus: running?.originalStatus ?? readerState.annStatus,
    previousItems: running?.originalItems ? { ...running.originalItems } : { ...readerState.annotationItems },
    receivedItem: false,
    cancelRequested: false,
    terminal: "pending",
    progressTimer: null,
    revealWait: null,
    lastRevealAt: 0,
  };
  run.unregister = readerScope.register(run.readerToken, controller);
  if (readerState.annotationReattach?.timer) clearTimeout(readerState.annotationReattach.timer);
  readerState.annotationReattach = null;
  readerState.annotationRun = run;
  if (readerState.annotationProgressHideTimer) clearTimeout(readerState.annotationProgressHideTimer);
  readerState.annotationProgressHideTimer = null;
  renderAnnButtons();
  const backgroundNote = "标注在服务器后台进行,刷新或关闭页面都不会中断";
  const startedAt = running?.startedAt ? Date.parse(running.startedAt) || Date.now() : Date.now();
  // 有条目进度时显示「标注中 21/201」;还没有逐条结果时带上秒数,让人知道还活着
  let counter = null;
  let waiting = "";
  const elapsed = () => `${Math.max(0, Math.round((Date.now() - startedAt) / 1000))}s`;
  const renderLive = () => {
    if (!isAnnotationRunCurrent(run)) return;
    if (counter?.total) {
      setAnnProgress(`标注中 ${counter.done}/${counter.total}`, `${backgroundNote} · 已用 ${elapsed()}`, `${counter.done}/${counter.total}`);
      setAnnMeter(counter.done / counter.total);
    } else if (waiting) {
      setAnnProgress(`${waiting} ${elapsed()}`, backgroundNote, elapsed());
      setAnnMeter("busy");
    }
  };
  const setCounter = (progress) => {
    if (progress?.total && progress.done) counter = { done: progress.done, total: progress.total };
    else {
      counter = null;
      waiting = progress?.total ? "模型处理中" : "后台标注中";
    }
    renderLive();
  };
  const setFinal = (text, toast = "") => {
    if (!isAnnotationRunCurrent(run)) return;
    counter = null;
    waiting = "";
    setAnnProgress(text);
    setAnnMeter(null);
    if (toast) showStatus(toast);
  };
  run.progressTimer = setInterval(renderLive, 1000);
  if (mode === "watch") setCounter(running?.progress);
  else {
    waiting = "排队中";
    renderLive();
  }
  if (mode === "start" && !readerState.backgroundHintShown) {
    readerState.backgroundHintShown = true;
    showStatus(backgroundNote);
  }

  const applyItems = (items) => {
    const applicable = Object.fromEntries(Object.entries(items ?? {}).filter(([id]) => run.lineEls.has(id)));
    if (!Object.keys(applicable).length) return;
    run.receivedItem = true;
    Object.assign(readerState.annotationItems, applicable);
    applyAnnotations(run.lineEls, applicable);
    syncAnnPresence();
    annotationsChanged();
  };

  const onEvent = async (event, data) => {
    if (!isAnnotationRunCurrent(run)) return;
    if (event === "snapshot") {
      // 接回进行中的任务:一次性补上已生成的条目,之后逐条上屏
      run.canCancel = data?.canCancel !== false;
      run.force = Boolean(data?.force);
      if (run.force && Object.keys(data?.items ?? {}).length) {
        clearAnnotations(run.lineEls);
        readerState.annotationItems = {};
      }
      applyItems(data?.items);
      setCounter(data?.progress);
      renderAnnButtons();
    } else if (event === "progress") {
      if (!counter) {
        waiting = data.chunk && data.chunks ? `模型处理中 ${data.chunk}/${data.chunks} 组` : "模型处理中";
        renderLive();
      }
    } else if (event === "item") {
      if (!data?.id || !data?.item || !run.lineEls.has(data.id)) return;
      if (!(await waitForAnnotationReveal(run))) return;
      if (run.force && !run.receivedItem) {
        clearAnnotations(run.lineEls);
        readerState.annotationItems = {};
      }
      applyItems({ [data.id]: data.item });
      setCounter({ done: data.done, total: data.total });
    } else if (event === "done") {
      const items = data?.doc?.items;
      if (!items || typeof items !== "object") throw new AnnotationServerError("标注结果格式无效");
      const hasApplicableItem = Object.keys(items).some((id) => run.lineEls.has(id));
      // A successful force result is authoritative, including an empty result.
      if (run.force && !run.receivedItem) clearAnnotations(run.lineEls);
      if (hasApplicableItem) run.receivedItem = true;
      readerState.annotationItems = { ...items };
      applyAnnotations(run.lineEls, items);
      refreshLinePlayer();
      readerState.annStatus = data.doc.complete === false ? "partial" : "complete";
      run.terminal = "done";
      const skipped = data.doc.skipped?.length ? `,${data.doc.skipped.length} 行未生成` : "";
      if (data.preserved) setFinal("已保留原标注", "重新标注没能全部完成,已保留原标注");
      else setFinal(data.fromCache ? "已加载 ✓" : `完成 ✓${skipped}`);
      void shelf.refreshList();
    } else if (event === "cancelled") {
      // 服务端已停下:有进度就可续标;force 或没保存下进度则恢复原样
      run.terminal = "cancelled";
      if (run.force || !data?.saved) restoreAnnotationSnapshot(run);
      if (data?.saved) readerState.annStatus = "partial";
      setFinal("已暂停", data?.message ?? "");
    } else if (event === "idle") {
      // 接回时任务已经结束:按缓存的最终状态收尾
      run.terminal = "done";
      const doc = data?.doc;
      if (doc?.items && Object.keys(doc.items).length) {
        if (run.force) clearAnnotations(run.lineEls);
        readerState.annotationItems = {};
        applyItems(doc.items);
        refreshLinePlayer();
        readerState.annStatus = doc.complete === false ? "partial" : "complete";
      } else {
        readerState.annStatus = Object.keys(readerState.annotationItems).length ? run.previousStatus : "none";
      }
      setFinal(readerState.annStatus === "complete" ? "已完成 ✓" : readerState.annStatus === "partial" ? "已暂停" : "");
      void shelf.refreshList();
    } else if (event === "error") {
      const error = new AnnotationServerError(data?.message ?? "标注失败");
      controller.abort();
      throw error;
    }
  };

  try {
    if (mode === "watch") {
      await watchAnnotationSSE(run.scriptId, { signal: controller.signal, onEvent });
    } else {
      await annotateSSE(run.scriptId, { force, hint, signal: controller.signal, onEvent });
    }
    if (isAnnotationRunCurrent(run) && run.terminal === "pending") run.terminal = "lost";
  } catch (err) {
    if (!isAnnotationRunCurrent(run)) return;
    if (err instanceof AnnotationServerError || err instanceof HttpError) {
      if (run.force) restoreAnnotationSnapshot(run);
      else readerState.annStatus = run.receivedItem ? "partial" : run.previousStatus;
      run.terminal = "failed";
      setFinal("");
      showStatus(`标注失败:${err.message}`, true);
    } else if (!isAbortError(err)) {
      // 网络抖动/休眠断线:服务端任务不受影响,稍后自动接回
      run.terminal = "lost";
    }
  } finally {
    clearInterval(run.progressTimer);
    cancelAnnotationReveal(run);
    run.unregister?.();
    if (isAnnotationRunCurrent(run)) {
      readerState.annotationRun = null;
      if (run.terminal === "lost") {
        scheduleAnnotationReattach(run);
      } else {
        renderAnnButtons();
        readerState.annotationProgressHideTimer = setTimeout(() => {
          if (
            readerScope.isCurrent(run.readerToken) &&
            readerState.current?.readerToken === run.readerToken &&
            readerState.annotationRunSeq === run.runId &&
            !readerState.annotationRun
          ) {
            setAnnProgress("");
          }
        }, 8000);
        void refreshMe();
      }
      // 标注停了(完成/暂停/失败):示范朗读不再等没标到的句子;断线等接回时仍等着
      annotationsChanged();
    }
  }
}

/** 连接断了但后台任务可能还在跑:按退避间隔重新接回,超过次数后提示手动刷新 */
function scheduleAnnotationReattach(run) {
  const delayMs = ANNOTATION_REATTACH_DELAYS_MS[run.attempt];
  setAnnMeter(null);
  if (readerState.annotationReattach?.timer) clearTimeout(readerState.annotationReattach.timer);
  const pending = delayMs === undefined ? null : { scriptId: run.scriptId, readerToken: run.readerToken, timer: 0 };
  readerState.annotationReattach = pending;
  const fallbackStatus = run.receivedItem ? "partial" : run.previousStatus;
  if (delayMs === undefined) {
    readerState.annStatus = fallbackStatus;
    renderAnnButtons();
    setAnnProgress("连接中断");
    showStatus("连接不上服务器,标注仍在后台进行,稍后刷新页面查看", true);
    return;
  }
  readerState.annStatus = fallbackStatus;
  renderAnnButtons();
  setAnnProgress("重新连接中…", "连接中断,正在重新接回后台标注");
  pending.timer = setTimeout(() => {
    if (readerState.annotationReattach !== pending) return;
    readerState.annotationReattach = null;
    if (!readerScope.isCurrent(run.readerToken)) return;
    if (readerState.current?.doc.id === run.scriptId && !readerState.annotationRun) {
      void annotate(false, undefined, {
        mode: "watch",
        running: {
          force: run.force,
          canCancel: run.canCancel,
          originalStatus: run.previousStatus,
          originalItems: run.previousItems,
        },
        attempt: run.attempt + 1,
      });
    }
    // 没接回(换了剧本,或没能发起)就别让示范朗读一直等;接回了这里仍是进行中,照旧等
    annotationsChanged();
  }, delayMs);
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
  setLinePlayer(me.tts ? playLine : null, { canPlay: (pid) => playableLines()?.some((line) => line.pid === pid) ?? false });
  $("btn-tts-here").hidden = !me.tts;
  $("btn-tts-voices").hidden = !me.tts;
  const rolePlay = $("btn-role-play");
  if (rolePlay) rolePlay.hidden = !me.tts;
  $("btn-role-voices").hidden = !me.tts;
}

/**
 * 当前剧本里能朗读的台词(按正文顺序);连读按它往下走。
 * beat:和上一句之间隔着旁白、音效、干音、换场或无字台词这类不朗读的段落,连读时多停一拍。
 */
function playableLines() {
  if (!readerState.current) return null;
  if (!readerState.current.ttsLines) {
    const lines = [];
    let between = false;
    for (const p of readerState.current.doc.paragraphs) {
      if (p.type === "dialogue" && !p.voiceEffect && p.role && isSpeakable(p.text)) {
        lines.push({ pid: p.id, role: p.role, text: p.text, beat: between && lines.length > 0 });
        between = false;
      } else if (p.type !== "cast") between = true;
    }
    readerState.current.ttsLines = lines;
  }
  return readerState.current.ttsLines;
}

function lineContext() {
  const { doc, lineEls } = readerState.current;
  return {
    scriptId: doc.id,
    title: doc.title,
    lines: playableLines(),
    lineEl: (id) => lineEls.get(id),
    myRoles: () => currentRoles(doc.id),
    entryOf: (pid) => readerState.annotationItems[pid]?.entry ?? null,
    annotationOf: (pid) => readerState.annotationItems[pid] ?? null,
    awaitsAnnotation: (pid) => annotationLive(doc.id) && !readerState.annotationItems[pid],
    voiceFor: (role) => getRoleVoices(doc.id)[role] ?? "",
    speedFor: (role) => getRoleSpeeds(doc.id)[role] ?? 1,
    openVoices: (role) => void openVoices(role),
    onInfo: (msg) => showStatus(msg),
    onError: (error) => showStatus(`示范朗读失败:${error.message}`, true),
  };
}

function syncBgmPills(clickable) {
  const reader = $("reader");
  if (!reader) return;
  for (const pill of reader.querySelectorAll(".pill.bgm[data-bgm-text]")) {
    pill.classList.toggle("is-clickable", clickable);
    if (clickable) {
      pill.setAttribute("role", "button");
      pill.tabIndex = 0;
      pill.title = "点击播放/暂停对应 BGM";
      pill.setAttribute("aria-label", `播放或暂停 BGM：${pill.dataset.bgmText}`);
    } else {
      pill.removeAttribute("role");
      pill.removeAttribute("tabindex");
      pill.removeAttribute("title");
      pill.removeAttribute("aria-label");
    }
  }
}

async function triggerBgmPill(pill) {
  if (!bgmPlayer.hasTracks()) return;
  const text = pill.dataset.bgmText || "";
  const result = await bgmPlayer.playByCue(text);
  if (!result) {
    analysis.openAnalysis();
    showStatus("未自动匹配到曲目,请在 BGM 列表中选择");
    return;
  }
  if (result.state === "playing") {
    showStatus(`BGM：${result.track.name}`);
    if (analysis.wideAndClosed) analysis.openAnalysis();
  } else if (result.state === "paused") {
    showStatus(`已暂停 BGM：${result.track.name}`);
  } else if (result.state === "blocked") {
    analysis.openAnalysis();
    showStatus("浏览器限制自动播放，请在 BGM 面板点击播放");
  } else if (result.state === "error") {
    analysis.openAnalysis();
    showStatus("BGM 播放失败，地址可能已过期", {
      sticky: true,
      action: { label: "刷新列表", run: () => bgmPlayer.refresh() },
    });
  }
}

/** 角色音色:给有台词可读的角色挑声音(播放条上点「音色」时先展开正在读的角色) */
async function openVoices(focusRole = null) {
  if (!readerState.current) return;
  const { doc, readerToken } = readerState.current;
  const counts = new Map();
  for (const line of playableLines()) counts.set(line.role, (counts.get(line.role) ?? 0) + 1);
  if (!counts.size) return showStatus("这本没有可以朗读的台词", true);
  const roles = doc.roles
    .filter((role) => counts.has(role.name))
    .map((role) => ({ name: role.name, color: roleColor(role.colorIndex), lines: counts.get(role.name) }));
  for (const [name, lines] of counts) {
    if (!roles.some((role) => role.name === name)) roles.push({ name, color: "var(--muted)", lines });
  }
  const { openVoiceDialog } = await loadVoices();
  if (isReaderCurrent(readerToken)) await openVoiceDialog({ scriptId: doc.id, roles, myRoles: currentRoles(doc.id), focusRole });
}

function playLine(pid) {
  if (readerState.current?.demo) return showStatus("示范本仅供操作引导，完成引导后可在剧本中使用朗读");
  if (readerState.current) toggleLine(lineContext(), pid);
}

/** 从读到的位置往下连读:我演的角色折起了标注、▶ 看不见,对戏就从这里开始 */
function playFromHere() {
  if (readerState.current?.demo) return showStatus("示范本仅供操作引导，完成引导后可在剧本中使用朗读");
  if (!readerState.current) return;
  const lines = playableLines();
  if (!lines.length) return showStatus("这本没有可以朗读的台词", true);
  const y = readingLineY();
  const start = lines.find((line) => (readerState.current.lineEls.get(line.pid)?.getBoundingClientRect().bottom ?? -Infinity) > y);
  if (!start) return showStatus("后面没有可以朗读的台词了");
  playFrom(lineContext(), start.pid);
}

/** 阅读器「更多」菜单:普通用户提交标签建议,管理员直接改标签 */
async function editCurrentTags() {
  if (!readerState.current) return;
  const { doc, readerToken } = readerState.current;
  const { id, title } = doc;
  const vocab = await shelf.loadTagVocabulary();
  if (!isReaderCurrent(readerToken)) return;
  if (!vocab) return showStatus("标签词表加载失败,请稍后再试", true);
  const item = shelf.findItem(id);
  const currentTags = doc.tags ?? item?.tags ?? null;
  const { openTagDialog } = await loadTagDialog();
  if (!isReaderCurrent(readerToken)) return;
  await openTagDialog({
    vocab,
    title,
    current: currentTags,
    mode: appState.isAdminUser ? "edit" : "suggest",
    async onSubmit(value) {
      if (appState.isAdminUser) {
        const { note: _note, ...tags } = value;
        const res = await api.setScriptTags(id, tags);
        doc.tags = res.tags;
        const shelfItem = shelf.findItem(id);
        if (shelfItem) shelfItem.tags = res.tags;
        showStatus("标签已保存");
        return res;
      }
      const res = await api.suggestTags(id, value);
      showStatus(res.replaced ? "已更新你的标签建议,等待管理员审核" : "标签建议已提交,等待管理员审核");
      return res;
    },
  });
}

async function refreshMe() {
  if (!appState.readerUnlocked) return;
  try {
    const me = await api.me();
    if (appState.readerUnlocked) renderMe(me);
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
  stopLineAudio();
  hideStatus();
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
  if (expired) url.searchParams.set("loginExpired", "1");
  location.replace(url);
}

function handleUnauthorized() {
  if (appState.handlingUnauthorized) return;
  appState.handlingUnauthorized = true;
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
  if (!appState.bmFresh) return;
  appState.bmFresh = null;
  renderBookmarklet();
}

async function generateBookmarklet() {
  const session = getToken();
  if (appState.bmBusy || !appState.readerUnlocked) return;
  if (appState.bmStatus?.status === "active") {
    if (!(await askConfirm({
      title: "重新生成书签?",
      body: "旧书签会立即失效，书签栏里的旧书签需要删除并换成新的。新书签只显示一次。",
      confirmText: "重新生成",
    }))) return;
  }
  appState.bmFresh = null;
  appState.bmBusy = true;
  renderBookmarklet();
  try {
    // 先加载书签模块再轮换凭据,避免弱网加载失败导致旧书签白白作废
    const { bookmarkletHref } = await loadBookmarklet();
    if (!appState.readerUnlocked || session !== getToken()) return;
    const r = await api.rotateBookmarkletToken();
    if (!appState.readerUnlocked || session !== getToken()) return;
    const href = bookmarkletHref(r.token);
    if (href === "#") throw new Error("书签凭据格式不正确");
    appState.bmFresh = { href, expiresAt: r.expiresAt };
    appState.bmStatus = { status: "active", expiresAt: r.expiresAt };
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


let activeTour = null;

function applyDemoAnnotations() {
  const cur = readerState.current;
  if (!cur?.demo || readerState.annStatus === "complete") return false;
  const items = cur.demoAnnotations ?? {};
  readerState.annotationItems = items;
  applyAnnotations(cur.lineEls, items);
  readerState.annStatus = "complete";
  renderAnnButtons();
  return true;
}

function clearDemoAnnotations() {
  const cur = readerState.current;
  if (!cur?.demo || readerState.annStatus === "none") return;
  for (const lineEl of cur.lineEls.values()) {
    lineEl.classList.remove("has-ann");
    clearLineToggle(lineEl);
    const bar = lineEl.nextElementSibling;
    if (bar?.classList.contains("ann-bar")) bar.remove();
  }
  readerState.annotationItems = {};
  readerState.annStatus = "none";
  renderAnnButtons();
}

async function enterDemoReader(bundle) {
  const readerToken = clearCurrent();
  document.body.classList.add("onboarding-demo");
  setView("reader");
  scrollTo(0, 0);
  applyAnnPrefsState({ performance: true, scene: true, subtext: true, collapsed: false });
  showDoc(bundle.script, readerToken, null, true);
  readerState.current.demoAnnotations = bundle.annotations.items;
  readerState.annotationItems = {};
  readerState.annStatus = "none";
  renderAnnButtons();
  analysis.applyLoadedReview(readerToken, bundle.review);
  await analysis.applyLoadedAnalysis(readerToken, { value: bundle.analysis });
}

function exitDemoReader(savedPrefs) {
  if (document.body.classList.contains("onboarding-demo")) {
    if (readerState.current?.demo) analysis.closeAnalysis({ restoreFocus: false });
    closePopover({ restoreFocus: false });
    clearCurrent();
    document.body.classList.remove("onboarding-demo");
    // 示范期间开关只改内存，退出时也保留原键（包括从未保存过的偏好）。
    applyAnnPrefsState(savedPrefs);
  }
  setView("library");
}

async function openOnboarding({ firstRun = false, restoreTo } = {}) {
  if (activeTour || !appState.readerUnlocked) return;
  if (firstRun && document.querySelector("dialog[open]")) return openFromHash();
  const session = getToken();
  const preload = new AbortController();
  const request = () => settle(api.getOnboardingDemo({ silentAuth: true, signal: preload.signal }));
  let demoP = request();
  activeTour = { close: () => { preload.abort(); activeTour = null; } };
  let startTour;
  try {
    ({ startTour } = await loadOnboarding());
  } catch {
    if (preload.signal.aborted) return;
    activeTour.close();
    if (firstRun) openFromHash();
    showStatus("新手引导暂时没能打开，可稍后从账号菜单重试。");
    return;
  }
  if (preload.signal.aborted) return;
  if (!appState.readerUnlocked || session !== getToken()) return activeTour.close();
  if (firstRun && document.querySelector("dialog[open]")) return openFromHash();
  const priorHash = location.hash;
  const priorScriptId = currentView() === "reader" ? readerState.current?.doc.id : null;
  const priorLibraryY = currentView() === "library" ? scrollY : appState.libraryScrollY;
  const savedPrefs = getAnnPrefs();
  const query = $("script-url").value;
  const cameFromEmpty = restoreTo?.matches(".empty-action");
  if (currentView() === "reader") clearCurrent();
  setView("library");
  activeTour = startTour({
    bookmarkletEnabled: appState.bmEnabled, ttsEnabled: appState.ttsEnabled,
    async loadDemo() {
      demoP ??= request();
      const result = await demoP;
      if (result.error) { demoP = null; throw result.error; }
      return result.value;
    },
    enterDemoReader, applyDemoAnnotations, clearDemoAnnotations, showLibrary: () => exitDemoReader(savedPrefs),
    closePanels() {
      closePopover({ restoreFocus: false });
      if (readerState.current?.demo) {
        if (analysis.isOpen) analysis.closeAnalysis({ restoreFocus: false });
        analysis.setAnalysisTab("analysis");
      }
    },
    onDone(action) {
      preload.abort();
      activeTour = null;
      if ($("script-url").value !== query) {
        $("script-url").value = query;
        shelf.renderLibrary();
      }
      exitDemoReader(savedPrefs);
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
}

function unlock(me, { listP = null, vocabP = null } = {}) {
  hideStatus();
  setReadingAccount(me.slug ?? me.name);
  appState.readerUnlocked = true;
  syncViewInert();
  syncBookmarkletImport(me);
  renderMe(me);
  shelf.readFilterFromUrl();
  shelf.renderLibrary();
  shelf.refreshList(listP);
  void shelf.loadTagVocabulary(vocabP);
  appState.onboardingNeeded = me?.onboarding?.needed === true;
  if (appState.onboardingNeeded) {
    void openOnboarding({ firstRun: true, restoreTo: currentView() === "library" ? $("script-url") : null });
  } else openFromHash();
}

/** 用已存会话令牌恢复登录;有令牌时并行预取书架/词表/直达剧本,省去一轮串行网络往返 */
async function tryRestore() {
  const token = getToken();
  if (!token) return goToLogin();
  const meP = api.me();
  const listP = api.listScripts({ silentAuth: true }).catch(() => null);
  const vocabP = api.tagVocabulary({ silentAuth: true }).catch(() => null);
  const rawHash = (location.hash || "").replace(/^#/, "");
  const bootId = rawHash && /^[\w-]+$/.test(rawHash) ? rawHash : "";
  if (bootId) {
    const scriptP = api.getScript(bootId, { silentAuth: true });
    const annP = settle(api.getAnnotations(bootId, { silentAuth: true }));
    const anaP = settle(api.getAnalysis(bootId, { silentAuth: true }));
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
    showStatus(message, { sticky: true, action: { label: "重试", run: tryRestore } });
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

/** 全局快捷键:Esc 收起弹层,/ 搜书架,N 下一句我的台词,Ctrl/Cmd+K 目录查找,朗读条 空格/←/→ */
function onGlobalKey(event) {
  if (activeTour) return;
  if (event.defaultPrevented || !appState.readerUnlocked || document.querySelector("dialog[open]")) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && currentView() === "reader" && readerState.current) {
    event.preventDefault();
    if (document.body.classList.contains("analysis-sheet")) analysis.closeAnalysis({ restoreFocus: false });
    openOutlineDialog(readerState.current?.doc);
    return;
  }
  if (event.key === "Escape") {
    if (appState.openPop) {
      event.preventDefault();
      closePopover();
    } else if (document.body.classList.contains("analysis-sheet")) {
      event.preventDefault();
      analysis.closeAnalysis();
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
  } else if ((event.key === "n" || event.key === "N") && currentView() === "reader" &&
    document.body.classList.contains("has-mine") && !document.body.classList.contains("analysis-sheet")) {
    event.preventDefault();
    jumpToMine(event.shiftKey ? -1 : 1);
  } else if (currentView() === "reader" && !document.body.classList.contains("analysis-sheet")) {
    handleTtsKey(event);
  }
}

/* ── 初始化 ── */
function init() {
  history.scrollRestoration = "manual";
  initAnnotationControls();
  initThemeSegments();
  initChipFade();
  const fsDec = $("font-dec"), fsInc = $("font-inc");
  if (fsDec && fsInc) initReaderFontSize(fsDec, fsInc, $("font-val"));
  const fsBold = $("font-bold");
  if (fsBold) initReaderBold(fsBold);

  // 书架
  bindPopover("account-btn", "account-menu");
  menuAction("btn-onboarding", () => void openOnboarding({ restoreTo: $("account-btn") }));
  menuAction("btn-logout", async () => {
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
  on("bm-generate", "onclick", () => void generateBookmarklet());
  on("bm-revoke", "onclick", () => void revokeBookmarklet());
  on("bm-copy", "onclick", () => void copyBookmarklet());
  on("btn-fetch", "onclick", fetchScript);
  on("btn-upload", "onclick", () => $("file-input").click());
  on("file-input", "onchange", uploadFile);
  shelf.bindControls();

  // 阅读顶栏
  on("btn-back", "onclick", goLibrary);
  on("btn-annotate", "onclick", () => {
    if (readerState.current?.demo) { applyDemoAnnotations(); return; }
    if (readerState.annotationRun && isAnnotationRunCurrent(readerState.annotationRun)) void pauseAnnotate();
    else if (readerState.annStatus === "error" && readerState.current) void retryLoadAnnotations();
    else annotate(false); // 未标→生成;部分→继续(续标)
  });
  analysis.bindControls();
  bindPopover("btn-display", "display-panel");
  bindPopover("btn-more", "more-menu");
  // 打开「更多」菜单时悄悄预热导出模块,点「导出 / 打印」即刻弹出不等待
  $("btn-more")?.addEventListener("pointerdown", () => { void loadPrintExport(); }, { once: true });
  menuAction("btn-outline", () => openOutlineDialog(readerState.current?.doc));
  menuAction("btn-review-menu", () => {
    analysis.openAnalysis();
    analysis.setAnalysisTab("review");
  });
  menuAction("btn-tts-here", playFromHere);
  menuAction("btn-tts-voices", () => void openVoices());
  on("btn-role-play", "onclick", playFromHere);
  on("btn-role-voices", "onclick", () => void openVoices());
  menuAction("btn-reannotate", async () => {
    const readerToken = readerState.current?.readerToken;
    if (!readerToken) return;
    const { askHint } = await loadPromptDialog();
    if (!isReaderCurrent(readerToken)) return;
    const hint = await askHint({
      title: "重新生成标注",
      desc: "不满意?补充改进建议,AI 会参考(可留空直接重生成)",
      placeholder: "例如:语气更口语 / 潜台词挖深一点 / 少些套话",
    });
    if (hint !== null && isReaderCurrent(readerToken)) annotate(true, hint);
  });
  menuAction("btn-print", async () => {
    // 点击瞬间同步拍下数据与 DOM 快照,避免懒加载 print-export.js 期间切本导致目标漂移
    const session = getToken();
    const snap = {
      doc: readerState.current?.doc,
      analysis: analysis.result,
      annotations: { ...readerState.annotationItems },
      myRoles: readerState.current ? currentRoles(readerState.current.doc.id) : [],
      main: $("main")?.cloneNode(true) ?? null,
    };
    const { openPrintExport } = await loadPrintExport();
    if (session === getToken()) {
      openPrintExport(() => snap, {
        onBusy: () => showStatus("正在导出 PDF，请等待完成或先取消当前导出"),
      });
    }
  });
  menuAction("btn-copy-link", async () => {
    if (!readerState.current) return;
    const url = `${location.origin}/#${encodeURIComponent(readerState.current.doc.id)}`;
    let ok = false;
    try {
      await navigator.clipboard.writeText(url);
      ok = true;
    } catch {
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.readOnly = true;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.append(ta);
      ta.select();
      try { ok = document.execCommand("copy"); } catch { ok = false; }
      ta.remove();
    }
    if (ok) showStatus("链接已复制,对方登录后即可打开");
    else showStatus(`复制失败,请手动复制:${url}`, true);
  });
  menuAction("btn-tags", () => void editCurrentTags());
  menuAction("btn-studio", () => {
    if (readerState.current) window.open(`/studio.html?script=${encodeURIComponent(readerState.current.doc.id)}`, "_blank", "noopener");
  });
  menuAction("btn-remove", () => {
    if (!readerState.current) return;
    const { id, title } = readerState.current.doc;
    void shelf.removeFromShelf({ id, title });
  });
  on("prev-mine", "onclick", () => jumpToMine(-1));
  on("next-mine", "onclick", () => jumpToMine(1));
  on("desc-toggle", "onclick", () => {
    const expanded = $("reader-desc").classList.toggle("expanded");
    $("desc-toggle").textContent = expanded ? "收起" : "展开";
    $("desc-toggle").setAttribute("aria-expanded", String(expanded));
  });
  on("status-action", "onclick", () => {
    const action = appState.statusAction;
    hideStatus();
    action?.run();
  });
  on("status-close", "onclick", hideStatus);
  const statusEl = $("status");
  if (statusEl) {
    statusEl.addEventListener("mouseenter", () => clearTimeout(appState.statusTimer));
    statusEl.addEventListener("mouseleave", () => scheduleStatusHide(2500));
    statusEl.addEventListener("focusin", () => clearTimeout(appState.statusTimer));
    statusEl.addEventListener("focusout", (e) => {
      if (!statusEl.contains(e.relatedTarget)) scheduleStatusHide(2500);
    });
  }
  const readerEl = $("reader");
  if (readerEl) {
    readerEl.addEventListener("click", (e) => {
      const pill = e.target.closest?.(".pill.bgm.is-clickable");
      if (pill) void triggerBgmPill(pill);
    });
    readerEl.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const pill = e.target.closest?.(".pill.bgm.is-clickable");
      if (!pill) return;
      e.preventDefault();
      void triggerBgmPill(pill);
    });
  }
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
  new ResizeObserver(scheduleReadMeter).observe($("main"));
  window.addEventListener("resize", scheduleReadMeter);
  window.addEventListener("scroll", () => {
    if (currentView() !== "reader") return;
    scheduleReadMeter();
    scheduleSavePos();
    if (document.body.classList.contains("has-mine")) {
      updateNextMine();
      if (readerState.current?.mineCursor) {
        clearTimeout(readerState.mineScrollTimer);
        readerState.mineScrollTimer = setTimeout(syncMineAfterScroll, 120);
      }
    }
  }, { passive: true });
  window.addEventListener("pagehide", () => flushReadingPos({ keepalive: true }));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      flushReadingPos({ keepalive: true });
    } else if (appState.readerUnlocked && currentView() === "library" && Date.now() - shelf.lastSyncAt >= 5000) {
      void shelf.refreshList(null, { quiet: true });
    }
  });
  const initialToken = getToken();
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && getToken() !== initialToken) {
      clearSessionView();
      if (location.hash) history.replaceState(null, "", `${location.pathname}${location.search}`);
      location.reload();
    }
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

  // 校验会话，同时预取书架或分享链接指向的剧本。
  tryRestore();
}

const analysis = createAnalysisPanel({
  $, on, readerState, readerScope, readerRequest, isReaderCurrent, isAbortError, isMissingError,
  settle, currentView, showStatus, refreshMe,
});
const shelf = createShelf({
  $, on, appState, readerState, clearCurrent, setView, showStatus, isAbortError, fetchScript, openOnboarding, syncChipFade,
});

init();
