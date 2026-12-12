import { cleanDescription } from "./http.js?v=2";
import { HttpError, annotateSSE, api, watchAnnotationSSE } from "./api.js?v=44";
import { getMyRoles, getRoleSpeeds, getRoleVoices, getToken, setMyRoles } from "./settings.js?v=10";
import { validReadPos } from "./shelf.js?v=21";
import {
  applyAnnPrefsState, applyAnnotations, clearLineToggle, initAnnotationControls, setLinePlayer, syncAnnotationToggles,
} from "./annotations.js?v=24";
import { applyMyRoles, renderScript } from "./reader.js?v=20";
import { renderRoleChips, roleColor } from "./roles.js?v=4";
import { initReaderBold, initReaderFontSize } from "./reader-font.js?v=6";
import { createAnalysisPanel } from "./analysis-panel.js?v=20";
import { annotationsChanged, handleTtsKey, isSpeakable, playFrom, refreshLinePlayer, stopLineAudio, toggleLine } from "./tts.js?v=41";
import { createBgmPlayer } from "./bgm.js?v=6";

const loadPrintExport = () => import("./print-export.js?v=43");
const loadPromptDialog = () => import("./prompt-dialog.js?v=9");
const loadTagDialog = () => import("./tag-dialog.js?v=8");
const loadVoices = () => import("./voices.js?v=42");
const loadOutlineDialog = () => import("./outline-dialog.js?v=7");

// 按正文顺序找第一个满足条件的下标，未命中时返回长度。
function lowerBound(items, matches) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (matches(items[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

const ANNOTATION_REATTACH_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];
const ANNOTATION_POLL_INTERVAL_MS = 3500;
const ANNOTATION_SSE_HEALTHY_MS = 10_000;
const ANNOTATION_SSE_STALE_ON_WAKE_MS = 20_000;
const ANNOTATION_POLL_BEFORE_SSE_RETRY = 4;
const ANNOTATION_BACKGROUND_NOTE = "标注在服务器后台进行,刷新或关闭页面都不会中断";
const ANN_COMPARE_FIELDS = ["performance", "scene", "subtext", "entry", "distance", "voice", "phrasing", "intensity"];

function sameAnnotationItem(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  for (const key of ANN_COMPARE_FIELDS) {
    if ((a[key] ?? "") !== (b[key] ?? "")) return false;
  }
  return true;
}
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
    annotationReattach: null, // 断线后重新接回后台标注任务。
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

  const analysis = createAnalysisPanel({
    $, on, readerState, readerScope, isReaderCurrent, isAbortError, isMissingError,
    settle, currentView, showStatus, refreshMe,
  });

  const bgmPlayer = createBgmPlayer($("bgm-panel"), {
    onTracksChange: (tracks) => syncBgmPills(tracks.length > 0),
  });

  function syncLinePlayer() {
    setLinePlayer(appState.ttsEnabled ? playLine : null, {
      canPlay: (pid) => readerState.current?.ttsIndexByPid.has(pid) ?? false,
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

  let descriptionFrame = 0;
  function measureDescription() {
    if (descriptionFrame) return;
    descriptionFrame = requestAnimationFrame(() => {
      descriptionFrame = 0;
      const desc = $("reader-desc");
      if (desc.hidden || desc.classList.contains("expanded")) return;
      $("desc-toggle").hidden = desc.scrollHeight <= desc.clientHeight + 2;
    });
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
    if (text) measureDescription();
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
    dismissBgmStatus?.();
    dismissBgmStatus = null;
    bgmPlayer.clear();

    if (readerState.annotationRun?.progressTimer) clearInterval(readerState.annotationRun.progressTimer);
    cancelAnnotationReveal(readerState.annotationRun);
    readerState.annotationRun = null;
    clearAnnotationReattach();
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
    let watchRunning = null;
    if (error) {
      if (isAbortError(error)) return;
      if (isMissingError(error)) readerState.annStatus = "none";
      else {
        readerState.annStatus = "error";
        showStatus(`加载标注失败:${error.message}`, true);
      }
    } else {
      const persistedItems = ann?.items && typeof ann.items === "object" ? ann.items : {};
      const persistedStatus = Object.keys(persistedItems).length
        ? (ann.complete === false ? "partial" : "complete")
        : "none";
      const running = ann?.running && typeof ann.running === "object" ? ann.running : null;
      if (running) {
        const liveItems = running.items && typeof running.items === "object" ? running.items : {};
        // 重新标注进行中(含首组未出 done===0):不展示旧标注,仅显示已生成的新条目;旧标注留作取消/失败回滚。
        const displayItems = running.force ? liveItems : { ...persistedItems, ...liveItems };
        readerState.annotationItems = { ...displayItems };
        if (Object.keys(displayItems).length) applyAnnotations(readerState.current.lineEls, displayItems);
        readerState.annStatus = persistedStatus;
        watchRunning = {
          ...running,
          originalStatus: persistedStatus,
          originalItems: persistedItems,
          clearedForForce: Boolean(running.force),
          receivedItem: Object.keys(liveItems).length > 0,
        };
      } else if (Object.keys(persistedItems).length) {
        readerState.annotationItems = { ...persistedItems };
        applyAnnotations(readerState.current.lineEls, persistedItems);
        readerState.annStatus = persistedStatus;
      } else {
        // An empty partial has nothing the user can resume from.
        readerState.annotationItems = {};
        readerState.annStatus = "none";
      }
    }
    renderAnnButtons();
    // 标注插进正文会撑高版面,等它们上屏后再回到上次读到的位置
    if (restorePos) restoreReadingPos(doc.id, readerToken, initialPos);
    updateNextMine();
    // 后台还在标(刷新前发起的,或别人正在标同一本):自动接回进度
    if (watchRunning) void annotate(false, undefined, { mode: "watch", running: watchRunning });
  }

  async function retryLoadAnnotations() {
    if (!readerState.current || readerState.annStatus !== "error") return;
    const { doc, readerToken } = readerState.current;
    readerState.annStatus = "loading";
    renderAnnButtons();
    const annP = settle(readerScope.run(readerToken, (signal) => api.getAnnotations(doc.id, { signal })));
    await applyLoadedAnnotations(doc, readerToken, annP);
  }

  async function finishOpenScript({ id, readerToken, scriptP, annP, anaP }) {
    try {
      const doc = await scriptP;
      if (!readerScope.isCurrent(readerToken)) return;
      const hasServerPos = !shelf.hasLocalProgress(id) && Object.prototype.hasOwnProperty.call(doc, "readPos");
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
      // 发布前打开的旧书架可能还没加载阅读器，兼容其原始接口。
      if (shelf.ensureListed) void shelf.ensureListed(doc.id);
      else if (!shelf.findItem(doc.id)) void shelf.refreshList();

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

  const currentRoles = () => [...readerState.current.roles];

  function refreshPreferences() {
    const cur = readerState.current;
    if (!cur || cur.demo) return;
    cur.voices = getRoleVoices(cur.doc.id);
    cur.speeds = getRoleSpeeds(cur.doc.id);
    const roles = getMyRoles(cur.doc.id);
    if (roles.length !== cur.roles.size || roles.some(role => !cur.roles.has(role))) {
      cur.roles = new Set(roles);
      cur.mineCursor = null;
      showDocChips(cur.doc);
      cur.mineLines = applyMyRoles($("reader"), roles);
      syncAnnotationToggles($("reader"));
      updateNextMine();
    }
    refreshLinePlayer();
  }

  function showDoc(doc, readerToken, initialPos = null, demo = false) {
    if (!readerScope.isCurrent(readerToken)) return;
    stopLineAudio();
    const rendered = renderScript($("reader"), demo ? { ...doc, paragraphs: doc.paragraphs.filter((p) => p.type !== "image") } : doc);
    if (!readerScope.isCurrent(readerToken)) return;
    readerState.current = {
      doc, ...rendered, readerToken, demo, savedPos: initialPos, lastY: scrollY,
      roles: new Set(demo ? [] : getMyRoles(doc.id)),
      voices: getRoleVoices(doc.id), speeds: getRoleSpeeds(doc.id),
      ttsLines: [], ttsIndexByPid: new Map(),
    };
    indexPlayableLines(readerState.current);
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
    readerState.current.mineLines = applyMyRoles($("reader"), currentRoles());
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
    renderRoleChips(container, realRoles, currentRoles(), (roleName) => {
      const cur = currentRoles();
      const next = cur.includes(roleName) ? cur.filter((r) => r !== roleName) : [...cur, roleName];
      readerState.current.mineCursor = null;
      readerState.current.roles = new Set(next);
      if (!readerState.current.demo) setMyRoles(doc.id, next);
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
    const { blocks, folded } = readerState.current;
    const y = readingLineY();
    const below = el => el.getBoundingClientRect().bottom > y;
    const block = blocks[lowerBound(blocks, below)]?.firstElementChild;
    const group = folded.get(block);
    if (!group) return block;
    return block.open ? group[lowerBound(group, below)] ?? group.at(-1) : group[0];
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
    const index = block?.dataset.paragraphIndex ?? readerState.current.doc.paragraphs.at(-1)?.index;
    const max = document.documentElement.scrollHeight - innerHeight;
    const percent = max > 0 ? Math.round(Math.min(1, Math.max(0, scrollY / max)) * 100) : 0;
    const nextPos = { i: Math.max(0, Math.floor(Number(index ?? 0) || 0)), p: percent };
    readerState.current.lastY = scrollY;
    const previous = readerState.current.savedPos;
    // 字体、离屏布局落地可能只改变取整后的百分比，避免把续读校正当成一次新阅读。
    if (!needsFlush && previous?.i === nextPos.i && (previous.p === percent ||
      (readerState.current.restoredPos === previous && Math.abs(previous.p - percent) <= 1))) return;
    readerState.current.savedPos = nextPos;
    shelf.saveCloudProgress(readerState.current.doc.id, nextPos, { keepalive });
  }

  function restoreReadingPos(id, readerToken, initialPos = null) {
    const pos = initialPos ?? shelf.readPosOf(id);
    // 用户已经自己往下翻了就不打扰
    if (!pos || pos.p < 3 || pos.p >= 97 || scrollY > 40) return;
    const { paragraphs, folded } = readerState.current;
    let target = paragraphs.get(pos.i);
    if (!target) return;
    const fold = target.closest("details");
    if (fold && !fold.open) {
      if (folded.get(fold)?.[0] === target) target = fold;
      else fold.open = true;
    }
    // 旧版把 ol 当成单个段落。只有保存的比例明显越过首段才修复，保留超长首段的真实位置。
    const maxScroll = () => Math.max(0, document.documentElement.scrollHeight - innerHeight);
    const repair = pos.i === 0 && pos.p >= 15 &&
      target.getBoundingClientRect().bottom + scrollY + innerHeight / 2 < maxScroll() * pos.p / 100;
    const align = () => {
      if (repair) scrollTo(0, maxScroll() * pos.p / 100);
      else target.scrollIntoView({ block: "start" });
    };
    // content-visibility 会分几帧测量离屏段落。先粗定位，等页面高度稳定再校正一次。
    const intent = new AbortController();
    const interrupt = () => intent.abort();
    for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      window.addEventListener(event, interrupt, { once: true, passive: true, signal: intent.signal });
    }
    align();
    readerState.current.lastY = scrollY;
    let lastHeight = maxScroll();
    let stableFrames = 0;
    const deadline = performance.now() + 350;
    function settleLayout() {
      if (intent.signal.aborted || !isReaderCurrent(readerToken)) {
        intent.abort();
        return;
      }
      const height = maxScroll();
      stableFrames = height === lastHeight && document.fonts?.status !== "loading" ? stableFrames + 1 : 0;
      lastHeight = height;
      if (stableFrames < 3 && performance.now() < deadline) {
        requestAnimationFrame(settleLayout);
        return;
      }
      intent.abort();
      align();
      if (repair) {
        readerState.current.lastY = -1;
        flushReadingPos();
      } else {
        readerState.current.lastY = scrollY;
        readerState.current.restoredPos = readerState.current.savedPos;
      }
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
    }
    requestAnimationFrame(settleLayout);
  }

  /* ── 我的下一句:选了角色后,一键跳到自己下一句台词(快捷键 N / Shift+N 上一句) ── */
  function getMineLines() {
    if (readerState.current?.mineLines) return readerState.current.mineLines;
    const lines = [...$("reader").querySelectorAll(".dialogue.mine")];
    if (readerState.current) readerState.current.mineLines = lines;
    return lines;
  }

  function findMine(direction, lines = getMineLines(), y = readingLineY()) {
    const cursor = readerState.current?.mineCursor;
    const index = cursor != null ? cursor + direction
      : direction > 0 ? lowerBound(lines, line => line.getBoundingClientRect().top > y + 6)
        : lowerBound(lines, line => line.getBoundingClientRect().top >= y - 6) - 1;
    return lines[index] ? { line: lines[index], index } : null;
  }

  // 等平滑跳转结束再校验落点。手动翻到别处后，从新的阅读位置继续找台词。
  function syncMineAfterScroll() {
    const line = readerState.current?.mineLines[readerState.current.mineCursor];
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
        btn.style.setProperty("--dot", next.line.style.color || "var(--accent)");
        if (countEl) {
          const idx = next.index;
          countEl.textContent = idx >= 0 && lines.length > 1 ? `${idx + 1}/${lines.length}` : "";
        }
      } else if (countEl) {
        countEl.textContent = "";
      }
    });
  }

  function jumpToMine(direction = 1) {
    const match = findMine(direction);
    if (!match) {
      showStatus(direction > 0 ? "后面没有你的台词了" : "前面没有你的台词了");
      return;
    }
    const activeNavBtn = document.activeElement === $("next-mine") || document.activeElement === $("prev-mine")
      ? document.activeElement
      : null;
    clearTimeout(readerState.mineScrollTimer);
    const target = match.line;
    const cur = readerState.current;
    cur.mineLines[cur.mineCursor]?.classList.remove("jump-flash");
    cur.mineCursor = match.index;
    updateNextMine();
    const far = Math.abs(target.getBoundingClientRect().top - readingLineY()) > innerHeight * 2;
    target.scrollIntoView({ block: "start", behavior: far || prefersReducedMotion() ? "auto" : "smooth" });
    target.classList.remove("jump-flash");
    const _width = target.offsetWidth; // 强制完成移除动画类后的布局，使连续跳转也能重新播放。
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
  function syncAnnPresence(present = Object.keys(readerState.annotationItems).length > 0) {
    document.body.classList.toggle("has-ann-content", present);
  }

  function isAnnotationReattachCurrent(state) {
    return Boolean(
      state &&
      readerState.annotationReattach === state &&
      isReaderCurrent(state.readerToken) &&
      readerState.current?.doc.id === state.scriptId &&
      readerState.current?.lineEls === state.lineEls,
    );
  }

  function clearAnnotationReattach() {
    const state = readerState.annotationReattach;
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    if (state.progressTimer) clearInterval(state.progressTimer);
    if (state.syncController && !state.syncController.signal.aborted) state.syncController.abort();
    readerState.annotationReattach = null;
  }

  function activeAnnotationTask() {
    if (readerState.annotationRun && isAnnotationRunCurrent(readerState.annotationRun)) return readerState.annotationRun;
    if (readerState.annotationReattach?.polling && isAnnotationReattachCurrent(readerState.annotationReattach)) {
      return readerState.annotationReattach;
    }
    return null;
  }

  /** 按当前标注 run + readerState.annStatus 渲染标注按钮的形态 */
  function renderAnnButtons() {
    const annBtn = $("btn-annotate"), reBtn = $("btn-reannotate");
    if (!annBtn || !reBtn) return;
    syncAnnPresence();
    const active = activeAnnotationTask();
    const reattach = readerState.annotationReattach && isAnnotationReattachCurrent(readerState.annotationReattach)
      ? readerState.annotationReattach
      : null;
    const reattaching = Boolean(reattach && !reattach.polling && !reattach.pausedOffline);
    const offlinePaused = Boolean(reattach?.pausedOffline);
    let label = "";
    let title = "";
    let quiet = false;
    if (!readerState.current) label = "";
    else if (active) {
      label = active.cancelRequested ? "正在暂停…" : active.canCancel ? "暂停" : "他人标注中";
      title = active.canCancel
        ? (active.force ? "暂停重新标注并保留原标注" : "暂停后已标部分会保留,随时可以继续")
        : "这次标注由别人发起,完成后会自动显示";
      quiet = true;
    } else if (reattaching) {
      label = "重连中…";
      title = "连接中断,正在重新接回后台标注";
      quiet = true;
    } else if (offlinePaused) {
      label = "重新连接";
      title = "重新检查后台标注进度";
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
    annBtn.disabled = Boolean((active && (!active.canCancel || active.cancelRequested || active.awaitingIdentity)) || reattaching);
    reBtn.disabled = readerState.current?.demo || Boolean(active) || reattaching || offlinePaused ||
      !(readerState.annStatus === "complete" || readerState.annStatus === "partial");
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

  function renderLiveProgress(state) {
    const elapsed = `${Math.max(0, Math.round((Date.now() - state.startedAt) / 1000))}s`;
    const progress = state.lastProgress;
    if (progress?.total && progress.done) {
      setAnnProgress(
        `标注中 ${progress.done}/${progress.total}`,
        `${ANNOTATION_BACKGROUND_NOTE} · 已用 ${elapsed}`,
        `${progress.done}/${progress.total}`,
      );
      setAnnMeter(progress.done / progress.total);
    } else {
      const label = state.waiting ||
        (progress?.chunk && progress?.chunks
          ? `模型处理中 ${progress.chunk}/${progress.chunks} 组`
          : progress?.total
            ? "模型处理中"
            : "后台标注中");
      setAnnProgress(`${label} ${elapsed}`, ANNOTATION_BACKGROUND_NOTE, elapsed);
      setAnnMeter("busy");
    }
  }

  function renderReconnectingProgress(state, title) {
    const progress = state.lastProgress;
    if (progress?.total && progress.done) {
      setAnnProgress(`标注中 ${progress.done}/${progress.total} · 重连中`, title, `${progress.done}/${progress.total}`);
      setAnnMeter(progress.done / progress.total);
    } else {
      setAnnProgress("重新连接中…", title);
      setAnnMeter(null);
    }
  }

  function scheduleHideAnnProgress(readerToken, runId) {
    if (readerState.annotationProgressHideTimer) clearTimeout(readerState.annotationProgressHideTimer);
    readerState.annotationProgressHideTimer = setTimeout(() => {
      if (
        readerScope.isCurrent(readerToken) &&
        readerState.current?.readerToken === readerToken &&
        readerState.annotationRunSeq === runId &&
        !readerState.annotationRun &&
        !readerState.annotationReattach
      ) {
        setAnnProgress("");
      }
    }, 8000);
  }

  function isAnnotationRunCurrent(run) {
    return readerState.annotationRun === run &&
      isReaderCurrent(run.readerToken) &&
      readerState.current?.doc.id === run.scriptId &&
      readerState.current?.lineEls === run.lineEls;
  }

  /** 这本正在标注(含断线后等着接回/轮询同步):仅连读的提前预取参考标注进度 */
  function annotationLive(scriptId) {
    const run = readerState.annotationRun;
    if (run && isAnnotationRunCurrent(run) && run.terminal === "pending") return run.scriptId === scriptId;
    return Boolean(
      readerState.annotationReattach?.scriptId === scriptId &&
      isAnnotationReattachCurrent(readerState.annotationReattach) &&
      !readerState.annotationReattach.pausedOffline,
    );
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

  function clearAnnotationsForForce(lineEls) {
    clearAnnotations(lineEls);
    readerState.annotationItems = {};
    syncAnnPresence();
    annotationsChanged();
  }

  /** 只更新新增或变化的标注,避免重连/轮询反复重建 DOM 导致整页闪烁与展开态丢失 */
  function applyIncrementalAnnotations(lineEls, items, run = null) {
    const changed = {};
    let count = 0;
    for (const [id, item] of Object.entries(items ?? {})) {
      if (!lineEls.has(id) || !item) continue;
      if (sameAnnotationItem(readerState.annotationItems[id], item)) continue;
      changed[id] = item;
      count += 1;
    }
    if (!count) return 0;
    Object.assign(readerState.annotationItems, changed);
    if (run) {
      for (const [id, item] of Object.entries(changed)) run.revealQueue.set(id, item);
      scheduleAnnotationReveal(run);
    } else applyAnnotations(lineEls, changed);
    syncAnnPresence(true);
    annotationsChanged();
    return count;
  }

  /** 将屏幕标注精确对齐到一份完整目标集合(用于 done / idle / 取消恢复) */
  function syncRenderedAnnotations(lineEls, items) {
    const target = items && typeof items === "object" ? items : {};
    // 数据可能已领先 DOM 一帧。终态以服务端集合为准，尚未绘制的行也要补齐。
    const run = readerState.annotationRun;
    const queued = run?.revealQueue;
    for (const [id, lineEl] of lineEls.entries()) {
      if (Object.hasOwn(target, id)) continue;
      if (!lineEl.classList.contains("has-ann") && !lineEl.nextElementSibling?.classList.contains("ann-bar")) continue;
      lineEl.classList.remove("has-ann");
      clearLineToggle(lineEl);
      const bar = lineEl.nextElementSibling;
      if (bar && bar.classList.contains("ann-bar")) bar.remove();
    }
    const changed = {};
    for (const [id, item] of Object.entries(target)) {
      if (!lineEls.has(id)) continue;
      if (!queued?.has(id) && sameAnnotationItem(readerState.annotationItems[id], item)) continue;
      changed[id] = item;
    }
    cancelAnnotationReveal(run);
    readerState.annotationItems = { ...target };
    if (Object.keys(changed).length) applyAnnotations(lineEls, changed);
    syncAnnPresence();
    refreshLinePlayer();
  }

  function restoreAnnotationSnapshot(state) {
    if (!isReaderCurrent(state.readerToken) || readerState.current?.doc.id !== state.scriptId || readerState.current?.lineEls !== state.lineEls) return;
    syncRenderedAnnotations(state.lineEls, state.previousItems);
    readerState.annStatus = state.previousStatus;
  }

  /** 暂停:请服务端停止后台任务。已标部分由服务端落盘,结果经流或状态同步送达 */
  async function pauseAnnotate() {
    const target = activeAnnotationTask();
    if (!target || target.awaitingIdentity || !target.canCancel || target.cancelRequested) return;
    target.cancelRequested = true;
    renderAnnButtons();
    try {
      const jobId = target.jobId;
      await api.cancelAnnotation(target.scriptId, jobId);
      if (target.jobId !== jobId) return;
      if (readerState.annotationReattach === target && isAnnotationReattachCurrent(target)) {
        if (target.timer) clearTimeout(target.timer);
        target.timer = 0;
        void syncAnnotationStatus(target, { trySse: false });
      }
    } catch (err) {
      if (activeAnnotationTask() !== target || !target.cancelRequested) return;
      target.cancelRequested = false;
      renderAnnButtons();
      // 404:任务刚好已经结束,流里或下一次同步会拿到最终结果
      if (err instanceof HttpError && [404, 409].includes(err.status)) {
        if (readerState.annotationReattach === target) void syncAnnotationStatus(target, { trySse: false });
        else resumeAnnotationWatch({ force: true });
      } else {
        showStatus(`暂停失败:${err.message}`, true);
      }
    }
  }

  function cancelAnnotationReveal(run) {
    if (!run) return;
    if (run.revealFrame) cancelAnimationFrame(run.revealFrame);
    run.revealFrame = 0;
    run.revealQueue.clear();
  }

  // SSE 消费不等待动画。每帧按时间预算分批插入，连续更新同一行只绘制最新值。
  function scheduleAnnotationReveal(run) {
    if (run.revealFrame) return;
    run.revealFrame = requestAnimationFrame(() => {
      run.revealFrame = 0;
      if (!isAnnotationRunCurrent(run) || run.terminal !== "pending") return;
      renderLiveProgress(run);
      // 保留少量逐句到达时的展示节奏，积压或终态不等动画。
      const now = performance.now();
      const paced = run.revealQueue.size <= 3;
      if (paced && run.revealQueue.size && now - run.lastRevealAt < 40) {
        scheduleAnnotationReveal(run);
        return;
      }
      const deadline = now + 6;
      const entries = run.revealQueue.entries();
      while (run.revealQueue.size) {
        const batch = {};
        const batchSize = paced ? 1 : 12;
        for (let i = 0; i < batchSize && run.revealQueue.size; i++) {
          const [id, item] = entries.next().value;
          run.revealQueue.delete(id);
          batch[id] = item;
        }
        applyAnnotations(run.lineEls, batch);
        run.lastRevealAt = now;
        if (paced || performance.now() >= deadline) break;
      }
      refreshLinePlayer();
      if (run.revealQueue.size) scheduleAnnotationReveal(run);
    });
  }

  function annotationStart(value) {
    return typeof value === "number" ? value : Date.parse(value);
  }

  function jobChanged(state, snapshot) {
    if (snapshot.jobId && (state.jobId || state.mode !== "start")) return snapshot.jobId !== state.jobId;
    // 老服务端没有 jobId，尽量用开始时间区分两轮任务。
    const start = annotationStart(snapshot.startedAt);
    return state.mode !== "start" && Number.isFinite(start) && start !== state.startedAt;
  }

  async function annotate(force, hint, { mode = "start", running = null, attempt = 0 } = {}) {
    if (readerState.current?.demo) return;
    if (!readerState.current || readerState.annotationRun || readerState.annStatus === "loading" || readerState.annStatus === "error") return;
    const controller = new AbortController();
    const isForce = running ? Boolean(running.force) : Boolean(force);
    const parsedStart = annotationStart(running?.startedAt);
    const startedAt = Number.isFinite(parsedStart) ? parsedStart : Date.now();
    const initialProgress = running?.progress ? { ...running.progress } : null;
    const run = {
      readerToken: readerState.current.readerToken,
      scriptId: readerState.current.doc.id,
      lineEls: readerState.current.lineEls,
      controller,
      unregister: null,
      runId: ++readerState.annotationRunSeq,
      mode,
      jobId: running?.jobId,
      awaitingIdentity: !running,
      attempt,
      force: isForce,
      canCancel: running ? running.canCancel !== false : true,
      previousStatus: running?.originalStatus ?? readerState.annStatus,
      previousItems: running?.originalItems ? { ...running.originalItems } : { ...readerState.annotationItems },
      clearedForForce: Boolean(running?.clearedForForce),
      receivedItem: Boolean(running?.receivedItem),
      startedAt,
      lastProgress: initialProgress,
      waiting: mode === "watch" ? "" : "排队中",
      connectedAt: Date.now(),
      lastActivityAt: Date.now(),
      sawLiveEvent: false,
      progressedCount: 0,
      wakeReconnect: false,
      cancelRequested: false,
      terminal: "pending",
      progressTimer: null,
      revealQueue: new Map(),
      lastRevealAt: 0,
      revealFrame: 0,
    };
    run.unregister = readerScope.register(run.readerToken, controller);
    clearAnnotationReattach();
    readerState.annotationRun = run;
    if (readerState.annotationProgressHideTimer) clearTimeout(readerState.annotationProgressHideTimer);
    readerState.annotationProgressHideTimer = null;
    // 重新标注在首组未出前立即清空页面旧标注,旧版仍保存在 previousItems 供取消/失败回滚
    if (run.force && !run.clearedForForce) {
      clearAnnotationsForForce(run.lineEls);
      run.clearedForForce = true;
    }
    renderAnnButtons();
    const renderLive = () => {
      if (!isAnnotationRunCurrent(run)) return;
      renderLiveProgress(run);
    };
    const setCounter = (progress) => {
      if (progress && typeof progress === "object") {
        run.lastProgress = {
          ...run.lastProgress,
          ...progress,
        };
      }
      if (run.lastProgress?.total && run.lastProgress.done) run.waiting = "";
      else if (!run.waiting) {
        run.waiting = run.lastProgress?.chunk && run.lastProgress?.chunks
          ? `模型处理中 ${run.lastProgress.chunk}/${run.lastProgress.chunks} 组`
          : run.lastProgress?.total
            ? "模型处理中"
            : "后台标注中";
      }
      scheduleAnnotationReveal(run);
    };
    const setFinal = (text, toast = "") => {
      if (!isAnnotationRunCurrent(run)) return;
      run.lastProgress = null;
      run.waiting = "";
      setAnnProgress(text);
      setAnnMeter(null);
      if (toast) showStatus(toast);
    };
    run.progressTimer = setInterval(renderLive, 1000);
    if (mode === "watch") setCounter(running?.progress);
    else renderLive();
    if (mode === "start" && !readerState.backgroundHintShown) {
      readerState.backgroundHintShown = true;
      showStatus(ANNOTATION_BACKGROUND_NOTE);
    }

    const applyItems = (items) => {
      const added = applyIncrementalAnnotations(run.lineEls, items, run);
      if (added > 0) run.receivedItem = true;
      return added;
    };

    const onEvent = (event, data) => {
      if (!isAnnotationRunCurrent(run) || run.terminal !== "pending") return true;
      run.lastActivityAt = Date.now();
      if (event === "snapshot" && data && jobChanged(run, data)) {
        // GET 到接流之间服务端又换了任务。先丢弃旧运行态，再由最新 GET 同时提供快照与回滚基线。
        run.identityChanged = true;
        cancelAnnotationReveal(run);
        clearAnnotationsForForce(run.lineEls);
        run.terminal = "lost";
        return true;
      }
      if ((event === "ping" || event === "snapshot") && data?.jobId) run.jobId = data.jobId;
      if (run.awaitingIdentity) {
        run.awaitingIdentity = false;
        renderAnnButtons();
      }
      if (event === "snapshot") {
        if (!data || typeof data !== "object") return;
        if (data.hintApplied === false) showStatus("这本已有标注任务在进行，已接入当前进度。本次补充建议未应用。");
        if (!data.force && run.clearedForForce) {
          restoreAnnotationSnapshot(run);
          run.clearedForForce = false;
        }
        run.sawLiveEvent = true;
        run.canCancel = data.canCancel !== false;
        run.force = Boolean(data.force);
        if (data.startedAt) {
          const parsed = annotationStart(data.startedAt);
          if (Number.isFinite(parsed)) run.startedAt = parsed;
        }
        if (run.force && !run.clearedForForce) {
          clearAnnotationsForForce(run.lineEls);
          run.clearedForForce = true;
        }
        const prevDone = run.lastProgress?.done ?? 0;
        const added = applyItems(data.items);
        if (added > 0) run.progressedCount += added;
        else if (typeof data.progress?.done === "number" && data.progress.done > prevDone) {
          run.progressedCount += data.progress.done - prevDone;
        }
        run.waiting = "";
        setCounter(data.progress);
        renderAnnButtons();
      } else if (event === "progress") {
        if (!data || typeof data !== "object") return;
        run.sawLiveEvent = true;
        if (typeof data.done === "number" || typeof data.total === "number") {
          run.lastProgress = {
            ...run.lastProgress,
            done: typeof data.done === "number" ? data.done : (run.lastProgress?.done ?? 0),
            total: typeof data.total === "number" ? data.total : (run.lastProgress?.total ?? 0),
            ...(data.chunk !== undefined ? { chunk: data.chunk } : {}),
            ...(data.chunks !== undefined ? { chunks: data.chunks } : {}),
          };
        }
        if (!(run.lastProgress?.total && run.lastProgress.done)) {
          run.waiting = data.chunk && data.chunks ? `模型处理中 ${data.chunk}/${data.chunks} 组` : "模型处理中";
          renderLive();
        }
      } else if (event === "item") {
        if (!data?.id || !data?.item || !run.lineEls.has(data.id)) return;
        run.sawLiveEvent = true;
        if (run.force && !run.clearedForForce) {
          clearAnnotationsForForce(run.lineEls);
          run.clearedForForce = true;
        }
        const added = applyItems({ [data.id]: data.item });
        if (added > 0) run.progressedCount += added;
        setCounter({ done: data.done, total: data.total });
      } else if (event === "done") {
        const items = data?.doc?.items;
        if (!items || typeof items !== "object") throw new AnnotationServerError("标注结果格式无效");
        const hasApplicableItem = Object.keys(items).some((id) => run.lineEls.has(id));
        if (hasApplicableItem) run.receivedItem = true;
        syncRenderedAnnotations(run.lineEls, items);
        readerState.annStatus = data.doc.complete === false ? "partial" : "complete";
        run.terminal = "done";
        const skipped = data.doc.skipped?.length ? `,${data.doc.skipped.length} 行未生成` : "";
        if (data.preserved) setFinal("已保留原标注", "重新标注没能全部完成,已保留原标注");
        else setFinal(data.fromCache ? "已加载 ✓" : `完成 ✓${skipped}`);
        void shelf.refreshList();
      } else if (event === "cancelled") {
        run.terminal = "cancelled";
        if (run.force || !data?.saved) restoreAnnotationSnapshot(run);
        if (data?.saved && !run.force) {
          syncRenderedAnnotations(run.lineEls, readerState.annotationItems);
          readerState.annStatus = "partial";
        }
        setFinal("已暂停", data?.message ?? "");
      } else if (event === "idle") {
        run.terminal = "done";
        const doc = data?.doc;
        if (doc?.items && Object.keys(doc.items).length) {
          syncRenderedAnnotations(run.lineEls, doc.items);
          readerState.annStatus = doc.complete === false ? "partial" : "complete";
        } else {
          syncRenderedAnnotations(run.lineEls, {});
          readerState.annStatus = "none";
        }
        setFinal(readerState.annStatus === "complete" ? "已完成 ✓" : readerState.annStatus === "partial" ? "已暂停" : "");
        void shelf.refreshList();
      } else if (event === "error") {
        const error = new AnnotationServerError(data?.message ?? "标注失败");
        controller.abort();
        throw error;
      }
      return run.terminal !== "pending";
    };

    const onActivity = () => {
      run.lastActivityAt = Date.now();
    };

    try {
      if (mode === "watch") {
        await watchAnnotationSSE(run.scriptId, { signal: controller.signal, onEvent, onActivity });
      } else {
        await annotateSSE(run.scriptId, { force, hint, signal: controller.signal, onEvent, onActivity });
      }
      if (isAnnotationRunCurrent(run) && run.terminal === "pending") run.terminal = "lost";
    } catch (err) {
      if (!isAnnotationRunCurrent(run)) return;
      const temporary = mode === "watch" && err instanceof HttpError && err.status >= 500;
      if (err instanceof AnnotationServerError || (err instanceof HttpError && !temporary)) {
        if (run.force) restoreAnnotationSnapshot(run);
        else readerState.annStatus = run.receivedItem ? "partial" : run.previousStatus;
        run.terminal = "failed";
        setFinal("");
        showStatus(`标注失败:${err.message}`, true);
      } else if (run.wakeReconnect || !isAbortError(err)) {
        run.terminal = "lost";
      }
    } finally {
      clearInterval(run.progressTimer);
      // 异常断流或业务失败没有完整终态，保留已经收到的增量。
      if (isAnnotationRunCurrent(run) && run.revealQueue.size) {
        applyAnnotations(run.lineEls, Object.fromEntries(run.revealQueue));
        refreshLinePlayer();
      }
      cancelAnnotationReveal(run);
      run.unregister?.();
      if (!controller.signal.aborted) controller.abort();
      if (isAnnotationRunCurrent(run)) {
        readerState.annotationRun = null;
        if (run.terminal === "lost") {
          scheduleAnnotationReattach(run);
        } else {
          renderAnnButtons();
          scheduleHideAnnProgress(run.readerToken, run.runId);
          void refreshMe();
        }
        annotationsChanged();
      }
    }
  }

  function finishAnnotationFromPoll(state, ann) {
    const { readerToken, runId, cancelRequested, force } = state;
    clearAnnotationReattach();
    const items = ann?.items && typeof ann.items === "object" ? ann.items : {};
    if (Object.keys(items).length) {
      syncRenderedAnnotations(state.lineEls, items);
      readerState.annStatus = ann.complete === false ? "partial" : "complete";
    } else {
      syncRenderedAnnotations(state.lineEls, {});
      readerState.annStatus = "none";
    }
    setAnnMeter(null);
    if (cancelRequested) {
      setAnnProgress("已暂停");
      showStatus(force ? "已取消重新标注,旧标注保留" : "已暂停,可随时继续标注");
    } else {
      setAnnProgress(readerState.annStatus === "complete" ? "已完成 ✓" : readerState.annStatus === "partial" ? "已暂停" : "");
    }
    renderAnnButtons();
    scheduleHideAnnProgress(readerToken, runId);
    void shelf.refreshList();
    void refreshMe();
    annotationsChanged();
  }

  async function syncAnnotationStatus(state, { trySse = true } = {}) {
    if (!isAnnotationReattachCurrent(state) || readerState.annotationRun) return;
    if (state.syncController && !state.syncController.signal.aborted) state.syncController.abort();
    const controller = new AbortController();
    state.syncController = controller;
    const unregister = readerScope.register(state.readerToken, controller);
    try {
      const ann = await api.getAnnotations(state.scriptId, { signal: controller.signal });
      if (!isAnnotationReattachCurrent(state) || readerState.annotationRun || controller.signal.aborted) return;
      state.networkErrors = 0;
      state.pausedOffline = false;
      const running = ann?.running && typeof ann.running === "object" ? ann.running : null;
      if (!running) {
        finishAnnotationFromPoll(state, ann);
        return;
      }
      if (state.identityChanged || jobChanged(state, running)) {
        const persisted = ann.items ?? {};
        state.previousItems = { ...persisted };
        state.previousStatus = Object.keys(persisted).length ? (ann.complete === false ? "partial" : "complete") : "none";
        readerState.annStatus = state.previousStatus;
        state.runId = ++readerState.annotationRunSeq;
        state.identityChanged = false;
        state.cancelRequested = false;
        state.lastProgress = null;
        state.receivedItem = false;
        state.clearedForForce = Boolean(running.force);
        state.attempt = state.pollsSinceSse = 0;
        state.startedAt = Date.now();
        syncRenderedAnnotations(state.lineEls, running.force ? {} : persisted);
        state.jobId = running.jobId;
      }
      state.jobId = running.jobId ?? state.jobId;
      state.force = Boolean(running.force);
      state.canCancel = running.canCancel !== false;
      if (running.startedAt) {
        const parsed = annotationStart(running.startedAt);
        if (Number.isFinite(parsed)) state.startedAt = parsed;
      }
      if (running.progress) state.lastProgress = { ...running.progress };
      state.waiting = "";
      if (state.force && !state.clearedForForce) {
        clearAnnotationsForForce(state.lineEls);
        state.clearedForForce = true;
      }
      if (running.items && typeof running.items === "object") {
        if (applyIncrementalAnnotations(state.lineEls, running.items) > 0) state.receivedItem = true;
      }
      const shouldTrySse = trySse && !state.cancelRequested &&
        (state.attempt < 2 || state.pollsSinceSse >= ANNOTATION_POLL_BEFORE_SSE_RETRY);
      if (shouldTrySse) {
        const nextRunning = {
          jobId: state.jobId,
          startedAt: state.startedAt,
          force: state.force,
          canCancel: state.canCancel,
          progress: state.lastProgress,
          originalStatus: state.previousStatus,
          originalItems: state.previousItems,
          clearedForForce: state.clearedForForce,
          receivedItem: state.receivedItem,
        };
        const nextAttempt = state.attempt;
        clearAnnotationReattach();
        void annotate(false, undefined, { mode: "watch", running: nextRunning, attempt: nextAttempt });
        return;
      }
      state.polling = true;
      state.pollsSinceSse += 1;
      if (!state.progressTimer) {
        state.progressTimer = setInterval(() => {
          if (isAnnotationReattachCurrent(state)) renderLiveProgress(state);
        }, 1000);
      }
      renderLiveProgress(state);
      renderAnnButtons();
      state.timer = setTimeout(() => {
        if (isAnnotationReattachCurrent(state)) void syncAnnotationStatus(state, { trySse: !state.cancelRequested });
      }, state.cancelRequested ? 350 : ANNOTATION_POLL_INTERVAL_MS);
    } catch (err) {
      if (!isAnnotationReattachCurrent(state) || controller.signal.aborted) return;
      if (isMissingError(err)) {
        finishAnnotationFromPoll(state, null);
        return;
      }
      state.polling = false;
      if (state.progressTimer) {
        clearInterval(state.progressTimer);
        state.progressTimer = null;
      }
      state.networkErrors += 1;
      const delayMs = ANNOTATION_REATTACH_DELAYS_MS[state.networkErrors - 1];
      setAnnMeter(null);
      if (delayMs === undefined) {
        state.pausedOffline = true;
        annotationsChanged({ offline: true });
        renderAnnButtons();
        setAnnProgress("连接中断");
        showStatus("暂时无法连接标注服务，网络恢复后会自动重连。", true);
        return;
      }
      renderAnnButtons();
      renderReconnectingProgress(state, "连接中断,正在重新接回后台标注");
      state.timer = setTimeout(() => {
        if (isAnnotationReattachCurrent(state)) void syncAnnotationStatus(state);
      }, delayMs);
    } finally {
      unregister();
      if (state.syncController === controller) state.syncController = null;
    }
  }

  function scheduleAnnotationReattach(run) {
    clearAnnotationReattach();
    const healthy = run.sawLiveEvent && (
      Date.now() - run.connectedAt >= ANNOTATION_SSE_HEALTHY_MS ||
      run.progressedCount > 0
    );
    const nextAttempt = healthy ? 0 : run.attempt + 1;
    const state = {
      scriptId: run.scriptId,
      readerToken: run.readerToken,
      lineEls: run.lineEls,
      runId: run.runId,
      jobId: run.jobId,
      identityChanged: run.identityChanged,
      force: run.force,
      canCancel: run.canCancel,
      previousStatus: run.previousStatus,
      previousItems: run.previousItems,
      clearedForForce: run.clearedForForce,
      receivedItem: run.receivedItem,
      startedAt: run.startedAt,
      lastProgress: run.lastProgress,
      waiting: "",
      attempt: nextAttempt,
      pollsSinceSse: 0,
      networkErrors: 0,
      polling: false,
      pausedOffline: false,
      cancelRequested: false,
      timer: 0,
      progressTimer: null,
      syncController: null,
    };
    readerState.annotationReattach = state;
    if (run.identityChanged) {
      state.previousItems = {};
      state.previousStatus = "none";
      state.receivedItem = state.clearedForForce = false;
      state.lastProgress = null;
      readerState.annStatus = "none";
      renderAnnButtons();
      renderReconnectingProgress(state, "正在同步新任务");
      void syncAnnotationStatus(state);
      return;
    }
    // force 重标在磁盘上没有 partial checkpoint,断连期间不误切为「继续标注」
    readerState.annStatus = run.force ? run.previousStatus : (run.receivedItem ? "partial" : run.previousStatus);
    renderAnnButtons();
    const delayMs = ANNOTATION_REATTACH_DELAYS_MS[Math.min(nextAttempt, ANNOTATION_REATTACH_DELAYS_MS.length - 1)];
    // 连续断连/首帧超时(如代理缓冲 SSE):立即走普通 JSON 接口同步最新进度与已标条目,再决定继续轮询或重连 SSE
    renderReconnectingProgress(state, "连接中断,正在同步后台标注进度");
    state.timer = setTimeout(() => {
      if (isAnnotationReattachCurrent(state)) void syncAnnotationStatus(state);
    }, Math.min(delayMs, 2000));
  }

  function resumeAnnotationWatch({ force = false } = {}) {
    if (!readerState.current) return;
    const reattach = readerState.annotationReattach;
    if (reattach && isAnnotationReattachCurrent(reattach)) {
      if (reattach.timer) {
        clearTimeout(reattach.timer);
        reattach.timer = 0;
      }
      reattach.pausedOffline = false;
      reattach.networkErrors = 0;
      reattach.attempt = 0;
      reattach.pollsSinceSse = 0;
      renderAnnButtons();
      void syncAnnotationStatus(reattach, { trySse: true });
      return;
    }
    const run = readerState.annotationRun;
    if (run && isAnnotationRunCurrent(run) && run.terminal === "pending") {
      if (force || Date.now() - run.lastActivityAt >= ANNOTATION_SSE_STALE_ON_WAKE_MS) {
        run.wakeReconnect = true;
        run.controller.abort();
      }
    }
  }

  /* ── 示范朗读 & BGM ── */
  // 与服务端 performanceText 一致。有些原站的舞台提示只标了样式，没有括号。
  function playbackText(p) {
    let out = "";
    let last = 0;
    for (const { start, end, kind } of p.inlineCues) {
      if (kind === "emphasis" || !Number.isInteger(start) || !Number.isInteger(end) ||
        start < last || end <= start || end > p.text.length) continue;
      const piece = p.text.slice(start, end);
      out += p.text.slice(last, start);
      // 只标记括号内部、整段有括号、文字夹着括号，三种写法均可。音效不触发演员的发声动作。
      if (kind === "sound") out += " ";
      else if (/[(（【[]/u.test(p.text[start - 1] ?? "") && /[)）】\]]/u.test(p.text[end] ?? "")) out += piece;
      else if (/^[(（【[][^()（）【】[\]]*[)）】\]]$/u.test(piece)) out += piece;
      else out += piece.split(/[()（）【】[\]]+/u).filter(Boolean).map(part => "（" + part + "）").join("");
      last = end;
    }
    return out + p.text.slice(last);
  }

  function indexPlayableLines({ doc, ttsLines, ttsIndexByPid }) {
    let between = false;
    for (const p of doc.paragraphs) {
      const text = p.inlineCues?.length ? playbackText(p) : p.text;
      if (p.type === "dialogue" && !p.voiceEffect && p.role && isSpeakable(text)) {
        ttsIndexByPid.set(p.id, ttsLines.length);
        ttsLines.push({ pid: p.id, index: p.index, role: p.role, text, beat: between && ttsLines.length > 0 });
        between = false;
      } else if (p.type !== "cast") between = true;
    }
  }

  function lineContext() {
    const cur = readerState.current;
    const { doc, lineEls } = cur;
    return {
      scriptId: doc.id,
      title: doc.title,
      lines: cur.ttsLines,
      ttsIndexByPid: cur.ttsIndexByPid,
      lineEl: (id) => lineEls.get(id),
      myRoles: () => cur.roles,
      entryOf: (pid) => readerState.annotationItems[pid]?.entry ?? null,
      annotationOf: (pid) => readerState.annotationItems[pid] ?? null,
      awaitsAnnotation: (pid) => annotationLive(doc.id) && !readerState.annotationItems[pid],
      voiceFor: (role) => cur.voices[role] ?? "",
      speedFor: (role) => cur.speeds[role] ?? 1,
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

  let dismissBgmStatus = null;
  async function triggerBgmPill(pill) {
    if (!readerState.current || !bgmPlayer.hasTracks()) return;
    const { readerToken, doc: { id } } = readerState.current;
    const current = () => isReaderCurrent(readerToken) && readerState.current.doc.id === id;
    const text = pill.dataset.bgmText || "";
    const result = await bgmPlayer.playByCue(text);
    if (!current()) return;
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
      dismissBgmStatus = showStatus("BGM 播放失败，地址可能已过期", {
        sticky: true,
        action: { label: "刷新列表", run: () => { if (current()) bgmPlayer.refresh(id); } },
      });
    }
  }

  async function openVoices(focusRole = null) {
    if (!readerState.current) return;
    const { doc, readerToken } = readerState.current;
    const counts = new Map();
    for (const line of readerState.current.ttsLines) counts.set(line.role, (counts.get(line.role) ?? 0) + 1);
    if (!counts.size) return showStatus("这本没有可以朗读的台词", true);
    const roles = doc.roles
      .filter((role) => counts.has(role.name))
      .map((role) => ({ name: role.name, color: roleColor(role.colorIndex), lines: counts.get(role.name) }));
    for (const [name, lines] of counts) {
      if (!roles.some((role) => role.name === name)) roles.push({ name, color: "var(--muted)", lines });
    }
    const { openVoiceDialog } = await loadVoices();
    if (isReaderCurrent(readerToken)) await openVoiceDialog({
      scriptId: doc.id, roles, myRoles: currentRoles(), focusRole, onChange: refreshPreferences,
      cast: doc.paragraphs.filter(p => p.type === "cast"), lines: readerState.current.ttsLines,
    });
  }

  function playLine(pid) {
    if (readerState.current?.demo) return showStatus("示范本仅供操作引导，完成引导后可在剧本中使用朗读");
    if (readerState.current) toggleLine(lineContext(), pid);
  }

  function playFromHere() {
    if (readerState.current?.demo) return showStatus("示范本仅供操作引导，完成引导后可在剧本中使用朗读");
    if (!readerState.current) return;
    const lines = readerState.current.ttsLines;
    if (!lines.length) return showStatus("这本没有可以朗读的台词", true);
    const index = Number(topBlock()?.dataset.paragraphIndex ?? Infinity);
    const start = lines[lowerBound(lines, line => line.index >= index)];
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
      async onSubmit(value, { signal }) {
        if (appState.isAdminUser) {
          const { note: _note, ...tags } = value;
          const res = await api.setScriptTags(id, tags, { signal });
          if (!isReaderCurrent(readerToken)) return;
          doc.tags = res.tags;
          const shelfItem = shelf.findItem(id);
          if (shelfItem) shelfItem.tags = res.tags;
          showStatus("标签已保存");
          return res;
        }
        const res = await api.suggestTags(id, value, { signal });
        if (!isReaderCurrent(readerToken)) return;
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
      }).catch(() => showStatus("目录加载失败，请重试", true));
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
      if (activeAnnotationTask()) void pauseAnnotate();
      else if (readerState.annotationReattach?.pausedOffline && isAnnotationReattachCurrent(readerState.annotationReattach)) {
        resumeAnnotationWatch({ force: true });
      } else if (readerState.annStatus === "error" && readerState.current) void retryLoadAnnotations();
      else annotate(false).catch((error) => showStatus(error.message, true)); // 未标→生成;部分→继续(续标)
    });
    bindPopover("btn-display", "display-panel");
    bindPopover("btn-more", "more-menu");
    // 打开「更多」菜单时悄悄预热导出模块,点「导出 / 打印」即刻弹出不等待
    $("btn-more")?.addEventListener("pointerdown", () => { void loadPrintExport().catch(() => {}); }, { once: true });
    menuAction("btn-outline", () => {
      const doc = readerState.current?.doc;
      return loadOutlineDialog().then(({ openOutlineDialog }) => {
        if (readerState.current?.doc === doc) openOutlineDialog(doc);
      });
    });
    menuAction("btn-review-menu", () => {
      analysis.openAnalysis();
      analysis.setAnalysisTab("review");
    });
    menuAction("btn-tts-here", playFromHere);
    menuAction("btn-tts-voices", () => openVoices());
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
      if (hint !== null && isReaderCurrent(readerToken)) await annotate(true, hint);
    });
    menuAction("btn-print", async () => {
      // 点击瞬间同步拍下数据与 DOM 快照,避免懒加载 print-export.js 期间切本导致目标漂移
      const session = getToken();
      const snap = {
        doc: readerState.current?.doc,
        analysis: analysis.result ?? null,
        annotations: { ...readerState.annotationItems },
        myRoles: readerState.current ? currentRoles() : [],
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
    menuAction("btn-tags", editCurrentTags);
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
      if (!expanded) measureDescription();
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
    window.addEventListener("online", () => {
      if (currentView() === "reader") resumeAnnotationWatch();
    });
    window.addEventListener("resize", scheduleReadMeter);
    window.addEventListener("resize", measureDescription);
    if (typeof ResizeObserver === "function") new ResizeObserver(measureDescription).observe($("reader-desc"));
    document.fonts?.ready.then(measureDescription).catch(() => {});
    document.fonts?.addEventListener("loadingdone", measureDescription);
    window.addEventListener("storage", event => {
      if (!event.key || /(?:myRoles|voices|voiceSpeeds)\./.test(event.key)) refreshPreferences();
    });
    window.addEventListener("scroll", () => {
      if (currentView() !== "reader") return;
      scheduleReadMeter();
      scheduleSavePos();
      if (document.body.classList.contains("has-mine")) {
        updateNextMine();
        if (readerState.current?.mineCursor != null) {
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
    onResumeVisibility() {
      resumeAnnotationWatch();
    },
    enterDemoReader,
    exitDemoReader,
    applyDemoAnnotations,
    clearDemoAnnotations,
    closeDemoPanels,
    handleGlobalKey,
  };
}
