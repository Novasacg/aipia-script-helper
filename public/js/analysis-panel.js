import { api } from "./api.js?v=44";
import { askConfirm, trapFocus } from "./dialog.js?v=6";
import { getAnalysisOpen, setAnalysisOpen } from "./settings.js?v=10";
import { roleColor } from "./roles.js?v=4";

// Reserve a downward drag before the browser decides to scroll. Once scrolled,
// the body pans natively in both directions and only the header can dismiss.
function bindSheetDrag(panel, dismiss) {
  const mobile = matchMedia("(max-width: 640px)");
  let drag = null;
  const syncScrollEdge = () => panel.classList.toggle("at-scroll-top", panel.scrollTop <= 0);
  function reset() {
    const id = drag?.id;
    drag = null;
    if (id != null && panel.hasPointerCapture(id)) panel.releasePointerCapture(id);
    panel.style.removeProperty("transition");
    panel.style.removeProperty("transform");
  }

  panel.addEventListener("scroll", syncScrollEdge, { passive: true });
  syncScrollEdge();
  window.addEventListener("resize", reset);
  panel.addEventListener("pointerdown", (event) => {
    if (!mobile.matches || !panel.hasAttribute("aria-modal") || !event.isPrimary || event.button !== 0) return;
    const header = event.target.closest("#analysis-heading, .bgm-head");
    const innerList = event.target.closest(".bgm-list");
    if (!header && (panel.scrollTop > 0 || (innerList && innerList.scrollTop > 0))) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, sampleY: event.clientY, sampleTime: event.timeStamp, speed: 0, active: false };
  });
  window.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) return;
    const dx = Math.abs(event.clientX - drag.x);
    const dy = event.clientY - drag.y;
    if (!drag.active) {
      if (Math.max(dx, Math.abs(dy)) < 6) return;
      if (dy <= dx) return reset();
      drag.active = true;
      panel.setPointerCapture(event.pointerId);
      panel.style.transition = "none";
    }
    const elapsed = event.timeStamp - drag.sampleTime;
    if (elapsed > 0) drag.speed = (event.clientY - drag.sampleY) / elapsed;
    if (elapsed >= 40) {
      drag.sampleTime = event.timeStamp;
      drag.sampleY = event.clientY;
    }
    panel.style.transform = `translateY(${Math.max(0, dy)}px)`;
  });
  // Engines without directional touch-action need a cancelable touchmove
  // for the reserved direction only. Upward swipes and pinch zoom remain native.
  if (!CSS.supports("touch-action", "pan-x pan-down pinch-zoom")) {
    panel.addEventListener("touchmove", (event) => {
      if (!drag || event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (touch.clientY - drag.y > Math.abs(touch.clientX - drag.x)) event.preventDefault();
    }, { passive: false });
  }
  window.addEventListener("pointerup", (event) => {
    if (drag?.id !== event.pointerId) return;
    const dy = event.clientY - drag.y;
    const speed = event.timeStamp - drag.sampleTime <= 100 ? drag.speed : 0;
    const shouldClose = drag.active && (dy > 80 || (dy > 18 && speed > 0.65));
    reset();
    if (shouldClose) dismiss();
  });
  const cancel = (event) => { if (drag?.id === event.pointerId) reset(); };
  window.addEventListener("pointercancel", cancel);
  panel.addEventListener("lostpointercapture", (event) => {
    if (event.target === panel) cancel(event);
  });
  return reset;
}

export function createAnalysisPanel({
  $, on, readerState, readerScope, isReaderCurrent, isAbortError, isMissingError,
  settle, currentView, showStatus, refreshMe,
}) {
  let analysisState = null;
  let analysisLoading = false;
  let analysisLoadError = "";
  let analysisError = "";
  let analysisRun = null;
  let analysisRunSeq = 0;
  let analysisSheetOpen = false;
  let analysisTab = "analysis"; // "analysis" | "review"
  let reviewState = null;
  let reviewLoaded = false;
  let reviewLoading = false;
  let reviewLoadError = "";
  let reviewError = "";
  let reviewRun = null;
  let reviewRunSeq = 0;
  let analysisBodyDirty = false;
  let reviewBodyDirty = false;
  const wideAnalysisQuery = matchMedia("(min-width: 1180px)");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

  const resetDrag = bindSheetDrag($("analysis-panel"), () => {
    closeAnalysis({ restoreFocus: false });
    $("btn-analysis").focus({ preventScroll: true });
  });

  const isDemo = () => readerState.current?.demo === true;

  function reset({ loading = false } = {}) {
    if (analysisRun?.timer) clearInterval(analysisRun.timer);
    analysisRun?.preview.stop();
    analysisRun = null;
    analysisState = null;
    analysisLoading = loading;
    analysisLoadError = "";
    analysisError = "";
    analysisSheetOpen = false;
    if (reviewRun?.timer) clearInterval(reviewRun.timer);
    reviewRun = null;
    reviewState = null;
    reviewLoaded = false;
    reviewLoading = false;
    reviewLoadError = "";
    reviewError = "";
    analysisTab = "analysis";
    analysisBodyDirty = true;
    reviewBodyDirty = true;
    $("analysis-panel").hidden = !loading && !readerState.current;
    syncAnalysisTabs();
    // reset 时只统一同步一次面板外壳；内容按面板可见性惰性构建，避免刚打开剧本就在后台构建隐藏 DOM。
    const body = $("analysis-body");
    if (body) body.textContent = "";
    const reviewBody = $("review-body");
    if (reviewBody) reviewBody.textContent = "";
    syncAnalysisPanel();
  }

  async function applyLoadedAnalysis(readerToken, anaP) {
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
    } else {
      analysisLoadError = "";
      analysisState = analysis ?? null;
    }
    renderAnalysisPanel();
  }

  async function retryLoadAnalysis() {
    if (!readerState.current || analysisLoading) return;
    const { doc, readerToken } = readerState.current;
    analysisLoading = true;
    analysisLoadError = "";
    renderAnalysisPanel();
    const anaP = settle(readerScope.run(readerToken, (signal) => api.getAnalysis(doc.id, { signal })));
    await applyLoadedAnalysis(readerToken, anaP);
  }

  /* ── 剧本分析:宽屏是右侧栏(可收起并记忆),窄屏是按需弹出的面板 ── */

  function isAnalysisVisible() {
    if (!readerState.current) return false;
    return !isDemo() && wideAnalysisQuery.matches ? getAnalysisOpen() : analysisSheetOpen;
  }

  function flushVisibleTabBody() {
    if (!isAnalysisVisible() || currentView() !== "reader") return;
    if (analysisTab === "analysis" && analysisBodyDirty) renderAnalysisBody();
    else if (analysisTab === "review" && reviewBodyDirty) renderReviewBody();
  }

  function syncAnalysisPanel() {
    const panel = $("analysis-panel");
    const wide = wideAnalysisQuery.matches;
    const visible = isAnalysisVisible() && currentView() === "reader";
    const sheet = visible && !wide;
    panel.inert = !visible;
    if (!sheet) resetDrag();
    if (visible) panel.classList.toggle("at-scroll-top", panel.scrollTop <= 0);
    document.body.classList.toggle("analysis-open", visible);
    document.body.classList.toggle("analysis-sheet", sheet);
    $("btn-analysis").setAttribute("aria-expanded", String(visible));
    $("btn-analysis").classList.toggle("busy", Boolean(analysisRun || reviewRun));
    $("sheet-mask").hidden = !sheet;
    // 弹出面板是模态的:背后的阅读区暂时不可操作
    for (const id of ["reader-bar", "reader-col"]) {
      const node = $(id);
      if (node) node.inert = sheet;
    }
    if (sheet && !isDemo()) {
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
    } else {
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
    }
    $("analysis-close").title = wide ? "收起分析栏" : "关闭";
    analysisRun?.preview.sync();
    if (visible) flushVisibleTabBody();
  }

  function openAnalysis() {
    if (!readerState.current) return;
    if (!isDemo() && wideAnalysisQuery.matches) setAnalysisOpen(true);
    else analysisSheetOpen = true;
    syncAnalysisPanel();
    $("analysis-heading").focus({ preventScroll: true });
  }

  function closeAnalysis({ restoreFocus = true } = {}) {
    const hadFocus = $("analysis-panel").contains(document.activeElement);
    if (!isDemo() && wideAnalysisQuery.matches) setAnalysisOpen(false);
    else analysisSheetOpen = false;
    syncAnalysisPanel();
    if (restoreFocus && hadFocus) $("btn-analysis").focus({ preventScroll: true });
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
    const heading = document.createElement("h3");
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

  function analysisFields(content, truncated) {
    if (truncated) content.append(truncNote());
    const overview = analysisSection(content, "剧情简介");
    const characters = analysisSection(content, "人物小传");
    const tips = analysisSection(content, "演绎建议");
    overview.hidden = characters.hidden = tips.hidden = true;
    const list = document.createElement("ol");
    list.className = "tip-list";
    tips.append(list);
    const colorOf = new Map((readerState.current?.doc.roles ?? []).map((role) => [role.name, roleColor(role.colorIndex)]));

    return (part) => {
      const node = document.createTextNode("");
      if (part.field === "profile") {
        const card = document.createElement("div");
        card.className = "char-card";
        const name = document.createElement("h4");
        name.textContent = part.name;
        name.style.color = colorOf.get(part.name) ?? "var(--ink)";
        const profile = document.createElement("p");
        profile.append(node);
        card.append(name, profile);
        characters.append(card);
        characters.hidden = false;
      } else if (part.field === "tip") {
        const item = document.createElement("li");
        item.append(node);
        list.append(item);
        tips.hidden = false;
      } else {
        const paragraph = document.createElement("p");
        paragraph.append(node);
        overview.append(paragraph);
        overview.hidden = false;
      }
      return node;
    };
  }

  function renderAnalysisContent(data, content) {
    const field = analysisFields(content, data.truncated);
    if (data.overview) field({ field: "overview" }).appendData(data.overview);
    for (const { name, profile } of data.characters ?? []) field({ field: "profile", name }).appendData(profile);
    for (const tip of data.performanceTips ?? []) if (tip) field({ field: "tip" }).appendData(tip);
  }

  function createPreview(run) {
    const element = document.createElement("div");
    element.className = "analysis-content";
    element.hidden = true;
    const fields = new Map();
    let attach, frame = 0, lastPaint = -Infinity;
    let resetNeeded = false, catchUp = false, dirty = false, visible = false;
    function stop() {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    function schedule() {
      if (visible && dirty && !frame) frame = requestAnimationFrame(paint);
    }
    function sync() {
      visible = !document.hidden && isAnalysisVisible() && analysisTab === "analysis" && currentView() === "reader";
      if (!visible) {
        stop();
        catchUp = true;
      } else schedule();
    }
    function paint(now) {
      frame = 0;
      if (!isAnalysisRunCurrent(run) || !visible) return;
      if (!catchUp && now - lastPaint < 25) { schedule(); return; }
      lastPaint = now;
      dirty = false;
      if (resetNeeded) {
        element.replaceChildren();
        attach = null;
        resetNeeded = false;
      }
      const empty = fields.size === 0;
      if (element.hidden !== empty) element.hidden = empty;
      if (run.prior && run.prior.hidden === empty) run.prior.hidden = !empty;
      for (const field of fields.values()) {
        attach ??= analysisFields(element, readerState.current.doc.maybeTruncated);
        field.node ??= attach(field.part);
        const start = field.node.length;
        const remaining = field.text.length - start;
        if (!remaining) continue;
        // 快流按积压量追赶；每次绘制仅追加到该段已有的文本节点。
        let end = catchUp || reducedMotion.matches ? field.text.length : start + Math.ceil(remaining / 4);
        if (end < field.text.length && /[\uD800-\uDBFF]/.test(field.text[end - 1])) end++;
        field.node.appendData(field.text.slice(start, end));
        if (end < field.text.length) dirty = true;
      }
      catchUp = false;
      schedule();
    }
    return {
      element, stop, sync,
      update({ reset, parts }) {
        if (reset) { fields.clear(); resetNeeded = true; }
        for (const part of parts) {
          const id = part.field === "profile" ? `profile:${part.name}` : part.field === "tip" ? `tip:${part.index}` : "overview";
          let field = fields.get(id);
          if (!field) { field = { part, node: null, text: "" }; fields.set(id, field); }
          field.text += part.text;
        }
        dirty = true;
        schedule();
      },
    };
  }

  function renderAnalysisPanel() {
    analysisBodyDirty = true;
    syncAnalysisPanel();
  }

  function renderAnalysisBody() {
    analysisBodyDirty = false;
    const body = $("analysis-body");
    body.setAttribute("aria-busy", String(analysisLoading || Boolean(analysisRun)));
    body.textContent = "";
    if (analysisLoading) {
      body.innerHTML = `
        <div class="analysis-skeleton" role="status">
          <span class="visually-hidden">正在加载分析…</span>
          <i class="pia-skel"></i><i class="pia-skel"></i><i class="pia-skel"></i>
        </div>`;
      return;
    }
    if (analysisLoadError) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "ghost mini";
      retry.textContent = "重试加载";
      retry.onclick = () => void retryLoadAnalysis();
      body.append(paragraphEl(`加载分析失败:${analysisLoadError}`, "hint"), retry);
      return;
    }

    if (analysisRun) {
      const run = analysisRun;
      const pending = document.createElement("div");
      pending.className = "analysis-pending";
      const spinner = document.createElement("span");
      spinner.className = "analysis-spinner";
      spinner.setAttribute("aria-hidden", "true");
      const secs = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000));
      run.label = paragraphEl(`${run.labelText}… ${secs}s`, "hint");
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "link analysis-cancel";
      cancel.textContent = "取消";
      cancel.onclick = cancelAnalysis;
      pending.append(spinner, run.label, cancel);
      body.append(pending, run.preview.element);
      if (analysisState) {
        run.prior = document.createElement("div");
        run.prior.className = "analysis-content";
        renderAnalysisContent(analysisState, run.prior);
        run.prior.hidden = !run.preview.element.hidden;
        body.append(run.prior);
      }
      return;
    }

    if (!analysisState) {
      if (isDemo()) {
        body.append(paragraphEl("示范本仅预览缓存内容，完成引导后可在自己的剧本中按需生成分析", "hint"));
        return;
      }
      const empty = document.createElement("div");
      empty.className = "analysis-empty";
      empty.append(paragraphEl("读一遍完整剧本,生成剧情简介、人物小传和演绎建议。", "hint"));
      if (analysisError) empty.append(paragraphEl(`生成失败:${analysisError}`, "analysis-error"));
      const button = document.createElement("button");
      button.type = "button";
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
    if (isDemo()) return;

    const foot = document.createElement("div");
    foot.className = "analysis-foot";
    if (analysisError) foot.append(paragraphEl(`上次重新生成失败:${analysisError}`, "analysis-error"));
    const regen = document.createElement("button");
    regen.type = "button";
    regen.className = "link";
    regen.textContent = "重新生成分析";
    regen.onclick = async () => {
      const token = readerState.current?.readerToken;
      if (await askConfirm({ title: "重新生成分析", message: "忽略已有结果,重新生成完整分析?(会消耗一次今日分析额度)", confirmLabel: "重新生成分析" }) && isReaderCurrent(token)) {
        void generateAnalysis(true);
      }
    };
    foot.append(regen);
    body.append(foot);
  }

  function isAnalysisRunCurrent(run) {
    return analysisRun === run &&
      isReaderCurrent(run.readerToken) &&
      readerState.current?.doc.id === run.scriptId;
  }

  function cancelAnalysis() {
    const run = analysisRun;
    if (!run || !isAnalysisRunCurrent(run)) return;
    run.cancelled = true;
    clearInterval(run.timer);
    run.preview.stop();
    run.unregister?.();
    analysisRun = null;
    run.controller.abort();
    renderAnalysisPanel();
    showStatus("已取消生成分析");
    void refreshMe();
  }

  async function generateAnalysis(force) {
    if (isDemo()) return;
    if (!readerState.current || analysisRun) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    const run = {
      runId: ++analysisRunSeq,
      readerToken: readerState.current.readerToken,
      scriptId: readerState.current.doc.id,
      controller,
      unregister: null,
      timer: null,
      startedAt,
      cancelled: false,
      labelText: force ? "重新生成中" : "生成中",
    };
    run.preview = createPreview(run);
    run.unregister = readerScope.register(run.readerToken, controller);
    analysisRun = run;
    analysisError = "";
    renderAnalysisPanel();

    run.timer = setInterval(() => {
      if (!isAnalysisRunCurrent(run) || document.hidden || !isAnalysisVisible() || analysisTab !== "analysis") return;
      const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
      if (run.label) run.label.textContent = `${run.labelText}… ${secs}s`;
    }, 1000);

    try {
      const result = await api.generateAnalysis(run.scriptId, force, {
        signal: controller.signal,
        onPreview: (data) => { if (isAnalysisRunCurrent(run)) run.preview.update(data); },
      });
      if (!isAnalysisRunCurrent(run)) return;
      const valid = result && typeof result === "object" && (
        result.overview ||
        (Array.isArray(result.characters) && result.characters.length) ||
        (Array.isArray(result.performanceTips) && result.performanceTips.length)
      );
      if (!valid) throw new Error("分析结果不完整，请重试");
      analysisState = result;
      const message = result.fromCache ? "已加载分析" : "分析生成完成";
      if (isAnalysisVisible() && analysisTab === "analysis") showStatus(message);
      else showStatus(message, {
        action: {
          label: "查看",
          run: () => {
            if (!isReaderCurrent(run.readerToken)) return;
            openAnalysis();
            setAnalysisTab("analysis");
          },
        },
      });
    } catch (error) {
      if (run.cancelled || !isAnalysisRunCurrent(run) || isAbortError(error)) return;
      analysisError = error.message || "生成失败";
      showStatus(`生成失败:${analysisError}`, true);
    } finally {
      clearInterval(run.timer);
      run.preview.stop();
      run.unregister?.();
      if (isAnalysisRunCurrent(run)) {
        analysisRun = null;
        renderAnalysisPanel();
        void refreshMe();
      }
    }
  }

  /* ── AI 率与剧本评分:独立按需查询,切换标签后才读缓存/触发评估 ── */
  function syncAnalysisTabs() {
    const isReview = analysisTab === "review";
    const tabA = $("tab-analysis");
    const tabR = $("tab-review");
    const bodyA = $("analysis-body");
    const bodyR = $("review-body");
    if (tabA) {
      tabA.setAttribute("aria-selected", String(!isReview));
      tabA.tabIndex = isReview ? -1 : 0;
    }
    if (tabR) {
      tabR.setAttribute("aria-selected", String(isReview));
      tabR.tabIndex = isReview ? 0 : -1;
    }
    if (bodyA) bodyA.hidden = isReview;
    if (bodyR) bodyR.hidden = !isReview;
    analysisRun?.preview.sync();
  }

  function setAnalysisTab(tab) {
    analysisTab = tab === "review" ? "review" : "analysis";
    syncAnalysisTabs();
    flushVisibleTabBody();
    if (analysisTab === "review") void ensureReviewLoaded();
  }

  async function ensureReviewLoaded({ forceReload = false } = {}) {
    if (isDemo()) return;
    if (!readerState.current) return;
    if (reviewLoading) return;
    if (reviewLoaded && !forceReload) return;
    const { doc, readerToken } = readerState.current;
    reviewLoading = true;
    reviewLoadError = "";
    renderReviewPanel();
    try {
      const res = await readerScope.run(readerToken, (signal) => api.getScriptReview(doc.id, { signal }));
      if (!isReaderCurrent(readerToken)) return;
      reviewState = res ?? null;
      reviewLoaded = true;
    } catch (err) {
      if (!isReaderCurrent(readerToken) || isAbortError(err)) return;
      if (isMissingError(err)) {
        reviewState = null;
        reviewLoaded = true;
      } else {
        reviewLoadError = err.message || "加载失败";
      }
    } finally {
      if (isReaderCurrent(readerToken)) {
        reviewLoading = false;
        renderReviewPanel();
      }
    }
  }

  function aiRateTier(rate) {
    if (rate >= 85) return { label: "高度疑似 AI 生成", cls: "is-danger", color: "var(--danger)" };
    if (rate >= 65) return { label: "较像 AI 主体生成", cls: "is-danger", color: "var(--danger)" };
    if (rate >= 40) return { label: "疑似混合 / 难以判断", cls: "is-warn", color: "var(--perf)" };
    if (rate > 20) return { label: "倾向真人原创", cls: "is-neutral", color: "var(--ink)" };
    return { label: "明显真人风格", cls: "is-good", color: "var(--scene)" };
  }

  function scoreTier(overall) {
    if (overall >= 85) return { label: "圈内精品", cls: "is-good", color: "var(--scene)" };
    if (overall >= 72) return { label: "中上好本", cls: "is-good", color: "var(--accent)" };
    if (overall >= 58) return { label: "普通及格", cls: "is-neutral", color: "var(--ink)" };
    return { label: "偏弱", cls: "is-warn", color: "var(--perf)" };
  }

  function reviewStatCard(numText, label, tier, tooltip) {
    const box = document.createElement("div");
    box.className = "ai-stat";
    if (tooltip) box.title = tooltip;
    const num = document.createElement("div");
    num.className = "ai-num";
    num.textContent = numText;
    num.style.color = tier.color;
    const lbl = document.createElement("div");
    lbl.className = "ai-lbl";
    lbl.textContent = label;
    const badge = document.createElement("span");
    badge.className = `review-tier ${tier.cls}`;
    badge.textContent = tier.label;
    box.append(num, lbl, badge);
    return box;
  }

  function appendCueGroup(container, title, cues) {
    if (!Array.isArray(cues) || !cues.length) return;
    const details = document.createElement("details");
    details.className = "ai-evidence-group";
    const summary = document.createElement("summary");
    summary.textContent = `${title}（${cues.length}）`;
    const list = document.createElement("ol");
    list.className = "ai-evidence-list";
    for (const item of cues) {
      if (!item?.cue) continue;
      const li = document.createElement("li");
      li.append(paragraphEl(item.cue, "ai-evidence-explanation"));
      if (item.quote) {
        const q = document.createElement("blockquote");
        q.className = "review-cue-quote";
        q.textContent = `“${item.quote}”`;
        li.append(q);
      }
      list.append(li);
    }
    if (!list.childElementCount) return;
    details.append(summary, list);
    container.append(details);
  }

  function renderReviewContent(data, content) {
    if (data.truncated) content.append(truncNote());

    const metrics = document.createElement("div");
    metrics.className = "ai-metrics";
    const aiRate = Number.isFinite(data.aiRate) ? Math.round(data.aiRate) : 0;
    const overall = Number.isFinite(data.score?.overall) ? Math.round(data.score.overall) : 0;
    metrics.append(
      reviewStatCard(`${aiRate}%`, "AI 率", aiRateTier(aiRate), "基于全篇文本风格与有声演播特征估算(0–100%),非来源确证"),
      reviewStatCard(String(overall), "剧本评分", scoreTier(overall), "从剧情、人物、可演性与文笔综合评估(0–100)"),
    );
    content.append(metrics);

    const dims = data.score?.dimensions;
    if (dims) {
      const sec = analysisSection(content, "分项评分");
      const grid = document.createElement("div");
      grid.className = "score-dims";
      const rows = [
        ["剧情结构", dims.plot],
        ["人物张力", dims.characters],
        ["演播可演性", dims.playability],
        ["文笔质感", dims.writing],
      ];
      for (const [label, rawVal] of rows) {
        const val = Math.max(0, Math.min(10, Math.round(Number(rawVal) || 0)));
        const card = document.createElement("div");
        card.className = "score-dim";
        const head = document.createElement("div");
        head.className = "score-dim-head";
        const nameEl = document.createElement("span");
        nameEl.textContent = label;
        const valEl = document.createElement("span");
        valEl.className = "score-dim-val";
        valEl.textContent = `${val}/10`;
        head.append(nameEl, valEl);
        const bar = document.createElement("div");
        bar.className = "score-dim-bar";
        const fill = document.createElement("div");
        fill.className = "score-dim-fill";
        fill.style.width = `${val * 10}%`;
        bar.append(fill);
        card.append(head, bar);
        grid.append(card);
      }
      sec.append(grid);
    }

    if (data.score) {
      const sec = analysisSection(content, "剧本点评");
      if (data.score.comment) sec.append(paragraphEl(data.score.comment));
      const highlights = Array.isArray(data.score.highlights) ? data.score.highlights.filter(Boolean) : [];
      if (highlights.length) {
        const ul = document.createElement("ul");
        ul.className = "review-points";
        for (const text of highlights) {
          const li = document.createElement("li");
          li.textContent = text;
          ul.append(li);
        }
        sec.append(ul);
      }
      const drawbacks = Array.isArray(data.score.drawbacks) ? data.score.drawbacks.filter(Boolean) : [];
      if (drawbacks.length) {
        const ul = document.createElement("ul");
        ul.className = "review-points is-drawbacks";
        for (const text of drawbacks) {
          const li = document.createElement("li");
          li.textContent = text;
          ul.append(li);
        }
        sec.append(ul);
      }
    }

    const aiSec = analysisSection(content, "AI 率依据");
    if (data.aiSummary) aiSec.append(paragraphEl(data.aiSummary));
    aiSec.append(paragraphEl("仅供参考:仅基于正文语言、推进结构与有声媒介特征估算，不作为创作来源确证。", "ai-meta"));
    appendCueGroup(aiSec, "AI 倾向线索", data.aiCues);
    appendCueGroup(aiSec, "真人倾向线索", data.humanCues);
  }

  function renderReviewPanel() {
    reviewBodyDirty = true;
    syncAnalysisPanel();
  }

  function renderReviewBody() {
    reviewBodyDirty = false;
    const body = $("review-body");
    if (!body) return;
    body.textContent = "";
    if (reviewLoading) {
      body.append(paragraphEl("正在检查已有评估…", "hint"));
      return;
    }
    if (reviewLoadError) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "ghost mini";
      retry.textContent = "重试加载";
      retry.onclick = () => void ensureReviewLoaded({ forceReload: true });
      body.append(paragraphEl(`加载评估失败:${reviewLoadError}`, "hint"), retry);
      return;
    }
    if (reviewRun && !reviewState) {
      const pending = document.createElement("div");
      pending.className = "analysis-pending";
      const spinner = document.createElement("span");
      spinner.className = "analysis-spinner";
      spinner.setAttribute("aria-hidden", "true");
      const secs = Math.max(0, Math.round((Date.now() - reviewRun.startedAt) / 1000));
      const message = paragraphEl(`评估中… ${secs}s`, "hint");
      message.dataset.gen = "review";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "link analysis-cancel";
      cancel.textContent = "取消";
      cancel.onclick = cancelReview;
      pending.append(spinner, message, cancel);
      body.append(pending, paragraphEl("正在通读全本评估 AI 率与剧本质量，可以先读正文。", "hint"));
      return;
    }
    if (!reviewState) {
      if (isDemo()) {
        body.append(paragraphEl("示范本仅预览缓存内容，完成引导后可在自己的剧本中按需评估", "hint"));
        return;
      }
      const empty = document.createElement("div");
      empty.className = "analysis-empty";
      empty.append(paragraphEl("按需通读全本正文，独立估算 AI 率并从剧情、人物、演播可演性、文笔四个维度给剧本打分（与剧本分析共用今日分析额度）。", "hint"));
      if (reviewError) empty.append(paragraphEl(`评估失败:${reviewError}`, "analysis-error"));
      const button = document.createElement("button");
      button.type = "button";
      button.id = "btn-review-generate";
      button.className = "review-generate";
      button.textContent = reviewError ? "重试查询" : "查询 AI 率与评分";
      button.onclick = () => void generateScriptReview(false);
      empty.append(button);
      body.append(empty);
      return;
    }

    const content = document.createElement("div");
    content.className = "analysis-content review-content";
    renderReviewContent(reviewState, content);
    body.append(content);
    if (isDemo()) return;

    const foot = document.createElement("div");
    foot.className = "analysis-foot";
    if (reviewError) foot.append(paragraphEl(`上次重新评估失败:${reviewError}`, "analysis-error"));
    if (reviewRun) {
      const secs = Math.max(0, Math.round((Date.now() - reviewRun.startedAt) / 1000));
      const label = paragraphEl(`重新评估中… ${secs}s`, "hint");
      label.dataset.gen = "review-regen";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "link analysis-cancel";
      cancel.textContent = "取消";
      cancel.onclick = cancelReview;
      foot.append(label, cancel);
    } else {
      const regen = document.createElement("button");
      regen.type = "button";
      regen.id = "btn-review-regen";
      regen.className = "link";
      regen.textContent = "重新评估";
      regen.onclick = async () => {
        const token = readerState.current?.readerToken;
        if (await askConfirm({ title: "重新评估", message: "忽略已有结果，重新评估 AI 率与剧本评分？(会消耗一次今日分析额度)", confirmLabel: "重新评估" }) && isReaderCurrent(token)) {
          void generateScriptReview(true);
        }
      };
      foot.append(regen);
    }
    body.append(foot);
  }

  function isReviewRunCurrent(run) {
    return reviewRun === run &&
      isReaderCurrent(run.readerToken) &&
      readerState.current?.doc.id === run.scriptId;
  }

  function cancelReview() {
    const run = reviewRun;
    if (!run || !isReviewRunCurrent(run)) return;
    run.cancelled = true;
    clearInterval(run.timer);
    run.unregister?.();
    reviewRun = null;
    run.controller.abort();
    renderReviewPanel();
    showStatus("已取消评估");
    void refreshMe();
  }

  async function generateScriptReview(force) {
    if (isDemo()) return;
    if (!readerState.current || reviewRun) return;
    const controller = new AbortController();
    const startedAt = Date.now();
    const run = {
      runId: ++reviewRunSeq,
      readerToken: readerState.current.readerToken,
      scriptId: readerState.current.doc.id,
      controller,
      unregister: null,
      timer: null,
      startedAt,
      cancelled: false,
    };
    run.unregister = readerScope.register(run.readerToken, controller);
    reviewRun = run;
    reviewError = "";
    renderReviewPanel();

    run.timer = setInterval(() => {
      if (!isReviewRunCurrent(run)) return;
      if (document.hidden || !isAnalysisVisible() || analysisTab !== "review" || currentView() !== "reader") return;
      const secs = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
      const message = document.querySelector('p[data-gen="review"]');
      if (message) message.textContent = `评估中… ${secs}s`;
      const regenMsg = document.querySelector('p[data-gen="review-regen"]');
      if (regenMsg) regenMsg.textContent = `重新评估中… ${secs}s`;
    }, 1000);

    try {
      const result = await api.generateScriptReview(run.scriptId, force, { signal: controller.signal });
      if (!isReviewRunCurrent(run)) return;
      if (!result || typeof result !== "object" || !Number.isFinite(result.aiRate) || !Number.isFinite(result.score?.overall)) {
        throw new Error("评估结果不完整，请重试");
      }
      reviewState = result;
      reviewLoaded = true;
      const message = result.fromCache ? "已加载 AI 率与评分" : `评估完成 · AI 率 ${result.aiRate}% · 评分 ${result.score.overall}`;
      if (isAnalysisVisible() && analysisTab === "review") showStatus(message);
      else showStatus(message, {
        action: {
          label: "查看",
          run: () => {
            if (!isReaderCurrent(run.readerToken)) return;
            openAnalysis();
            setAnalysisTab("review");
          },
        },
      });
    } catch (error) {
      if (run.cancelled || !isReviewRunCurrent(run) || isAbortError(error)) return;
      reviewError = error.message || "评估失败";
      showStatus(`评估失败:${reviewError}`, true);
    } finally {
      clearInterval(run.timer);
      run.unregister?.();
      if (isReviewRunCurrent(run)) {
        reviewRun = null;
        renderReviewPanel();
        void refreshMe();
      }
    }
  }

  function bindControls() {
    document.addEventListener("visibilitychange", () => analysisRun?.preview.sync());
    on("btn-analysis", "onclick", () => (isAnalysisVisible() ? closeAnalysis() : openAnalysis()));
    on("analysis-close", "onclick", () => closeAnalysis());
    on("tab-analysis", "onclick", () => setAnalysisTab("analysis"));
    on("tab-review", "onclick", () => setAnalysisTab("review"));
    const onTabKey = (event) => {
      let next = null;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") next = analysisTab === "analysis" ? "review" : "analysis";
      else if (event.key === "Home") next = "analysis";
      else if (event.key === "End") next = "review";
      else return;
      event.preventDefault();
      setAnalysisTab(next);
      $(next === "review" ? "tab-review" : "tab-analysis")?.focus({ preventScroll: true });
    };
    on("tab-analysis", "onkeydown", onTabKey);
    on("tab-review", "onkeydown", onTabKey);
    on("sheet-mask", "onclick", () => closeAnalysis());
    $("analysis-panel").addEventListener("keydown", (event) => {
      if (!isDemo() && document.body.classList.contains("analysis-sheet")) trapFocus($("analysis-panel"), event);
    });
    wideAnalysisQuery.addEventListener("change", () => {
      const hadFocus = $("analysis-panel").contains(document.activeElement);
      analysisSheetOpen = false;
      syncAnalysisPanel();
      if (hadFocus && !isAnalysisVisible()) $("btn-analysis")?.focus({ preventScroll: true });
    });
  }

  return {
    reset, bindControls, applyLoadedAnalysis, syncAnalysisPanel, openAnalysis, closeAnalysis, setAnalysisTab,
    applyLoadedReview(readerToken, review) {
      if (!isReaderCurrent(readerToken)) return;
      reviewLoaded = true;
      reviewState = review ?? null;
      renderReviewPanel();
    },
    get isOpen() { return isAnalysisVisible(); },
    get result() { return analysisState; },
    get wideAndClosed() { return wideAnalysisQuery.matches && !isAnalysisVisible(); },
  };
}
