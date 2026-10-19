import { HttpError, annotateSSE, api, setUnauthorizedHandler, uploadFileSSE, watchAnnotationSSE } from "./api.js?v=13";
import { applyAnnotations, clearLineToggle, initAnnotationControls, syncAnnotationToggles } from "./annotations.js?v=10";
import { bookmarkletHref } from "./bookmarklet.js?v=3";
import { applyMyRoles, renderScript } from "./reader.js?v=13";
import { createRequestScope } from "./request-scope.js?v=1";
import { renderRoleChips, roleColor } from "./roles.js?v=4";
import {
  forgetRecent, getAnalysisOpen, getMyRoles, getReadPos, getRecent, getToken,
  setAnalysisOpen, setMyRoles, setReadPos, setToken, touchRecent,
} from "./settings.js?v=2";
import { initThemeSegments } from "./theme.js?v=3";
import { initReaderFontSize, initReaderBold } from "./reader-font.js?v=5";
import { openPrintExport } from "./print-export.js?v=23";
import { askConfirm, askHint } from "./prompt-dialog.js?v=3";
import { aiStyleColor, aiStyleScore, aiTraceColor, aiTraceIndex, appendAiAssessment, appendAiStyle } from "./ai-assessment.js?v=6";
import { focusEvidenceTarget } from "./evidence-focus.js?v=1";
import * as shelfFilter from "./library-filter.js?v=1";
import { openTagDialog } from "./tag-dialog.js?v=1";

const $ = (id) => document.getElementById(id);

/** 容错绑定:元素缺失(如浏览器缓存了旧版页面)时跳过而不是让整个初始化崩掉 */
const on = (id, event, handler) => {
  const el = $(id);
  if (el) el[event] = handler;
  else console.warn(`元素缺失,跳过绑定: #${id}(页面可能是旧缓存,请强制刷新)`);
};

const readerScope = createRequestScope();
let current = null; // { doc, lineEls, readerToken }
let annotationRun = null;
let annotationRunSeq = 0;
let annotationProgressHideTimer = null;
let annStatus = "none"; // none(未标) | partial(部分,可续标) | complete(已完成) | loading | error
let annotationItems = {};
let analysisState = null;
let analysisLoading = false;
let analysisLoadError = "";
let analysisError = "";
let analysisRun = null;
let analysisRunSeq = 0;
let analysisSheetOpen = false;
let aiStyleRun = null;
let aiStyleError = "";
const wideAnalysisQuery = matchMedia("(min-width: 1180px)");
let listRequestSeq = 0;
let libraryItems = null; // 最近一次拉到的书架;null = 还没加载
let isAdminUser = false;
let libraryScrollY = 0;
let enteredFromLibrary = false; // 从书架点进来的:返回键直接退回历史,地址栏不留痕
const ANNOTATION_REVEAL_INTERVAL_MS = 40;

/* ── 状态提示(可带一个操作按钮,如「撤销」) ── */
let statusTimer;
let statusAction = null;
function showStatus(message, options = false) {
  const { sticky = false, action = null } = typeof options === "object" ? options : { sticky: options };
  const el = $("status");
  $("status-text").textContent = message;
  const actionBtn = $("status-action");
  statusAction = action;
  actionBtn.hidden = !action;
  actionBtn.textContent = action?.label ?? "";
  el.classList.toggle("has-action", Boolean(action));
  el.hidden = false;
  clearTimeout(statusTimer);
  if (!sticky) statusTimer = setTimeout(hideStatus, action ? 7000 : 5000);
}
function hideStatus() {
  clearTimeout(statusTimer);
  statusAction = null;
  $("status").hidden = true;
}

const isAbortError = (err) => err?.name === "AbortError";
const isMissingError = (err) => err instanceof HttpError && err.status === 404;
const isReaderCurrent = (readerToken) =>
  readerScope.isCurrent(readerToken) && current?.readerToken === readerToken;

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
  if (prev === "library" && view === "reader") libraryScrollY = scrollY;
  document.documentElement.dataset.view = view;
  closePopover({ restoreFocus: false });
  syncViewInert();
  if (prev !== view && view === "library") {
    // 阅读进度和「最近读过」排序都在本地,回到书架就地重画,不必等网络
    renderLibrary();
    requestAnimationFrame(() => scrollTo(0, libraryScrollY));
  }
}

function syncViewInert() {
  const view = currentView();
  $("library").inert = !readerUnlocked || view !== "library";
  $("main").inert = !readerUnlocked || view !== "reader";
  syncAnalysisPanel();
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

function clearCurrent({ clearHash = false } = {}) {
  const readerToken = readerScope.advance();

  if (annotationRun?.progressTimer) clearInterval(annotationRun.progressTimer);
  cancelAnnotationReveal(annotationRun);
  annotationRun = null;
  if (annotationProgressHideTimer) clearTimeout(annotationProgressHideTimer);
  annotationProgressHideTimer = null;

  if (analysisRun?.timer) clearInterval(analysisRun.timer);
  analysisRun = null;
  analysisState = null;
  analysisLoading = false;
  analysisLoadError = "";
  analysisError = "";
  analysisSheetOpen = false;
  aiStyleRun?.controller.abort();
  aiStyleRun = null;
  aiStyleError = "";
  annStatus = "none";
  annotationItems = {};
  current = null;
  closePopover({ restoreFocus: false });
  titleObserver?.disconnect();

  $("reader-header").hidden = true;
  $("analysis-panel").hidden = true;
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
  document.title = "爱Pia戏剧本辅助";
  setReaderEmpty("");
  renderAnnButtons();
  syncAnalysisPanel();
  updateNextMine();

  if (clearHash && location.hash) {
    history.replaceState(null, "", `${location.pathname}${location.search}`);
  }
  return readerToken;
}

/* ── 书架 ── */

/** 和服务端 extractArticleId 同规则:纯数字本号,或 aipiaxi 详情页链接 */
function scriptRef(input) {
  const s = input.trim();
  if (/^\d+$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (!/(^|\.)aipiaxi\.com$/.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/article-detail\/(\d+)/) ??
      u.pathname.match(/^\/article\/(\d+)\/detail/) ??
      u.pathname.match(/^\/Index\/post\/id\/(\d+)/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** 最近打开的排最前,其余保持服务端(加入书架时间)的顺序 */
function sortedLibrary() {
  if (!libraryItems) return [];
  const recent = getRecent();
  return libraryItems
    .map((item, index) => ({ item, index, at: recent[item.id] ?? 0 }))
    .sort((a, b) => b.at - a.at || a.index - b.index)
    .map(({ item }) => item);
}

/** 只按搜索框过滤(不含分类筛选) */
function librarySearchMatches() {
  const query = $("script-url").value.trim();
  const items = sortedLibrary();
  if (!query) return items;
  const ref = scriptRef(query);
  if (ref) return items.filter((item) => String(item.id) === ref);
  const q = query.toLowerCase();
  return items.filter((item) => item.title.toLowerCase().includes(q) || String(item.id).includes(q));
}

/** 搜索 + 分类筛选;本号/链接精确查找不受筛选影响 */
function libraryMatches() {
  const query = $("script-url").value.trim();
  if (query && scriptRef(query)) return librarySearchMatches();
  return librarySearchMatches().filter(shelfFilter.itemPasses);
}

function syncOmni() {
  const query = $("script-url").value.trim();
  const ref = query ? scriptRef(query) : null;
  const btn = $("btn-fetch");
  const hint = $("omni-hint");
  $("omni-clear").hidden = !$("script-url").value;
  if (btn.dataset.busy) return;
  const filtering = shelfFilter.filterActive() && Boolean(libraryItems);
  const label = filtering ? shelfFilter.filterLabel() : "";
  if (!query) {
    btn.textContent = "添加";
    btn.disabled = false;
    hint.textContent = filtering ? `筛选「${label}」:${libraryMatches().length} 个` : "";
  } else if (ref) {
    const owned = libraryItems?.find((item) => String(item.id) === ref);
    btn.textContent = owned ? "打开" : "添加";
    btn.disabled = false;
    const outside = owned && filtering && !shelfFilter.itemPasses(owned) ? "(不在当前筛选内)" : "";
    hint.textContent = owned ? `本号 ${ref} 已在书架${outside},回车直接打开` : `回车添加本号 ${ref}`;
  } else {
    const count = libraryMatches().length;
    btn.textContent = "打开";
    btn.disabled = count === 0;
    if (filtering) {
      const all = librarySearchMatches().length;
      hint.textContent = count
        ? `在「${label}」中找到 ${count} 个,回车打开第一个`
        : all
          ? `当前筛选下没有匹配,全部书架里有 ${all} 个`
          : "书架里没有匹配的剧本。添加新剧本请粘贴本号或爱Pia戏链接";
    } else {
      hint.textContent = count
        ? `书架里找到 ${count} 个,回车打开第一个`
        : "书架里没有匹配的剧本。添加新剧本请粘贴本号或爱Pia戏链接";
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

/** 书架顶部的「继续阅读」:上次读到一半的那本,一键接着读 */
function renderContinueCard() {
  const card = $("continue-card");
  const recent = getRecent();
  const query = $("script-url").value.trim();
  const last = query || shelfFilter.filterActive() ? null : sortedLibrary().find((item) => recent[item.id]);
  const pos = last ? getReadPos(last.id) : null;
  card.hidden = !last || !pos || pos.p < 3 || pos.p >= 97;
  if (card.hidden) return;
  card.href = `#${encodeURIComponent(last.id)}`;
  card.onclick = (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    enteredFromLibrary = true;
  };
  $("continue-title").textContent = last.title;
  $("continue-meta").textContent = `读到 ${pos.p}% · ${timeAgo(recent[last.id])}`;
  $("continue-progress").style.width = `${pos.p}%`;
}

function renderLibrary() {
  renderContinueCard();
  const ul = $("script-list");
  // 重绘会换掉节点:记住键盘焦点停在哪一本的哪个按钮上,画完放回去
  const active = document.activeElement;
  const focusedRow = active instanceof Element ? active.closest("#script-list li[data-id]") : null;
  const focusPart = active?.classList?.contains("del") ? ".del" : ".grow";
  ul.textContent = "";
  renderShelfFilter();
  const filtering = shelfFilter.filterActive();
  const items = libraryItems ? libraryMatches() : [];
  $("shelf-count").textContent = !libraryItems?.length
    ? ""
    : filtering ? `${items.length} / ${libraryItems.length}` : String(libraryItems.length);
  const empty = (text, actions = []) => {
    const li = document.createElement("li");
    li.className = "empty";
    li.append(document.createTextNode(text));
    for (const [label, action] of actions) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip-btn empty-action";
      b.textContent = label;
      b.onclick = action;
      li.append(b);
    }
    ul.append(li);
    syncOmni();
  };
  if (!libraryItems) return empty("正在加载书架…");
  if (!libraryItems.length) return empty("书架还是空的。在上面粘贴爱Pia戏剧本链接或本号,剧本就会出现在这里");

  if (!items.length) {
    if (!filtering) return empty("没有匹配的剧本");
    const clear = ["清除筛选", () => { shelfFilter.clearFilter(); renderLibrary(); $("script-list").querySelector("a.grow")?.focus(); }];
    const query = $("script-url").value.trim();
    if (!query) return empty(`没有「${shelfFilter.filterLabel()}」的剧本`, [clear]);
    return empty("没有匹配的剧本", [clear, ["清空搜索", () => { $("script-url").value = ""; renderLibrary(); $("script-url").focus(); }]]);
  }
  for (const item of items) ul.append(libraryRow(item));
  if (focusedRow) {
    const row = [...ul.children].find((li) => li.dataset.id === focusedRow.dataset.id);
    row?.querySelector(focusPart)?.focus({ preventScroll: true });
  }
  syncOmni();
}

/** 书架分类筛选面板 + 移动端「筛选」折叠按钮 */
function renderShelfFilter() {
  const panel = $("shelf-filter");
  const toggle = $("btn-filter");
  const hasItems = Boolean(libraryItems?.length) && Boolean(shelfFilter.vocabulary());
  toggle.hidden = !hasItems;
  if (!hasItems) {
    shelfFilter.renderFilter(panel, null, renderLibrary);
    return;
  }
  const query = $("script-url").value.trim();
  const pool = query && !scriptRef(query) ? librarySearchMatches() : sortedLibrary();
  shelfFilter.renderFilter(panel, pool, renderLibrary);
  const n = shelfFilter.selectedCount();
  toggle.textContent = n ? `筛选 · ${n}` : "筛选";
  toggle.setAttribute("aria-label", n ? `筛选,已选 ${n} 项` : "筛选");
  const open = toggle.getAttribute("aria-expanded") === "true";
  panel.dataset.open = String(open);
}

function libraryRow(item) {
  const li = document.createElement("li");
  li.dataset.id = item.id;

  const grow = document.createElement("a");
  grow.className = "grow";
  grow.href = `#${encodeURIComponent(item.id)}`;
  // 用浏览器原生的 hash 跳转(可新标签打开、可后退);hashchange 负责打开
  grow.onclick = (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    enteredFromLibrary = true;
  };
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = item.title;
  name.title = item.title;
  const meta = document.createElement("span");
  meta.className = "meta";
  const bits = [item.source === "upload" ? "文件导入" : `本号 ${item.id}`, `${item.dialogueCount} 句`];
  meta.append(document.createTextNode(bits.join(" · ")));
  if (item.hasAnnotations) {
    const mark = document.createElement("span");
    mark.className = "ann-mark";
    mark.textContent = "已标注";
    meta.append(mark);
  }
  if (item.maybeTruncated) {
    const warn = document.createElement("span");
    warn.className = "meta-warn";
    warn.textContent = "可能不完整";
    meta.append(warn);
  }
  const pos = getReadPos(item.id);
  if (pos?.p >= 3) {
    const read = document.createElement("span");
    read.className = "meta-read";
    read.textContent = pos.p >= 97 ? "已读完" : `读到 ${pos.p}%`;
    meta.append(read);
  }
  const tagLine = shelfFilter.tagText(item.tags);
  if (tagLine) {
    const tags = document.createElement("span");
    tags.className = "meta-tags";
    tags.textContent = tagLine;
    meta.append(tags);
  }
  grow.append(name, meta);

  const del = document.createElement("button");
  del.type = "button";
  del.className = "del";
  del.innerHTML = '<svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M7 7l10 10M17 7 7 17"/></svg>';
  del.title = "移出书架";
  del.setAttribute("aria-label", `移出《${item.title}》`);
  del.onclick = (event) => {
    event.stopPropagation();
    void removeFromShelf(item);
  };
  li.append(grow, del);
  return li;
}

async function refreshList() {
  if (!readerUnlocked) return;
  const requestSeq = ++listRequestSeq;
  const isCurrentRequest = () => readerUnlocked && requestSeq === listRequestSeq;
  try {
    const list = await api.listScripts();
    if (!isCurrentRequest()) return;
    const next = Array.isArray(list) ? list : [];
    // 内容没变就不重画,滚动和焦点都不动
    if (libraryItems && JSON.stringify(next) === JSON.stringify(libraryItems)) return;
    libraryItems = next;
    renderLibrary();
  } catch (err) {
    if (!isCurrentRequest()) return;
    if (!libraryItems) {
      libraryItems = null;
      $("script-list").textContent = "";
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = `书架加载失败:${err.message}`;
      $("script-list").append(li);
    }
    showStatus(`加载书架失败:${err.message}`);
  }
}

/** 移出书架不再弹确认框:立刻生效,提示里给「撤销」(重新打开即放回书架) */
async function removeFromShelf(item) {
  try {
    await api.deleteScript(item.id);
  } catch (err) {
    if (!isAbortError(err)) showStatus(`移出书架失败:${err.message}`, true);
    return;
  }
  if (current?.doc.id === item.id) {
    clearCurrent({ clearHash: true });
    enteredFromLibrary = false;
    setView("library");
  }
  forgetRecent(item.id);
  if (libraryItems) libraryItems = libraryItems.filter((entry) => entry.id !== item.id);
  renderLibrary();
  showStatus(`已移出《${item.title}》`, {
    action: {
      label: "撤销",
      run: async () => {
        try {
          await api.getScript(item.id); // 打开即收回书架
          showStatus(`《${item.title}》已放回书架`);
        } catch (err) {
          showStatus(`撤销失败:${err.message}`, true);
        }
        await refreshList();
      },
    },
  });
  void refreshList();
}

/** 从书架打开:走 hash,浏览器后退键自然回到书架 */
function openFromLibrary(id) {
  enteredFromLibrary = true;
  const hash = `#${encodeURIComponent(id)}`;
  if (location.hash === hash) openFromHash();
  else location.hash = hash;
}

function goLibrary() {
  if (enteredFromLibrary && location.hash) {
    history.back();
    return;
  }
  clearCurrent({ clearHash: true });
  setView("library");
  void refreshList();
}

/** 输入框:粘贴本号/链接即可添加;输入文字则在书架里搜索 */
async function fetchScript() {
  const input = $("script-url");
  const query = input.value.trim();
  if (!query) {
    input.focus();
    showStatus("粘贴爱Pia戏剧本链接或本号即可添加");
    return;
  }
  const ref = scriptRef(query);
  if (!ref) {
    const first = libraryMatches()[0];
    if (first) openFromLibrary(first.id);
    else showStatus("书架里没有匹配的剧本;添加新剧本请粘贴本号或链接");
    return;
  }
  const btn = $("btn-fetch");
  btn.disabled = true;
  btn.dataset.busy = "1";
  btn.textContent = "添加中…";
  const startToken = readerScope.current();
  try {
    const doc = await api.addScript(query);
    input.value = "";
    void refreshList();
    // 期间用户已经打开了别的剧本:不抢走,给个入口
    if (!readerScope.isCurrent(startToken) || currentView() !== "library") {
      showStatus(`已加入书架:《${doc.title || doc.id}》`, {
        action: { label: "打开", run: () => openFromLibrary(doc.id) },
      });
      return;
    }
    if (!doc.fromCache) showStatus("已添加到书架");
    openFromLibrary(doc.id);
  } catch (err) {
    showStatus(err.message, true);
  } finally {
    delete btn.dataset.busy;
    btn.disabled = false;
    syncOmni();
  }
}

/* ── 上传文件 AI 导入(流式进度) ── */
async function uploadFile() {
  const input = $("file-input");
  const file = input.files && input.files[0];
  if (!file) return;
  const btn = $("btn-upload");
  btn.disabled = true;
  showStatus(`正在处理《${file.name}》…`, true);
  let result = null;
  let errMsg = null;
  const startToken = readerScope.current();
  try {
    await uploadFileSSE(file, (event, data) => {
      if (event === "stage") showStatus(data.message, true);
      else if (event === "progress") showStatus(`AI 整理中 ${data.done}/${data.total} 段…`, true);
      else if (event === "done") result = data;
      else if (event === "error") errMsg = data?.message ?? "导入失败";
    });
    if (errMsg) {
      showStatus(`导入失败:${errMsg}`, true);
    } else if (result) {
      void refreshList();
      const done = `已导入《${result.title}》(${result.dialogueCount} 句台词)`;
      if (!readerScope.isCurrent(startToken) || currentView() !== "library") {
        showStatus(done, { action: { label: "打开", run: () => openFromLibrary(result.id) } });
        return;
      }
      showStatus(done);
      openFromLibrary(result.id);
    } else {
      showStatus("导入未完成,请重试", true);
    }
  } catch (err) {
    showStatus(`导入失败:${err.message}`, true);
  } finally {
    input.value = "";
    btn.disabled = false;
  }
}

/** 爱Pia戏的 meta 简介以「标题,X发布的一个pia戏剧本,在爱pia戏网。剧情:」开头,只留剧情部分 */
function cleanDescription(description, title) {
  const text = (description || "").trim();
  const plot = text.match(/发布的一个pia戏剧本[，,]\s*在爱pia戏网[。.]\s*(?:剧情[:：])?\s*([\s\S]*)$/i);
  const cleaned = (plot ? plot[1] : text).trim();
  return cleaned === (title || "").trim() ? "" : cleaned;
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

/* ── 打开剧本 ── */
async function openScript(id) {
  const readerToken = clearCurrent();
  setView("reader");
  scrollTo(0, 0);
  // 书架里已有的信息先上屏,正文到了再补全,点进来不会对着空白等
  const known = libraryItems?.find((item) => String(item.id) === String(id));
  if (known) {
    $("bar-title").textContent = known.title;
    document.title = `${known.title} - 爱Pia戏剧本辅助`;
  }
  setReaderEmpty("正在加载剧本…");
  // 三个请求并行发起:标注/分析只依赖 id,不必等正文返回再串行请求
  const scriptP = readerRequest(readerToken, (signal) => api.getScript(id, { signal }));
  const annP = settle(readerRequest(readerToken, (signal) => api.getAnnotations(id, { signal })));
  const anaP = settle(readerRequest(readerToken, (signal) => api.getAnalysis(id, { signal })));
  try {
    const doc = await scriptP;
    if (!readerScope.isCurrent(readerToken)) return;
    showDoc(doc, readerToken);
    // 打开成功后把地址栏同步到 #本号(便于复制分享、刷新保持、浏览器后退);
    // 后退/前进触发的打开(此时 location.hash 已等于目标)不再入栈,天然防循环。
    const hash = "#" + encodeURIComponent(id);
    if (location.hash !== hash) history.pushState(null, "", hash);
    touchRecent(doc.id);
    void refreshList();

    await Promise.all([
      (async () => {
        const { value: ann, error } = await annP;
        if (!isReaderCurrent(readerToken)) return;
        if (error) {
          if (isAbortError(error)) return;
          if (isMissingError(error)) annStatus = "none";
          else {
            annStatus = "error";
            showStatus(`加载标注失败:${error.message}`, true);
          }
        } else if (ann?.items && Object.keys(ann.items).length) {
          annotationItems = { ...ann.items };
          applyAnnotations(current.lineEls, ann.items);
          annStatus = ann.complete === false ? "partial" : "complete";
        } else {
          // An empty partial has nothing the user can resume from.
          annotationItems = {};
          annStatus = "none";
        }
        renderAnnButtons();
        // 标注插进正文会撑高版面,等它们上屏后再回到上次读到的位置
        restoreReadingPos(doc.id, readerToken);
        updateNextMine();
        // 后台还在标(刷新前发起的,或别人正在标同一本):自动接回进度
        if (!error && ann?.running) void annotate(false, undefined, { mode: "watch", running: ann.running });
      })(),
      (async () => {
        const { value: analysis, error } = await anaP;
        if (!isReaderCurrent(readerToken)) return;
        analysisLoading = false;
        if (error) {
          if (isAbortError(error)) return;
          if (isMissingError(error)) analysisLoadError = "";
          else {
            analysisLoadError = error.message || "加载失败";
            showStatus(`加载分析失败:${analysisLoadError}`, true);
          }
        } else analysisState = analysis ?? null;
        renderAnalysisPanel();
      })(),
    ]);
  } catch (err) {
    if (!readerScope.isCurrent(readerToken) || isAbortError(err)) return;
    readerScope.cancel(readerToken);
    setReaderEmpty("打开失败,请返回书架重试");
    showStatus(`打开失败:${err.message}`, true);
  }
}

function showDoc(doc, readerToken) {
  if (!readerScope.isCurrent(readerToken)) return;
  const { lineEls } = renderScript($("reader"), doc);
  if (!readerScope.isCurrent(readerToken)) return;
  current = { doc, lineEls, readerToken };

  $("reader-header").hidden = false;
  annStatus = "loading";
  analysisState = null;
  analysisLoading = true;
  analysisLoadError = "";
  analysisError = "";
  analysisRun = null;
  $("analysis-panel").hidden = false;
  renderAnalysisPanel();
  $("reader-title").textContent = doc.title;
  $("bar-title").textContent = doc.title;
  setDescription(cleanDescription(doc.description, doc.title));
  const badge = $("source-badge");
  badge.hidden = !doc.maybeTruncated;
  badge.textContent = doc.maybeTruncated ? "可能不完整 · 建议用书签导入全文" : "";

  showDocChips(doc);
  applyMyRoles($("reader"), getMyRoles(doc.id));
  syncAnnotationToggles($("reader"));
  document.title = `${doc.title} - 爱Pia戏剧本辅助`;
  renderAnnButtons();
  observeTitle();
  updateNextMine();
}

function showDocChips(doc) {
  const realRoles = doc.roles.filter((r) => !r.voiceEffect); // 干音角色是音效,不上"我的角色"
  const container = $("role-chips");
  renderRoleChips(container, realRoles, getMyRoles(doc.id), (roleName) => {
    const cur = getMyRoles(doc.id);
    const next = cur.includes(roleName) ? cur.filter((r) => r !== roleName) : [...cur, roleName];
    setMyRoles(doc.id, next);
    applyMyRoles($("reader"), next);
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

/* ── 顶栏标题:页头大标题滚出视野后,顶栏才显示小标题 ── */
let titleObserver = null;
function observeTitle() {
  titleObserver?.disconnect();
  if (!("IntersectionObserver" in window)) {
    $("reader-bar").classList.add("show-title");
    return;
  }
  const barHeight = $("reader-bar").offsetHeight || 52;
  titleObserver = new IntersectionObserver(([entry]) => {
    $("reader-bar").classList.toggle("show-title", !entry.isIntersecting);
  }, { rootMargin: `-${barHeight}px 0px 0px 0px` });
  titleObserver.observe($("reader-title"));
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

let posSaveTimer = null;
function scheduleSavePos() {
  if (posSaveTimer || !current) return;
  posSaveTimer = setTimeout(() => {
    posSaveTimer = null;
    if (!current || currentView() !== "reader") return;
    const block = topBlock();
    const index = Number(block?.dataset.paragraphIndex);
    const max = document.documentElement.scrollHeight - innerHeight;
    const percent = max > 0 ? Math.round(Math.min(1, Math.max(0, scrollY / max)) * 100) : 0;
    setReadPos(current.doc.id, { i: Number.isFinite(index) ? index : 0, p: percent });
  }, 500);
}

function restoreReadingPos(id, readerToken) {
  const pos = getReadPos(id);
  // 用户已经自己往下翻了就不打扰
  if (!pos || pos.p < 3 || pos.p >= 97 || scrollY > 40) return;
  const target = $("reader").querySelector(`[data-paragraph-index="${pos.i}"]`);
  if (!target) return;
  // 长正文有 content-visibility,先跳一次让浏览器落实布局,下一帧再校正
  target.scrollIntoView({ block: "start" });
  requestAnimationFrame(() => {
    if (!isReaderCurrent(readerToken)) return;
    target.scrollIntoView({ block: "start" });
    showStatus(`接着上次读到的位置(${pos.p}%)`, {
      action: { label: "从头读", run: () => scrollTo({ top: 0, behavior: "smooth" }) },
    });
  });
}

/* ── 我的下一句:选了角色后,一键跳到自己下一句台词(快捷键 N / Shift+N 上一句) ── */
function findMine(direction) {
  const lines = [...$("reader").querySelectorAll(".dialogue.mine")];
  const y = readingLineY();
  if (direction > 0) return lines.find((el) => el.getBoundingClientRect().top > y + 6) ?? null;
  return lines.reverse().find((el) => el.getBoundingClientRect().top < y - 6) ?? null;
}

let nextMineFrame = 0;
function updateNextMine() {
  if (nextMineFrame) return;
  nextMineFrame = requestAnimationFrame(() => {
    nextMineFrame = 0;
    const btn = $("next-mine");
    const active = Boolean(current) && currentView() === "reader" && document.body.classList.contains("has-mine");
    const next = active ? findMine(1) : null;
    btn.hidden = !next;
    document.body.classList.toggle("has-next-mine", Boolean(next));
    if (next) btn.style.setProperty("--dot", next.style.color || "var(--accent)");
  });
}

function jumpToMine(direction = 1) {
  const target = findMine(direction);
  if (!target) {
    showStatus(direction > 0 ? "后面没有你的台词了" : "前面没有你的台词了");
    return;
  }
  const far = Math.abs(target.getBoundingClientRect().top - readingLineY()) > innerHeight * 2;
  target.scrollIntoView({ block: "start", behavior: far || prefersReducedMotion() ? "auto" : "smooth" });
  target.classList.remove("jump-flash");
  void target.offsetWidth;
  target.classList.add("jump-flash");
  setTimeout(() => target.classList.remove("jump-flash"), 1600);
}

const prefersReducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ── 弹出层:账号菜单 / 显示设置 / 更多。同一时间只开一个,点外面或 Esc 收起 ── */
let openPop = null;
const POP_FOCUSABLE = "button:not([disabled]):not([tabindex='-1']), input:not([disabled]), a[href]";

function showPopover(button, panel) {
  closePopover({ restoreFocus: false });
  panel.hidden = false;
  button.setAttribute("aria-expanded", "true");
  openPop = { button, panel };
  const first = [...panel.querySelectorAll(POP_FOCUSABLE)].find((el) => el.getClientRects().length > 0);
  first?.focus({ preventScroll: true });
}

function closePopover({ restoreFocus = true } = {}) {
  if (!openPop) return;
  const { button, panel } = openPop;
  openPop = null;
  const hadFocus = panel.contains(document.activeElement);
  panel.hidden = true;
  button.setAttribute("aria-expanded", "false");
  if (restoreFocus && hadFocus) button.focus({ preventScroll: true });
}

function bindPopover(buttonId, panelId) {
  const button = $(buttonId);
  const panel = $(panelId);
  if (!button || !panel) return;
  button.addEventListener("click", () => {
    if (openPop?.panel === panel) closePopover();
    else showPopover(button, panel);
  });
  panel.addEventListener("focusout", (event) => {
    const next = event.relatedTarget;
    if (openPop?.panel === panel && next && !panel.contains(next) && next !== button) {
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
let backgroundHintShown = false;

/** 服务端用 error 事件明确报告的失败(区别于网络断开) */
class AnnotationServerError extends Error {}

/** 正文里有标注时才显示演/景/心快捷开关 */
function syncAnnPresence() {
  document.body.classList.toggle("has-ann-content", Object.keys(annotationItems).length > 0);
}

/** 按当前标注 run + annStatus 渲染标注按钮的形态 */
function renderAnnButtons() {
  const annBtn = $("btn-annotate"), reBtn = $("btn-reannotate");
  if (!annBtn || !reBtn) return;
  syncAnnPresence();
  const run = annotationRun && isAnnotationRunCurrent(annotationRun) ? annotationRun : null;
  let label = "";
  let title = "";
  let quiet = false;
  if (!current) label = "";
  else if (run) {
    label = run.cancelRequested ? "正在暂停…" : run.canCancel ? "暂停" : "他人标注中";
    title = run.canCancel ? "暂停后已标部分会保留,随时可以继续" : "这次标注由别人发起,完成后会自动显示";
    quiet = true;
  } else if (annStatus === "error") label = "重试加载标注";
  else if (annStatus === "partial") {
    label = "继续标注";
    title = "接着上次停下的地方继续生成";
  } else if (annStatus === "none") {
    label = "生成标注";
    title = "AI 为每句台词写 演(表演)/ 景(场景)/ 心(潜台词)提示";
  }
  annBtn.hidden = !label;
  annBtn.textContent = label;
  annBtn.title = title;
  annBtn.classList.toggle("quiet", quiet);
  annBtn.disabled = Boolean(run && (!run.canCancel || run.cancelRequested));
  reBtn.disabled = Boolean(run) || !(annStatus === "complete" || annStatus === "partial");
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
  return annotationRun === run &&
    isReaderCurrent(run.readerToken) &&
    current?.doc.id === run.scriptId &&
    current?.lineEls === run.lineEls;
}

/** 清空屏幕上的旧标注(重新标注前用) */
function clearAnnotations(lineEls = current?.lineEls) {
  if (!lineEls) return;
  for (const lineEl of lineEls.values()) {
    lineEl.classList.remove("has-ann");
    lineEl.querySelector(":scope > .ann-toggle")?.remove();
    clearLineToggle(lineEl);
    lineEl.removeAttribute("aria-label");
    const bar = lineEl.nextElementSibling;
    if (bar && bar.classList.contains("ann-bar")) bar.remove();
  }
}

function restoreAnnotationSnapshot(run) {
  if (!isAnnotationRunCurrent(run)) return;
  clearAnnotations(run.lineEls);
  annotationItems = { ...run.previousItems };
  applyAnnotations(run.lineEls, annotationItems);
  annStatus = run.previousStatus;
}

/** 暂停:请服务端停止后台任务。已标部分由服务端落盘,结果经流里的 cancelled 事件送达 */
async function pauseAnnotate() {
  const run = annotationRun;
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
  if (!current || annotationRun || annStatus === "loading" || annStatus === "error") return;
  const controller = new AbortController();
  const run = {
    readerToken: current.readerToken,
    scriptId: current.doc.id,
    lineEls: current.lineEls,
    controller,
    unregister: null,
    runId: ++annotationRunSeq,
    mode,
    attempt,
    force: running ? Boolean(running.force) : force,
    canCancel: running ? running.canCancel !== false : true,
    previousStatus: annStatus,
    previousItems: { ...annotationItems },
    receivedItem: false,
    cancelRequested: false,
    terminal: "pending",
    progressTimer: null,
    revealWait: null,
    lastRevealAt: 0,
  };
  run.unregister = readerScope.register(run.readerToken, controller);
  annotationRun = run;
  if (annotationProgressHideTimer) clearTimeout(annotationProgressHideTimer);
  annotationProgressHideTimer = null;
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
  if (mode === "start" && !backgroundHintShown) {
    backgroundHintShown = true;
    showStatus(backgroundNote);
  }

  const applyItems = (items) => {
    const applicable = Object.fromEntries(Object.entries(items ?? {}).filter(([id]) => run.lineEls.has(id)));
    if (!Object.keys(applicable).length) return;
    run.receivedItem = true;
    Object.assign(annotationItems, applicable);
    applyAnnotations(run.lineEls, applicable);
    syncAnnPresence();
  };

  const onEvent = async (event, data) => {
    if (!isAnnotationRunCurrent(run)) return;
    if (event === "snapshot") {
      // 接回进行中的任务:一次性补上已生成的条目,之后逐条上屏
      run.canCancel = data?.canCancel !== false;
      run.force = Boolean(data?.force);
      if (run.force && Object.keys(data?.items ?? {}).length) {
        clearAnnotations(run.lineEls);
        annotationItems = {};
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
        annotationItems = {};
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
      annotationItems = { ...items };
      applyAnnotations(run.lineEls, items);
      annStatus = data.doc.complete === false ? "partial" : "complete";
      run.terminal = "done";
      const skipped = data.doc.skipped?.length ? `,${data.doc.skipped.length} 行未生成` : "";
      if (data.preserved) setFinal("已保留原标注", "重新标注没能全部完成,已保留原标注");
      else setFinal(data.fromCache ? "已加载 ✓" : `完成 ✓${skipped}`);
      void refreshList();
    } else if (event === "cancelled") {
      // 服务端已停下:有进度就可续标;force 或没保存下进度则恢复原样
      run.terminal = "cancelled";
      if (run.force || !data?.saved) restoreAnnotationSnapshot(run);
      if (data?.saved) annStatus = "partial";
      setFinal("已暂停", data?.message ?? "");
    } else if (event === "idle") {
      // 接回时任务已经结束:按缓存的最终状态收尾
      run.terminal = "done";
      const doc = data?.doc;
      if (doc?.items && Object.keys(doc.items).length) {
        if (run.force) clearAnnotations(run.lineEls);
        annotationItems = {};
        applyItems(doc.items);
        annStatus = doc.complete === false ? "partial" : "complete";
      } else {
        annStatus = Object.keys(annotationItems).length ? run.previousStatus : "none";
      }
      setFinal(annStatus === "complete" ? "已完成 ✓" : annStatus === "partial" ? "已暂停" : "");
      void refreshList();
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
      else annStatus = run.receivedItem ? "partial" : run.previousStatus;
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
      annotationRun = null;
      if (run.terminal === "lost") {
        scheduleAnnotationReattach(run);
      } else {
        renderAnnButtons();
        annotationProgressHideTimer = setTimeout(() => {
          if (
            readerScope.isCurrent(run.readerToken) &&
            current?.readerToken === run.readerToken &&
            annotationRunSeq === run.runId &&
            !annotationRun
          ) {
            setAnnProgress("");
          }
        }, 8000);
        void refreshMe();
      }
    }
  }
}

/** 连接断了但后台任务可能还在跑:按退避间隔重新接回,超过次数后提示手动刷新 */
function scheduleAnnotationReattach(run) {
  const delayMs = ANNOTATION_REATTACH_DELAYS_MS[run.attempt];
  setAnnMeter(null);
  if (delayMs === undefined) {
    annStatus = run.receivedItem ? "partial" : run.previousStatus;
    renderAnnButtons();
    setAnnProgress("连接中断");
    showStatus("连接不上服务器,标注仍在后台进行,稍后刷新页面查看", true);
    return;
  }
  annStatus = run.previousStatus;
  renderAnnButtons();
  setAnnProgress("重新连接中…", "连接中断,正在重新接回后台标注");
  setTimeout(() => {
    if (!readerScope.isCurrent(run.readerToken) || current?.doc.id !== run.scriptId || annotationRun) return;
    void annotate(false, undefined, {
      mode: "watch",
      running: { force: run.force, canCancel: run.canCancel },
      attempt: run.attempt + 1,
    });
  }, delayMs);
}

/* ── 剧本分析:宽屏是右侧栏(可收起并记忆),窄屏是按需弹出的面板 ── */

function isAnalysisVisible() {
  if (!current) return false;
  return wideAnalysisQuery.matches ? getAnalysisOpen() : analysisSheetOpen;
}

function syncAnalysisPanel() {
  const panel = $("analysis-panel");
  const wide = wideAnalysisQuery.matches;
  const visible = isAnalysisVisible() && currentView() === "reader";
  const sheet = visible && !wide;
  document.body.classList.toggle("analysis-open", visible);
  document.body.classList.toggle("analysis-sheet", sheet);
  $("btn-analysis").setAttribute("aria-expanded", String(visible));
  $("btn-analysis").classList.toggle("busy", Boolean(analysisRun));
  $("sheet-mask").hidden = !sheet;
  // 弹出面板是模态的:背后的阅读区暂时不可操作
  for (const id of ["reader-bar", "reader-col", "next-mine"]) $(id).inert = sheet;
  if (sheet) {
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
  } else {
    panel.removeAttribute("role");
    panel.removeAttribute("aria-modal");
  }
  $("analysis-close").title = wide ? "收起分析栏" : "关闭";
}

function openAnalysis() {
  if (!current) return;
  if (wideAnalysisQuery.matches) setAnalysisOpen(true);
  else analysisSheetOpen = true;
  syncAnalysisPanel();
  $("analysis-heading").focus({ preventScroll: true });
}

function closeAnalysis({ restoreFocus = true } = {}) {
  const hadFocus = $("analysis-panel").contains(document.activeElement);
  if (wideAnalysisQuery.matches) setAnalysisOpen(false);
  else analysisSheetOpen = false;
  syncAnalysisPanel();
  if (restoreFocus && hadFocus) $("btn-analysis").focus({ preventScroll: true });
}

function scoreColor(value) {
  return value >= 80 ? "var(--success)" : value >= 60 ? "var(--perf)" : "var(--danger)";
}

function revealAnalysisReference(ref) {
  // 用当前正文的稳定 id 确认引用，再定位已渲染的 index；不把模型文字拼入 CSS 选择器。
  const paragraph = current?.doc.paragraphs.find((item) => item.id === ref.paragraphId && item.index === ref.index);
  if (!paragraph) {
    showStatus("这处引用与当前正文不匹配，请重新生成分析。", true);
    return;
  }
  const target = [...$("reader").querySelectorAll("[data-paragraph-index]")].find((element) => element.dataset.paragraphIndex === String(paragraph.index));
  const fold = target?.closest("details.clutter-fold");
  if (fold) fold.open = true; // 引用落在折叠的制作信息里时先展开
  if (!target) {
    showStatus("这处原文暂时无法定位。", true);
    return;
  }
  if (!wideAnalysisQuery.matches) closeAnalysis({ restoreFocus: false });
  const hadTabindex = target.hasAttribute("tabindex");
  if (!hadTabindex) {
    target.tabIndex = -1;
    target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
  }
  focusEvidenceTarget(target);
  target.focus({ preventScroll: true });
}

function statBox(value, label, color, hint) {
  const box = document.createElement("div");
  box.className = "ai-stat";
  if (hint) box.title = hint;
  const num = document.createElement("div");
  num.className = "ai-num";
  num.style.color = color;
  num.textContent = value;
  const lbl = document.createElement("div");
  lbl.className = "ai-lbl";
  lbl.textContent = label + (hint ? " ⓘ" : "");
  box.append(num, lbl);
  return box;
}

function truncNote() {
  const note = document.createElement("p");
  note.className = "ai-meta";
  note.textContent = "⚠ 仅基于可见片段(疑似截断/付费预览),仅供参考";
  return note;
}

function analysisSection(content, title) {
  const section = document.createElement("section");
  section.className = "analysis-section";
  const heading = document.createElement("h4");
  heading.textContent = title;
  section.append(heading);
  content.append(section);
  return section;
}

function paragraphEl(text, className) {
  const p = document.createElement("p");
  if (className) p.className = className;
  p.textContent = text;
  return p;
}

/** 先放读本最有用的简介/人物/演绎建议,评分与 AI 痕迹作为参考放最后 */
function renderAnalysisContent(data, content) {
  if (data.truncated) content.append(truncNote());

  if (data.overview) analysisSection(content, "剧情简介").append(paragraphEl(data.overview));

  if (Array.isArray(data.characters) && data.characters.length) {
    const section = analysisSection(content, "人物小传");
    const colorOf = new Map((current?.doc.roles ?? []).map((role) => [role.name, roleColor(role.colorIndex)]));
    for (const character of data.characters) {
      const card = document.createElement("div");
      card.className = "char-card";
      const name = document.createElement("h5");
      name.textContent = character.name;
      name.style.color = colorOf.get(character.name) ?? "var(--ink)";
      card.append(name, paragraphEl(character.profile));
      section.append(card);
    }
  }

  const tips = Array.isArray(data.performanceTips) ? data.performanceTips.filter(Boolean) : [];
  if (tips.length) {
    const list = document.createElement("ol");
    list.className = "tip-list";
    for (const tip of tips) {
      const item = document.createElement("li");
      item.textContent = tip;
      list.append(item);
    }
    analysisSection(content, "演绎建议").append(list);
  }

  const overallScore = Number(data.overallScore);
  const aiProbability = aiTraceIndex(data);
  const currentAiAssessment = data.aiAssessment?.version === 2;
  const review = analysisSection(content, "文本评估");
  const metrics = document.createElement("div");
  metrics.className = "ai-metrics";
  const aiStyle = aiStyleScore(data.aiStyle);
  metrics.append(
    statBox(
      Number.isFinite(overallScore) ? Math.round(overallScore) : "—",
      "综合评分",
      scoreColor(overallScore),
    ),
    statBox(
      aiProbability ?? "—",
      currentAiAssessment ? "AI 痕迹指数" : "旧版 AI 痕迹",
      aiTraceColor(currentAiAssessment ? aiProbability : null),
      currentAiAssessment ? "基于原文依据的规则指数，不是作者使用 AI 的概率" : "旧版结果，与新规则指数不可直接比较",
    ),
    statBox(
      aiStyle ?? "—",
      "AI 写作可能性",
      aiStyleColor(aiStyle),
      "模型对整体文风的判断(0–100,3 次取中位数),不是确定结论",
    ),
  );
  review.append(metrics);
  if (data.scoreComment) review.append(paragraphEl(data.scoreComment, "ai-comment"));
  if (data.aiStyle) appendAiStyle(review, data.aiStyle);
  else {
    const box = document.createElement("div");
    box.className = "ai-style-empty";
    box.append(paragraphEl("这份分析生成于 AI 写作可能性上线之前。", "ai-meta"));
    if (aiStyleError) box.append(paragraphEl(`评估失败:${aiStyleError}`, "analysis-error"));
    const button = document.createElement("button");
    button.id = "btn-ai-style";
    button.className = "ghost mini";
    button.disabled = Boolean(aiStyleRun);
    button.textContent = aiStyleRun ? "评估中…" : "评估 AI 写作可能性";
    button.onclick = () => void generateAiStyle();
    box.append(button);
    review.append(box);
  }
  appendAiAssessment(review, data, revealAnalysisReference);
}

async function generateAiStyle() {
  if (!current || aiStyleRun || !analysisState) return;
  if (!confirm("评估这部剧本的 AI 写作可能性?(会消耗一次今日分析额度)")) return;
  const controller = new AbortController();
  const run = { readerToken: current.readerToken, scriptId: current.doc.id, controller, unregister: null };
  run.unregister = readerScope.register(run.readerToken, controller);
  aiStyleRun = run;
  aiStyleError = "";
  renderAnalysisPanel();
  const stillCurrent = () => aiStyleRun === run && isReaderCurrent(run.readerToken) && current?.doc.id === run.scriptId;
  try {
    const result = await api.generateAiStyle(run.scriptId, { signal: controller.signal });
    if (!stillCurrent() || !analysisState) return;
    analysisState = { ...analysisState, aiStyle: result.aiStyle };
    showStatus("AI 写作可能性评估完成");
  } catch (error) {
    if (!stillCurrent() || isAbortError(error)) return;
    aiStyleError = error.message || "评估失败";
    showStatus(`评估失败:${aiStyleError}`, true);
  } finally {
    run.unregister?.();
    if (aiStyleRun === run) {
      aiStyleRun = null;
      if (isReaderCurrent(run.readerToken)) {
        renderAnalysisPanel();
        void refreshMe();
      }
    }
  }
}

function renderAnalysisPanel() {
  syncAnalysisPanel();
  const body = $("analysis-body");
  body.textContent = "";
  if (analysisLoading) {
    body.append(paragraphEl("正在加载分析…", "hint"));
    return;
  }
  if (analysisLoadError) {
    const retry = document.createElement("button");
    retry.className = "ghost mini";
    retry.textContent = "重试加载";
    const readerToken = current?.readerToken;
    const scriptId = current?.doc.id;
    retry.onclick = () => {
      if (readerToken && scriptId && isReaderCurrent(readerToken)) void openScript(scriptId);
    };
    body.append(paragraphEl(`加载分析失败:${analysisLoadError}`, "hint"), retry);
    return;
  }

  if (analysisRun && !analysisState) {
    const pending = document.createElement("div");
    pending.className = "analysis-pending";
    const spinner = document.createElement("span");
    spinner.className = "analysis-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const message = paragraphEl("生成中… 0s", "hint");
    message.dataset.gen = "analysis";
    pending.append(spinner, message);
    body.append(pending, paragraphEl("通常需要一两分钟,可以先读正文,好了会提示你。", "hint"));
    return;
  }

  if (!analysisState) {
    const empty = document.createElement("div");
    empty.className = "analysis-empty";
    empty.append(paragraphEl("读一遍完整剧本,生成剧情简介、人物小传、演绎建议和文本评分。", "hint"));
    if (analysisError) empty.append(paragraphEl(`生成失败:${analysisError}`, "analysis-error"));
    const button = document.createElement("button");
    button.className = "analysis-generate";
    button.textContent = analysisError ? "重试生成" : "生成分析";
    button.onclick = () => void generateAnalysis(false);
    empty.append(button);
    body.append(empty);
    return;
  }

  const content = document.createElement("div");
  content.className = "analysis-content";
  renderAnalysisContent(analysisState, content);
  body.append(content);

  const foot = document.createElement("div");
  foot.className = "analysis-foot";
  if (analysisError) foot.append(paragraphEl(`上次重新生成失败:${analysisError}`, "analysis-error"));
  const regen = document.createElement("button");
  regen.className = "link";
  regen.disabled = Boolean(analysisRun);
  regen.textContent = analysisRun ? "重新生成中…" : "重新生成分析";
  regen.onclick = () => {
    if (!confirm("忽略已有结果,重新生成完整分析?(会消耗一次今日分析额度)")) return;
    void generateAnalysis(true);
  };
  foot.append(regen);
  body.append(foot);
}

function isAnalysisRunCurrent(run) {
  return analysisRun === run &&
    isReaderCurrent(run.readerToken) &&
    current?.doc.id === run.scriptId;
}

async function generateAnalysis(force) {
  if (!current || analysisRun) return;
  const controller = new AbortController();
  const run = {
    runId: ++analysisRunSeq,
    readerToken: current.readerToken,
    scriptId: current.doc.id,
    controller,
    unregister: null,
    timer: null,
  };
  run.unregister = readerScope.register(run.readerToken, controller);
  analysisRun = run;
  analysisError = "";
  renderAnalysisPanel();

  const startedAt = Date.now();
  run.timer = setInterval(() => {
    if (!isAnalysisRunCurrent(run)) return;
    const message = document.querySelector('p[data-gen="analysis"]');
    if (message) message.textContent = `生成中… ${Math.round((Date.now() - startedAt) / 1000)}s`;
  }, 1000);

  try {
    const result = await api.generateAnalysis(run.scriptId, force, { signal: controller.signal });
    if (!isAnalysisRunCurrent(run)) return;
    analysisState = result;
    const message = result.fromCache ? "已加载分析" : "分析生成完成";
    if (isAnalysisVisible()) showStatus(message);
    else showStatus(message, { action: { label: "查看", run: openAnalysis } });
  } catch (error) {
    if (!isAnalysisRunCurrent(run) || isAbortError(error)) return;
    analysisError = error.message || "生成失败";
    showStatus(`生成失败:${analysisError}`, true);
  } finally {
    clearInterval(run.timer);
    run.unregister?.();
    if (isAnalysisRunCurrent(run)) {
      analysisRun = null;
      renderAnalysisPanel();
      void refreshMe();
    }
  }
}

/* ── 我的身份与今日用量 ── */
function renderMe(me) {
  const quota = `今日标注 ${me.used}${me.limit > 0 ? `/${me.limit}` : ""} 次`;
  const exhausted = me.limit > 0 && me.used >= me.limit;
  $("me-status").textContent = quota;
  $("me-status").classList.toggle("warn", exhausted);
  $("account-name").textContent = me.name || "我的";
  $("account-quota").textContent = exhausted ? `${quota}(已用完,明天再来)` : quota;
  $("admin-link").hidden = !me.isAdmin;
  isAdminUser = Boolean(me.isAdmin);
  $("btn-tags").textContent = isAdminUser ? "编辑标签…" : "标签纠错…";
}

async function loadTagVocabulary() {
  if (shelfFilter.vocabulary()) return shelfFilter.vocabulary();
  try {
    shelfFilter.setVocabulary(await api.tagVocabulary());
  } catch {
    return null; // 词表拿不到就不显示筛选,书架照常可用
  }
  if (readerUnlocked) renderLibrary();
  return shelfFilter.vocabulary();
}

/** 阅读器「更多」菜单:普通用户提交标签建议,管理员直接改标签 */
async function editCurrentTags() {
  if (!current) return;
  const vocab = await loadTagVocabulary();
  if (!vocab) return showStatus("标签词表加载失败,请稍后再试", true);
  const { id, title } = current.doc;
  const item = libraryItems?.find((entry) => String(entry.id) === String(id));
  const value = await openTagDialog({ vocab, title, current: item?.tags ?? null, mode: isAdminUser ? "edit" : "suggest" });
  if (!value) return;
  try {
    if (isAdminUser) {
      const { note: _note, ...tags } = value;
      const res = await api.setScriptTags(id, tags);
      if (item) item.tags = res.tags;
      showStatus("标签已保存");
    } else {
      const res = await api.suggestTags(id, value);
      showStatus(res.replaced ? "已更新你的标签建议,等待管理员审核" : "标签建议已提交,等待管理员审核");
    }
  } catch (err) {
    showStatus(`提交失败:${err.message}`, true);
  }
}

async function refreshMe() {
  if (!readerUnlocked) return;
  try {
    const me = await api.me();
    if (readerUnlocked) renderMe(me);
  } catch {
    /* 用量只是提示,失败不打扰 */
  }
}

/* ── 登录门:口令验证通过才进入应用 ── */
let readerUnlocked = false;
let handlingUnauthorized = false;

function clearSessionView() {
  readerUnlocked = false;
  // 已发出的列表请求可能在登录门出现后才返回，不能恢复旧身份的书架。
  listRequestSeq += 1;
  libraryItems = null;
  $("script-list").textContent = "";
  $("shelf-count").textContent = "";
  $("me-status").textContent = "";
  $("account-quota").textContent = "";
  $("admin-link").hidden = true;
  $("continue-card").hidden = true;
  syncBookmarkletImport({ bookmarkletImportEnabled: false });
}

function prepareLoginGate() {
  const gate = $("login-gate");
  gate.hidden = false;
  gate.addEventListener("cancel", (event) => event.preventDefault());
  gate.addEventListener("keydown", (event) => trapFocusWithin(event, gate));
  // HTML 先用 open 防止鉴权前闪出应用，脚本接管后转为真正的 modal dialog。
  if (gate.open) gate.close();
  gate.showModal();
  readerUnlocked = false;
  syncViewInert();
}

/** 会话过期/被吊销:清本地 token、取消在飞请求、清空阅读区、回到登录门 */
function handleUnauthorized() {
  if (handlingUnauthorized) return;
  handlingUnauthorized = true;
  try {
    setToken("");
    // 登录后仍需打开分享链接或会话失效前正在阅读的剧本。
    clearCurrent();
    showLoginGate({ focus: true });
    const err = $("login-error");
    if (err) err.textContent = "登录已失效,请重新登录";
    showStatus("登录已失效,请重新登录", true);
  } finally {
    handlingUnauthorized = false;
  }
}

setUnauthorizedHandler(handleUnauthorized);

function showLoginGate({ focus = false } = {}) {
  const gate = $("login-gate");
  clearSessionView();
  gate.hidden = false;
  if (!gate.open) gate.showModal();
  syncViewInert();
  if (focus) requestAnimationFrame(() => $("login-username")?.focus());
}

function hideLoginGate() {
  const gate = $("login-gate");
  if (gate.open) gate.close();
  gate.hidden = true;
  readerUnlocked = true;
  syncViewInert();
}

/** 地址栏 #本号 决定视图:有本号读剧本(分享链接 / 管理后台「打开」),没有就是书架 */
function openFromHash() {
  if (!readerUnlocked) return;
  const raw = (location.hash || "").replace(/^#/, "");
  if (!raw) {
    enteredFromLibrary = false;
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
let bmEnabled = false;
let bmStatus = null; // { status: none|active|expired|unsupported, expiresAt, legacyRevoked? }
let bmFresh = null; // { href, expiresAt }
let bmBusy = false;

function syncBookmarkletImport(me) {
  const section = $("bookmarklet-section");
  const help = $("btn-bookmarklet-help");
  bmEnabled = me?.bookmarkletImportEnabled !== false;
  bmStatus = me?.bookmarklet ?? null;
  bmFresh = null;
  if (help) help.hidden = !bmEnabled;
  if (section && !bmEnabled) {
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
  const state = bmStatus?.status ?? "none";
  const unsupported = state === "unsupported";
  const active = state === "active";
  let text = "";
  status.classList.remove("warn");
  if (unsupported) text = "共享口令登录不支持书签导入，请用个人账号登录。";
  else if (active) text = `书签有效,${bmDate(bmStatus.expiresAt)} 到期。`;
  else if (state === "expired") { text = "书签已过期，请重新生成。"; status.classList.add("warn"); }
  else if (bmStatus?.legacyRevoked) { text = "旧书签已失效，请重新生成"; status.classList.add("warn"); }
  else text = "尚未生成书签。";
  status.textContent = text;
  gen.hidden = unsupported;
  gen.textContent = active ? "重新生成" : "生成书签";
  gen.disabled = bmBusy;
  revoke.hidden = !active;
  revoke.disabled = bmBusy;
  result.hidden = !bmFresh;
  link.href = bmFresh?.href ?? "#";
}

function clearBookmarkletResult() {
  if (!bmFresh) return;
  bmFresh = null;
  renderBookmarklet();
}

async function generateBookmarklet() {
  if (bmBusy || !readerUnlocked) return;
  if (bmStatus?.status === "active" && !(await askConfirm({
    title: "重新生成书签?",
    body: "旧书签会立即失效，书签栏里的旧书签需要删除并换成新的。新书签只显示一次。",
    confirmText: "重新生成",
  }))) return;
  bmFresh = null;
  bmBusy = true;
  renderBookmarklet();
  try {
    const r = await api.rotateBookmarkletToken();
    if (!readerUnlocked) return; // 期间已登出:丢弃结果
    const href = bookmarkletHref(r.token);
    if (href === "#") throw new Error("书签凭据格式不正确");
    bmFresh = { href, expiresAt: r.expiresAt };
    bmStatus = { status: "active", expiresAt: r.expiresAt };
  } catch (e) {
    if (!isAbortError(e)) showStatus(`生成失败:${e.message}`, true);
  } finally {
    bmBusy = false;
    renderBookmarklet();
  }
  if (bmFresh) $("bookmarklet").focus();
}

async function revokeBookmarklet() {
  if (bmBusy || !readerUnlocked) return;
  if (!(await askConfirm({
    title: "停用书签?",
    body: "当前书签会立即失效，书签导入将无法使用，直到重新生成。",
    confirmText: "停用",
    danger: true,
  }))) return;
  bmBusy = true;
  renderBookmarklet();
  try {
    const r = await api.revokeBookmarkletToken();
    if (!readerUnlocked) return;
    bmFresh = null;
    bmStatus = r?.bookmarklet ?? { status: "none", expiresAt: null };
  } catch (e) {
    if (!isAbortError(e)) showStatus(`停用失败:${e.message}`, true);
  } finally {
    bmBusy = false;
    renderBookmarklet();
  }
  $("bm-generate").focus();
}

async function copyBookmarklet() {
  if (!bmFresh) return;
  const live = $("bm-live");
  let ok = false;
  try {
    await navigator.clipboard.writeText(bmFresh.href);
    ok = true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = bmFresh.href;
    ta.readOnly = true;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
  }
  live.textContent = ok ? "已复制" : "复制失败，请长按上面的链接手动复制";
  setTimeout(() => { if (live.textContent) live.textContent = ""; }, 3000);
}

function unlock(me) {
  hideLoginGate();
  syncBookmarkletImport(me);
  renderMe(me);
  shelfFilter.readFilterFromUrl();
  renderLibrary();
  refreshList();
  void loadTagVocabulary();
  openFromHash();
}

/** 用已存会话令牌恢复登录 */
async function tryRestore() {
  const err = $("login-error");
  err.textContent = "";
  // 新访客没有令牌:直接显示登录表单,不请求 /api/me,也不提示"登录已失效"
  if (!getToken()) {
    showLoginGate({ focus: true });
    return;
  }
  let me;
  try {
    me = await api.me();
  } catch (e) {
    if (e instanceof TypeError) err.textContent = "无法连接服务器,请确认服务已启动";
    // 401/403 已由 handleUnauthorized 提示"登录已失效";其余(如 500)是服务端问题,不是会话问题
    else if (!(e instanceof HttpError && (e.status === 401 || e.status === 403))) {
      err.textContent = "服务暂时不可用,请稍后再试";
    }
    showLoginGate({ focus: true });
    return;
  }
  // 身份已确认:即使后续界面初始化出错也先放行,不困在登录门
  try {
    unlock(me);
  } catch (e) {
    console.error("界面初始化异常", e);
    hideLoginGate();
    showStatus(`界面初始化出错:${e?.message || e}(请强制刷新 Cmd+Shift+R)`, true);
  }
}

/** 账号密码登录 → 存会话令牌 → 整页刷新(由 tryRestore 接管,绕开任何残留前端状态) */
async function doLogin() {
  const err = $("login-error");
  err.textContent = "登录中…";
  try {
    const result = await api.login($("login-username").value.trim(), $("login-password").value);
    setToken(result.token);
    err.textContent = "登录成功,正在进入…";
    location.reload();
  } catch (e) {
    console.error("登录失败", e);
    err.textContent =
      e instanceof TypeError ? "无法连接服务器" : e?.message || `登录异常:${String(e)}`;
  }
}

const FOCUSABLE = [
  "a[href]",
  "summary",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function trapFocusWithin(event, container) {
  if (event.key !== "Tab") return;
  const controls = [...container.querySelectorAll(FOCUSABLE)]
    .filter((element) => element.getClientRects().length > 0 && !element.closest("[inert]"));
  if (!controls.length) return;
  // 焦点在不可 Tab 的元素上(如程序聚焦的标题)时也算在头部,前后都绕回面板内
  const index = controls.indexOf(document.activeElement);
  if (event.shiftKey && index <= 0) {
    event.preventDefault();
    controls[controls.length - 1].focus();
  } else if (!event.shiftKey && (index === -1 || index === controls.length - 1)) {
    event.preventDefault();
    controls[0].focus();
  }
}

const isTyping = (target) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/** 全局快捷键:Esc 收起弹层,/ 搜书架,N 下一句我的台词 */
function onGlobalKey(event) {
  if (event.defaultPrevented || !readerUnlocked || document.querySelector("dialog[open]")) return;
  if (event.key === "Escape") {
    if (openPop) {
      event.preventDefault();
      closePopover();
    } else if (document.body.classList.contains("analysis-sheet")) {
      event.preventDefault();
      closeAnalysis();
    }
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
  if (event.key === "/" && currentView() === "library") {
    event.preventDefault();
    $("script-url").focus();
  } else if ((event.key === "n" || event.key === "N") && currentView() === "reader" &&
    document.body.classList.contains("has-mine") && !document.body.classList.contains("analysis-sheet")) {
    event.preventDefault();
    jumpToMine(event.shiftKey ? -1 : 1);
  }
}

/* ── 初始化 ── */
function init() {
  history.scrollRestoration = "manual";
  // 登录门盖着整页,这里先按地址栏选好视图,放行时不闪一下另一个视图
  document.documentElement.dataset.view = location.hash.length > 1 ? "reader" : "library";
  initAnnotationControls();
  prepareLoginGate();
  initThemeSegments();
  initChipFade();
  initOmniPlaceholder();
  const fsDec = $("font-dec"), fsInc = $("font-inc");
  if (fsDec && fsInc) initReaderFontSize(fsDec, fsInc, $("font-val"));
  const fsBold = $("font-bold");
  if (fsBold) initReaderBold(fsBold);

  // 登录门
  on("login-submit", "onclick", doLogin);
  on("login-password", "onkeydown", (e) => {
    if (e.key === "Enter") doLogin();
  });
  on("login-username", "onkeydown", (e) => {
    if (e.key === "Enter") $("login-password").focus();
  });

  // 书架
  bindPopover("account-btn", "account-menu");
  menuAction("btn-logout", async () => {
    if (!confirm("退出登录?")) return;
    clearSessionView();
    clearCurrent({ clearHash: true });
    syncViewInert();
    await api.logout();
    setToken("");
    localStorage.removeItem("pia.adminSession"); // 管理后台的独立会话一并清掉
    localStorage.removeItem("pia.adminToken"); // 清理旧版本遗留键
    location.reload();
  });
  on("bookmarklet", "onclick", (e) => {
    e.preventDefault();
    showStatus(matchMedia("(pointer: coarse)").matches
      ? "手机上请用「复制书签代码」,再按下方步骤编辑书签"
      : "请把这个按钮【拖动】到浏览器书签栏,然后到爱Pia戏剧本页点击它");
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
  const clearOmni = () => {
    $("script-url").value = "";
    renderLibrary();
    syncOmni();
  };
  on("script-url", "onkeydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) fetchScript();
    else if (e.key === "Escape" && e.target.value) {
      e.preventDefault();
      clearOmni();
    }
  });
  on("omni-clear", "onclick", () => {
    clearOmni();
    $("script-url").focus();
  });
  on("script-url", "oninput", () => {
    renderLibrary();
    syncOmni();
  });
  on("btn-refresh-list", "onclick", refreshList);
  on("btn-filter", "onclick", () => {
    const open = $("btn-filter").getAttribute("aria-expanded") !== "true";
    $("btn-filter").setAttribute("aria-expanded", String(open));
    $("shelf-filter").dataset.open = String(open);
    if (open) $("shelf-filter").querySelector(".facet-chip")?.focus();
  });

  // 阅读顶栏
  on("btn-back", "onclick", goLibrary);
  on("btn-annotate", "onclick", () => {
    if (annotationRun && isAnnotationRunCurrent(annotationRun)) void pauseAnnotate();
    else if (annStatus === "error" && current) void openScript(current.doc.id);
    else annotate(false); // 未标→生成;部分→继续(续标)
  });
  on("btn-analysis", "onclick", () => (isAnalysisVisible() ? closeAnalysis() : openAnalysis()));
  on("analysis-close", "onclick", () => closeAnalysis());
  on("sheet-mask", "onclick", () => closeAnalysis());
  bindPopover("btn-display", "display-panel");
  bindPopover("btn-more", "more-menu");
  menuAction("btn-reannotate", async () => {
    const readerToken = current?.readerToken;
    if (!readerToken) return;
    const hint = await askHint({
      title: "重新生成标注",
      desc: "不满意?补充改进建议,AI 会参考(可留空直接重生成)",
      placeholder: "例如:语气更口语 / 潜台词挖深一点 / 少些套话",
    });
    if (hint !== null && isReaderCurrent(readerToken)) annotate(true, hint);
  });
  menuAction("btn-print", () =>
    openPrintExport(() => ({ doc: current?.doc, analysis: analysisState })),
  );
  menuAction("btn-copy-link", async () => {
    if (!current) return;
    const url = `${location.origin}/#${encodeURIComponent(current.doc.id)}`;
    try {
      await navigator.clipboard.writeText(url);
      showStatus("链接已复制,对方登录后即可打开");
    } catch {
      showStatus(`复制失败,请手动复制:${url}`, true);
    }
  });
  menuAction("btn-tags", () => void editCurrentTags());
  menuAction("btn-remove", () => {
    if (!current) return;
    const { id, title } = current.doc;
    void removeFromShelf({ id, title });
  });
  on("next-mine", "onclick", () => jumpToMine(1));
  on("desc-toggle", "onclick", () => {
    const expanded = $("reader-desc").classList.toggle("expanded");
    $("desc-toggle").textContent = expanded ? "收起" : "展开";
    $("desc-toggle").setAttribute("aria-expanded", String(expanded));
  });
  on("status-action", "onclick", () => {
    const action = statusAction;
    hideStatus();
    action?.run();
  });

  document.addEventListener("pointerdown", (event) => {
    if (!openPop) return;
    if (openPop.panel.contains(event.target) || openPop.button.contains(event.target)) return;
    closePopover({ restoreFocus: false });
  });
  document.addEventListener("keydown", onGlobalKey);
  $("analysis-panel").addEventListener("keydown", (event) => {
    if (document.body.classList.contains("analysis-sheet")) trapFocusWithin(event, $("analysis-panel"));
  });
  wideAnalysisQuery.addEventListener("change", () => {
    analysisSheetOpen = false;
    syncAnalysisPanel();
  });
  window.addEventListener("scroll", () => {
    if (currentView() !== "reader") return;
    scheduleSavePos();
    updateNextMine();
  }, { passive: true });
  window.addEventListener("hashchange", openFromHash);

  // 已存会话自动登录,否则停在登录门
  tryRestore();
}

init();
