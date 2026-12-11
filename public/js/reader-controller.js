import { cleanDescription } from "./http.js?v=1";
import { HttpError, annotateSSE, api, watchAnnotationSSE } from "./api.js?v=40";
import { getMyRoles, getRoleSpeeds, getRoleVoices, getToken, setMyRoles } from "./settings.js?v=9";
import { validReadPos } from "./shelf.js?v=16";
import {
  applyAnnPrefsState, applyAnnotations, clearLineToggle, initAnnotationControls, setLinePlayer, syncAnnotationToggles,
} from "./annotations.js?v=23";
import { applyMyRoles, renderScript } from "./reader.js?v=18";
import { renderRoleChips, roleColor } from "./roles.js?v=4";
import { initReaderBold, initReaderFontSize } from "./reader-font.js?v=6";
import { createAnalysisPanel } from "./analysis-panel.js?v=16";
import { annotationsChanged, handleTtsKey, isSpeakable, playFrom, refreshLinePlayer, stopLineAudio, toggleLine } from "./tts.js?v=36";
import { createBgmPlayer } from "./bgm.js?v=4";

const loadPrintExport = () => import("./print-export.js?v=39");
const loadPromptDialog = () => import("./prompt-dialog.js?v=8");
const loadTagDialog = () => import("./tag-dialog.js?v=7");
const loadVoices = () => import("./voices.js?v=37");
const loadOutlineDialog = () => import("./outline-dialog.js?v=5");

const ANNOTATION_REVEAL_INTERVAL_MS = 40;
const ANNOTATION_REATTACH_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
const cssScrollTimeline = typeof CSS !== "undefined" && Boolean(CSS.supports?.("animation-timeline", "scroll(root block)"));

/** 服务端用 error 事件明确报告的失败(区别于网络断开) */
class AnnotationServerError extends Error {}

export function createReaderController({
  $, on, appState, readerScope, shelf, currentView, setView, showStatus,
  closePopover, bindPopover, menuAction, refreshMe, isAbortError, isMissingError,
  settle, prefersReducedMotion, syncChipFade,
}) {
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

  const isReaderCurrent = (readerToken) =>
    readerScope.isCurrent(readerToken) && readerState.current?.readerToken === readerToken;

  function readerRequest(readerToken, request) {
    const controller = new AbortController();
    const unregister = readerScope.register(readerToken, controller);
    return Promise.resolve()
      .then(() => request(controller.signal))
      .finally(unregister);
  }

  const analysis = createAnalysisPanel({
    $, on, readerState, readerScope, readerRequest, isReaderCurrent, isAbortError, isMissingError,
    settle, currentView, showStatus, refreshMe,
  });

  const bgmPlayer = createBgmPlayer($("bgm-panel"), {
    onTracksChange: (tracks) => syncBgmPills(tracks.length > 0),
  });

  function syncLinePlayer() {
    setLinePlayer(appState.ttsEnabled ? playLine : null, {
      canPlay: (pid) => playableLines()?.some((line) => line.pid === pid) ?? false,
    });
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

  async function finishOpenScript({ id, readerToken, known, scriptP, annP, anaP }) {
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
    const { lineEls } = renderScript($("reader"), demo ? { ...doc, paragraphs: doc.paragraphs.filter((p) => p.type !== "image") } : doc);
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

  /* ── AI 标注:服务端后台任务。刷新/关页面只断开观看,任务照常跑完;只有「暂停」才真正停止 ── */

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
        run.terminal = "cancelled";
        if (run.force || !data?.saved) restoreAnnotationSnapshot(run);
        if (data?.saved) readerState.annStatus = "partial";
        setFinal("已暂停", data?.message ?? "");
      } else if (event === "idle") {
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
        annotationsChanged();
      }
    }
  }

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
      annotationsChanged();
    }, delayMs);
  }

  /* ── 示范朗读 & BGM ── */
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

  /* ── 新手引导示范阅读器 ── */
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

  async function enterDemoReader(bundle, { readerToken, signal } = {}) {
    if (signal?.aborted || !readerScope.isCurrent(readerToken)) return;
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

  function closeDemoPanels() {
    if (!readerState.current?.demo) return;
    if (analysis.isOpen) analysis.closeAnalysis({ restoreFocus: false });
    analysis.setAnalysisTab("analysis");
  }

  function handleGlobalKey(event) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && currentView() === "reader" && readerState.current) {
      event.preventDefault();
      if (document.body.classList.contains("analysis-sheet")) analysis.closeAnalysis({ restoreFocus: false });
      const doc = readerState.current?.doc;
      void loadOutlineDialog().then(({ openOutlineDialog }) => {
        if (readerState.current?.doc === doc) openOutlineDialog(doc);
      });
      return true;
    }
    if (event.key === "Escape") {
      if (document.body.classList.contains("analysis-sheet")) {
        event.preventDefault();
        analysis.closeAnalysis();
        return true;
      }
      return false;
    }
    if ((event.key === "n" || event.key === "N") && currentView() === "reader" &&
      document.body.classList.contains("has-mine") && !document.body.classList.contains("analysis-sheet")) {
      event.preventDefault();
      jumpToMine(event.shiftKey ? -1 : 1);
      return true;
    }
    if (currentView() === "reader" && !document.body.classList.contains("analysis-sheet")) {
      return Boolean(handleTtsKey(event));
    }
    return false;
  }

  function bindControls() {
    initAnnotationControls();
    const fsDec = $("font-dec"), fsInc = $("font-inc");
    if (fsDec && fsInc) initReaderFontSize(fsDec, fsInc, $("font-val"));
    const fsBold = $("font-bold");
    if (fsBold) initReaderBold(fsBold);
    analysis.bindControls();
    initChipFade();

    on("btn-annotate", "onclick", () => {
      if (readerState.current?.demo) { applyDemoAnnotations(); return; }
      if (readerState.annotationRun && isAnnotationRunCurrent(readerState.annotationRun)) void pauseAnnotate();
      else if (readerState.annStatus === "error" && readerState.current) void retryLoadAnnotations();
      else annotate(false); // 未标→生成;部分→继续(续标)
    });
    bindPopover("btn-display", "display-panel");
    bindPopover("btn-more", "more-menu");
    // 打开「更多」菜单时悄悄预热导出模块,点「导出 / 打印」即刻弹出不等待
    $("btn-more")?.addEventListener("pointerdown", () => { void loadPrintExport(); }, { once: true });
    menuAction("btn-outline", () => {
      const doc = readerState.current?.doc;
      void loadOutlineDialog().then(({ openOutlineDialog }) => {
        if (readerState.current?.doc === doc) openOutlineDialog(doc);
      });
    });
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
        analysis: analysis.result ?? null,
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
    if (typeof ResizeObserver === "function") new ResizeObserver(scheduleReadMeter).observe($("main"));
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
  }

  return {
    bindControls,
    finishOpenScript,
    clearCurrent,
    flushReadingPos,
    getCurrentScriptId: () => readerState.current?.doc?.id ?? null,
    syncAuthState() {
      if (appState.readerUnlocked) {
        syncLinePlayer();
        analysis.syncAnalysisPanel();
      }
    },
    syncViewInert() {
      analysis.syncAnalysisPanel();
    },
    onLeaveToLibrary() {
      stopLineAudio();
      bgmPlayer.stop();
    },
    onClearSession() {
      stopLineAudio();
    },
    enterDemoReader,
    exitDemoReader,
    applyDemoAnnotations,
    clearDemoAnnotations,
    closeDemoPanels,
    handleGlobalKey,
  };
}
