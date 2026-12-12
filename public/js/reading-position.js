/**
 * 阅读位置、即时续读、从头读与布局锚点保护：
 * - 续读仅依赖正文 DOM，不再等待标注或分析请求完成。
 * - 迟到的标注、字体或布局变化通过 preserveAnchor() 补偿视口偏移，不改变用户正在读的段落，也不触发多余进度写回。
 * - 「从头读」监听真实用户输入打断与 scrollend，不再靠固定 1200ms 吞掉主动滚动。
 * - flush() 仅在用户确实移动后采样 DOM；未完成续读或未移动时只调用 retryUnconfirmedProgress() 补发原进度。
 */

function lowerBound(items, matches) {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (matches(items[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

const USER_INTERRUPT_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"];

export function createReadingPosition({
  $,
  appState,
  readerState,
  isReaderCurrent,
  currentView,
  getToken,
  shelf,
  showStatus,
  prefersReducedMotion,
}) {
  // 阅读线比跳转落点(scroll-margin-top = 顶栏 + 14px)略低:跳过去的那段算「正在读」,反复打开不会往前漂
  const readingLineY = () => $("reader-bar").getBoundingClientRect().bottom + 18;

  const scrollMarginTopOf = (el) => {
    const margin = parseFloat(getComputedStyle(el).scrollMarginTop);
    return Number.isFinite(margin) && margin > 0 ? margin : ($("reader-bar").getBoundingClientRect().bottom + 14);
  };

  /** 视口顶部(顶栏下沿)正在读的段落 */
  function topBlock() {
    const cur = readerState.current;
    if (!cur) return null;
    const { blocks, folded } = cur;
    const y = readingLineY();
    const below = (el) => el.getBoundingClientRect().bottom > y;
    const block = blocks[lowerBound(blocks, below)]?.firstElementChild;
    const group = folded.get(block);
    if (!group) return block ?? null;
    return block.open ? group[lowerBound(group, below)] ?? group.at(-1) : group[0];
  }

  function ensureCtrl(cur) {
    if (!cur.posCtrl) {
      cur.posCtrl = {
        state: "reading", // restoring | reading | resetting | settled-top | leaving
        anchorEl: null,
        anchorTarget: null, // "scrollMargin" | number | null
        userScrolled: false,
        scrollDirty: false,
        programmaticY: null,
        programmaticUntil: 0,
        restoreAbort: null,
        resetAbort: null,
        anchorAbort: null,
        resetTimer: 0,
        lastResetY: 0,
      };
    }
    return cur.posCtrl;
  }

  function runProgrammaticScroll(cur, fn) {
    const ctrl = ensureCtrl(cur);
    fn();
    const y = scrollY;
    cur.lastY = y;
    ctrl.programmaticY = y;
    ctrl.programmaticUntil = performance.now() + 220;
  }

  function isProgrammaticScrollEvent(cur) {
    const ctrl = cur.posCtrl;
    if (!ctrl || ctrl.programmaticY === null) return false;
    return Math.abs(scrollY - ctrl.programmaticY) <= 2 && performance.now() <= ctrl.programmaticUntil;
  }

  function abortRestore(ctrl) {
    ctrl.restoreAbort?.abort();
    ctrl.restoreAbort = null;
  }

  function abortAnchorSettle(ctrl) {
    ctrl.anchorAbort?.abort();
    ctrl.anchorAbort = null;
  }

  function abortReset(ctrl) {
    ctrl.resetAbort?.abort();
    ctrl.resetAbort = null;
    if (ctrl.resetTimer) {
      clearTimeout(ctrl.resetTimer);
      ctrl.resetTimer = 0;
    }
  }

  function disposeDocument(cur = readerState.current) {
    clearTimeout(readerState.posSaveTimer);
    readerState.posSaveTimer = null;
    if (!cur?.posCtrl) return;
    const ctrl = cur.posCtrl;
    abortRestore(ctrl);
    abortAnchorSettle(ctrl);
    abortReset(ctrl);
    ctrl.anchorEl = null;
    ctrl.anchorTarget = null;
    ctrl.state = "leaving";
  }

  function scheduleSave() {
    if (!readerState.current || readerState.current.demo) return;
    clearTimeout(readerState.posSaveTimer);
    readerState.posSaveTimer = setTimeout(() => flush(), 500);
  }

  function onScroll() {
    const cur = readerState.current;
    if (!cur || cur.demo || currentView() !== "reader") return;
    const ctrl = ensureCtrl(cur);
    if (isProgrammaticScrollEvent(cur)) return;

    // 续读定位或迟到标注锚点稳定期间，content-visibility 与浏览器滚动锚定会产生非用户 scroll 事件；
    // 真实用户打断已由 USER_INTERRUPT_EVENTS 实时接管，此处不要误判为用户滚动。
    if (ctrl.state === "restoring" || ctrl.anchorAbort) {
      cur.lastY = scrollY;
      return;
    }

    if (ctrl.state === "resetting") {
      if (scrollY <= 4) {
        abortReset(ctrl);
        ctrl.state = "settled-top";
        cur.lastY = scrollY;
        ctrl.programmaticY = scrollY;
        return;
      }
      if (scrollY > ctrl.lastResetY + 6) {
        abortReset(ctrl);
        ctrl.state = "reading";
        ctrl.userScrolled = true;
        ctrl.scrollDirty = true;
        scheduleSave();
        return;
      }
      ctrl.lastResetY = scrollY;
      return;
    }

    if (ctrl.state === "settled-top" && scrollY <= 4) {
      cur.lastY = scrollY;
      return;
    }

    if (Math.abs(scrollY - (cur.lastY ?? 0)) <= 1) return;
    // 字体加载或 content-visibility 测量触发浏览器滚动锚定时，scrollY 会变化但续读锚点在视口内纹丝不动；
    // 此时仅同步 cur.lastY，避免把浏览器自动锚定误判为用户滚动并写回进度。
    if (!ctrl.userScrolled && ctrl.anchorEl?.isConnected) {
      const want = ctrl.anchorTarget === "scrollMargin" ? scrollMarginTopOf(ctrl.anchorEl) : ctrl.anchorTarget;
      if (want !== null && Math.abs(ctrl.anchorEl.getBoundingClientRect().top - want) <= 6) {
        cur.lastY = scrollY;
        return;
      }
    }
    abortAnchorSettle(ctrl);
    ctrl.state = "reading";
    ctrl.userScrolled = true;
    ctrl.scrollDirty = true;
    ctrl.anchorEl = null;
    ctrl.anchorTarget = null;
    scheduleSave();
  }

  function flush({ keepalive = false, forceSample = false } = {}) {
    clearTimeout(readerState.posSaveTimer);
    readerState.posSaveTimer = null;
    const cur = readerState.current;
    if (!appState.readerUnlocked || !getToken() || !cur || currentView() !== "reader") return;
    if (cur.demo) return;
    const ctrl = ensureCtrl(cur);
    const id = cur.doc.id;

    if (ctrl.state === "resetting") {
      if (scrollY <= 4) {
        abortReset(ctrl);
        ctrl.state = "settled-top";
        cur.lastY = scrollY;
      }
      shelf.retryUnconfirmedProgress?.(id, { keepalive });
      return;
    }

    if (ctrl.state === "restoring" || ctrl.state === "settled-top" || (!forceSample && (!ctrl.userScrolled || (!ctrl.scrollDirty && scrollY === (cur.lastY ?? 0))))) {
      // 未完成续读或本次打开尚未发生未采样的真实滚动：只补发已有未确认进度，绝不重采当前 DOM 位置。
      shelf.retryUnconfirmedProgress?.(id, { keepalive });
      return;
    }

    const block = topBlock();
    const index = block?.dataset.paragraphIndex ?? cur.doc.paragraphs.at(-1)?.index;
    const max = document.documentElement.scrollHeight - innerHeight;
    const percent = max > 0 ? Math.round(Math.min(1, Math.max(0, scrollY / max)) * 100) : 0;
    const nextPos = { i: Math.max(0, Math.floor(Number(index ?? 0) || 0)), p: percent };
    cur.lastY = scrollY;
    ctrl.scrollDirty = false;
    const previous = cur.savedPos;
    // 字体、离屏布局落地可能只改变取整后的百分比，避免把续读校正当成一次新阅读。
    if (!forceSample && previous?.i === nextPos.i && (previous.p === percent ||
      (cur.restoredPos === previous && Math.abs(previous.p - percent) <= 1))) {
      shelf.retryUnconfirmedProgress?.(id, { keepalive });
      return;
    }
    cur.savedPos = nextPos;
    shelf.saveCloudProgress(id, nextPos, { keepalive });
  }

  function resetToTop(id, readerToken) {
    if (!isReaderCurrent(readerToken)) return;
    const cur = readerState.current;
    const ctrl = ensureCtrl(cur);
    abortRestore(ctrl);
    abortAnchorSettle(ctrl);
    abortReset(ctrl);
    clearTimeout(readerState.posSaveTimer);
    readerState.posSaveTimer = null;

    ctrl.anchorEl = null;
    ctrl.anchorTarget = null;
    ctrl.userScrolled = false;
    ctrl.scrollDirty = false;
    ctrl.lastResetY = scrollY;
    cur.savedPos = { i: 0, p: 0 };
    cur.restoredPos = null;
    cur.lastY = 0;
    shelf.saveCloudProgress(id, { i: 0, p: 0 });

    const behavior = prefersReducedMotion() ? "auto" : "smooth";
    if (behavior === "auto" || scrollY <= 4) {
      ctrl.state = "settled-top";
      runProgrammaticScroll(cur, () => scrollTo(0, 0));
      return;
    }

    ctrl.state = "resetting";
    const intent = new AbortController();
    ctrl.resetAbort = intent;
    const interrupt = () => {
      if (readerState.current !== cur || ctrl.state !== "resetting") return;
      abortReset(ctrl);
      ctrl.state = "reading";
    };
    for (const event of USER_INTERRUPT_EVENTS) {
      window.addEventListener(event, interrupt, { once: true, passive: true, signal: intent.signal });
    }
    window.addEventListener("scrollend", () => {
      if (readerState.current !== cur || ctrl.state !== "resetting") return;
      abortReset(ctrl);
      if (scrollY <= 4) {
        ctrl.state = "settled-top";
        cur.lastY = scrollY;
        ctrl.programmaticY = scrollY;
      } else {
        ctrl.state = "reading";
        ctrl.userScrolled = true;
      }
    }, { once: true, passive: true, signal: intent.signal });

    scrollTo({ top: 0, behavior: "smooth" });
    ctrl.resetTimer = setTimeout(() => {
      if (readerState.current !== cur || ctrl.state !== "resetting") return;
      abortReset(ctrl);
      if (scrollY <= 4) {
        ctrl.state = "settled-top";
        cur.lastY = scrollY;
        ctrl.programmaticY = scrollY;
      } else {
        ctrl.state = "reading";
      }
    }, 1200);
  }

  function settleAnchor(cur, readerToken, anchorEl, targetTop) {
    const ctrl = ensureCtrl(cur);
    abortAnchorSettle(ctrl);
    const intent = new AbortController();
    ctrl.anchorAbort = intent;
    const interrupt = () => {
      abortAnchorSettle(ctrl);
      if (readerState.current === cur) {
        ctrl.anchorEl = null;
        ctrl.anchorTarget = null;
      }
    };
    for (const event of USER_INTERRUPT_EVENTS) {
      window.addEventListener(event, interrupt, { once: true, passive: true, signal: intent.signal });
    }
    let stableFrames = 0;
    const deadline = performance.now() + 300;
    function tick() {
      if (intent.signal.aborted || ctrl.anchorAbort !== intent) return;
      if (!isReaderCurrent(readerToken) || readerState.current !== cur || !anchorEl.isConnected || ctrl.state !== "reading") {
        abortAnchorSettle(ctrl);
        return;
      }
      const want = targetTop === "scrollMargin" ? scrollMarginTopOf(anchorEl) : targetTop;
      const delta = anchorEl.getBoundingClientRect().top - want;
      if (Math.abs(delta) > 1) {
        runProgrammaticScroll(cur, () => scrollBy(0, delta));
        stableFrames = 0;
      } else {
        stableFrames += 1;
      }
      if (stableFrames < 3 && performance.now() < deadline) {
        requestAnimationFrame(tick);
      } else {
        abortAnchorSettle(ctrl);
      }
    }
    requestAnimationFrame(tick);
  }

  /**
   * 包裹迟到标注或布局变更：保持当前正在读的段落视口偏移不变，不跳回旧位置，不触发多余进度写入。
   */
  function preserveAnchor(mutate, { settle = true } = {}) {
    const cur = readerState.current;
    if (!cur || cur.demo || currentView() !== "reader") {
      return mutate();
    }
    const ctrl = ensureCtrl(cur);
    const readerToken = cur.readerToken;

    if (ctrl.state === "settled-top" || ctrl.state === "resetting") {
      const beforeY = scrollY;
      const result = mutate();
      if (ctrl.state === "settled-top") {
        if (scrollY !== 0) runProgrammaticScroll(cur, () => scrollTo(0, 0));
      } else if (ctrl.state === "resetting") {
        if (scrollY !== beforeY) {
          ctrl.lastResetY = scrollY;
          runProgrammaticScroll(cur, () => scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" }));
        }
      }
      return result;
    }

    if (ctrl.state === "restoring") {
      const beforeY = scrollY;
      const result = mutate();
      if (ctrl.anchorEl?.isConnected) {
        runProgrammaticScroll(cur, () => ctrl.anchorEl.scrollIntoView({ block: "start" }));
      } else if (scrollY !== beforeY) {
        cur.lastY = scrollY;
        ctrl.programmaticY = scrollY;
        ctrl.programmaticUntil = performance.now() + 250;
      }
      return result;
    }

    if (scrollY <= 4 && !ctrl.anchorEl) {
      const result = mutate();
      if (scrollY !== 0) runProgrammaticScroll(cur, () => scrollTo(0, 0));
      return result;
    }

    let anchorEl = null;
    let anchorTarget = null;
    if (!ctrl.userScrolled && ctrl.anchorEl?.isConnected) {
      anchorEl = ctrl.anchorEl;
      anchorTarget = ctrl.anchorTarget ?? "scrollMargin";
    } else {
      anchorEl = topBlock();
      anchorTarget = anchorEl ? anchorEl.getBoundingClientRect().top : null;
    }

    const beforeY = scrollY;
    const result = mutate();
    if (anchorEl?.isConnected && anchorTarget !== null) {
      const want = anchorTarget === "scrollMargin" ? scrollMarginTopOf(anchorEl) : anchorTarget;
      const delta = anchorEl.getBoundingClientRect().top - want;
      if (Math.abs(delta) > 0.5) {
        runProgrammaticScroll(cur, () => scrollBy(0, delta));
      } else if (scrollY !== beforeY) {
        cur.lastY = scrollY;
        ctrl.programmaticY = scrollY;
        ctrl.programmaticUntil = performance.now() + 250;
      }
      if (settle) settleAnchor(cur, readerToken, anchorEl, anchorTarget);
    }
    return result;
  }

  function restore(id, readerToken, initialPos = null) {
    const cur = readerState.current;
    if (!cur || !isReaderCurrent(readerToken)) return;
    const ctrl = ensureCtrl(cur);
    const pos = initialPos ?? shelf.readPosOf(id);
    // 用户已经自己往下翻了就不打扰
    if (!pos || pos.p < 3 || pos.p >= 97 || scrollY > 40) {
      ctrl.state = "reading";
      return;
    }
    const { paragraphs, folded } = cur;
    let target = paragraphs.get(pos.i);
    if (!target) {
      ctrl.state = "reading";
      return;
    }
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

    abortRestore(ctrl);
    abortAnchorSettle(ctrl);
    ctrl.state = "restoring";
    ctrl.userScrolled = false;
    ctrl.scrollDirty = false;
    ctrl.anchorEl = repair ? null : target;
    ctrl.anchorTarget = repair ? null : "scrollMargin";

    // content-visibility 会分几帧测量离屏段落。先粗定位，等页面高度稳定再校正一次。
    const intent = new AbortController();
    ctrl.restoreAbort = intent;
    const interrupt = () => {
      abortRestore(ctrl);
      if (readerState.current === cur && ctrl.state === "restoring") {
        ctrl.state = "reading";
        ctrl.anchorEl = null;
        ctrl.anchorTarget = null;
      }
    };
    for (const event of USER_INTERRUPT_EVENTS) {
      window.addEventListener(event, interrupt, { once: true, passive: true, signal: intent.signal });
    }
    runProgrammaticScroll(cur, align);
    let lastHeight = maxScroll();
    let stableFrames = 0;
    const deadline = performance.now() + 350;
    function settleLayout() {
      if (intent.signal.aborted || !isReaderCurrent(readerToken) || readerState.current !== cur) {
        abortRestore(ctrl);
        return;
      }
      const height = maxScroll();
      stableFrames = height === lastHeight && document.fonts?.status !== "loading" ? stableFrames + 1 : 0;
      lastHeight = height;
      if (stableFrames < 3 && performance.now() < deadline) {
        requestAnimationFrame(settleLayout);
        return;
      }
      abortRestore(ctrl);
      runProgrammaticScroll(cur, align);
      ctrl.state = "reading";
      if (repair) {
        cur.lastY = -1;
        flush({ forceSample: true });
      } else {
        cur.lastY = scrollY;
        cur.restoredPos = cur.savedPos;
        if (document.fonts?.status === "loading" && ctrl.anchorEl) {
          document.fonts.ready.then(() => {
            if (!isReaderCurrent(readerToken) || readerState.current !== cur) return;
            if (ctrl.state === "reading" && !ctrl.userScrolled && ctrl.anchorEl?.isConnected) {
              preserveAnchor(() => {}, { settle: true });
            }
          }).catch(() => {});
        }
      }
      showStatus(`接着上次读到的位置(${pos.p}%)`, {
        action: {
          label: "从头读",
          run: () => resetToTop(id, readerToken),
        },
      });
    }
    requestAnimationFrame(settleLayout);
  }

  return {
    readingLineY,
    topBlock,
    scheduleSave,
    onScroll,
    flush,
    restore,
    resetToTop,
    preserveAnchor,
    disposeDocument,
  };
}
