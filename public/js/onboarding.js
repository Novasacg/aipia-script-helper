const $ = (selector) => document.querySelector(selector);
const visible = (el) => el && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

function firstAnnotatedBlock() {
  for (const selector of [".dialogue.mine.has-ann", ".dialogue.has-ann"]) {
    const hit = [...document.querySelectorAll(selector)].find(el => {
      const block = el.closest(".line-block");
      return block && !block.closest("details:not([open])") && visible(block);
    });
    if (hit) return hit.closest(".line-block");
  }
  const any = $(".dialogue.has-ann");
  if (any?.closest("details")) any.closest("details").open = true;
  return any?.closest(".line-block") ?? null;
}

function targets(step) {
  switch (step) {
    case 1: return [$(".omni"), $(".lib-import")];
    case 2: return [visible($("#btn-annotate")) ? $("#btn-annotate") : firstAnnotatedBlock()];
    case 3: return [$("#role-chips")];
    case 4: return [visible($(".bar-toggles")) ? $(".bar-toggles") :
      $("#display-panel").hidden ? $("#btn-display") : $("#display-panel")];
    case 5: return [document.body.classList.contains("analysis-open") ? $("#analysis-panel") : $("#btn-analysis")];
    default: return [visible($("#mine-nav")) ? $("#mine-nav") : $("#btn-more")];
  }
}

function position(root, group) {
  const rects = group.filter(visible).map(el => el.getBoundingClientRect());
  const w = document.documentElement.clientWidth, h = window.innerHeight;
  let left = 0, right = 0, top = 0, bottom = 0;
  if (rects.length) {
    left = clamp(Math.min(...rects.map(r => r.left)) - 6, 0, w);
    right = clamp(Math.max(...rects.map(r => r.right)) + 6, left, w);
    top = clamp(Math.min(...rects.map(r => r.top)) - 6, 0, h);
    bottom = clamp(Math.max(...rects.map(r => r.bottom)) + 6, top, h);
  }
  for (const [name, value] of Object.entries({ left, right, top, bottom })) {
    root.style.setProperty("--ob-" + name, value + "px");
  }
  const card = root.querySelector(".ob-card");
  const cw = card.offsetWidth, ch = card.offsetHeight;
  const cx = w <= 640 ? clamp((w - cw) / 2, 8, w - cw - 8) : clamp((left + right - cw) / 2, 8, w - cw - 8);
  const cy = clamp((top + bottom - ch) / 2, 8, h - ch - 8);
  const places = [
    [cx, bottom + 10], [cx, top - ch - 10], [left - cw - 10, cy], [right + 10, cy],
  ];
  // 给分析栏留出整个纵向滚动区域。
  if (group[0]?.id === "analysis-panel" && w >= 1180) places.unshift(places[2]);
  const [x, y] = places.find(([x, y]) => x >= 8 && y >= 8 && x + cw <= w - 8 && y + ch <= h - 8)
    ?? [cx, top > h - bottom ? 8 : h - ch - 8];
  card.style.left = clamp(x, 8, w - cw - 8) + "px";
  card.style.top = clamp(y, 8, h - ch - 8) + "px";
}

export function startTour({
  bookmarkletEnabled, ttsEnabled, loadDemo, enterDemoReader, applyDemoAnnotations, clearDemoAnnotations,
  showLibrary, closePanels, onDone,
}) {
  const steps = [
    ["三种方式把剧本放进书架", "粘贴爱Pia戏链接或本号，按回车入架；也可点「导入文件」上传 Word、PDF 或 txt。" +
      (bookmarkletEnabled ? "付费或折叠抓不全的本可用书签导入全文。" : ""), "打开已缓存的示范本亲自试试，示范本不会加入你的书架。"],
    ["点「生成标注」，AI 逐句拆戏", "新入架的剧本默认只有正文。点顶栏「生成标注」，AI 会为每句台词写「演·景·心」提示；已标注过的本直接读缓存，不扣次数。想重标可在「⋯ 更多 → 重新标注」。",
      "点高亮的「生成标注」试试看（示范本用本地缓存，不扣次数）。"],
    ["再选「我演」，锁定自己的台词", "点击你演的角色。自己的台词会高亮，对手的标注会自动收起。", "点高亮区域里的角色名试试看。"],
    ["按需开关「演 · 景 · 心」标注", "点顶栏标签可隐藏或恢复表演、场景、潜台词提示。「Aa」里还有折叠模式和字号设置。", "试着关掉「景」，留意台词下方的变化。"],
    ["开本前先看「分析」摸透人物", "点「分析」查看剧情简介、人物小传与演绎建议。切换标签还可以查看 AI 率与评分。", "点高亮的「分析」按钮看看。"],
    ["一键快跳下一句，排练不断档", "点「我的下一句」跳到自己的台词，键盘也可用 N 或 Shift+N。" +
      (ttsEnabled ? "点台词旁的 ▶ 可听 AI 示范朗读，顶栏「朗读」支持自动对戏。" : "右上角「⋯ 更多」可查目录（Ctrl/Cmd+K）或导出排练稿 PDF。") +
      "随时可在「账号菜单 → 新手引导」重看。", "点高亮的「我的下一句」试试。"],
  ];
  const root = document.createElement("div");
  root.className = "ob-tour";
  root.innerHTML = `
    <div class="ob-shade ob-top"></div><div class="ob-shade ob-right"></div>
    <div class="ob-shade ob-bottom"></div><div class="ob-shade ob-left"></div><div class="ob-ring"></div>
    <div class="ob-card" role="dialog" aria-modal="false" aria-labelledby="ob-title" aria-describedby="ob-desc">
      <div class="ob-head"><span class="ob-brand"></span><span class="ob-count"></span><button type="button" class="ghost ob-close" aria-label="关闭">×</button></div>
      <div class="ob-progress" aria-hidden="true">${steps.map(() => "<i></i>").join("")}</div>
      <div class="ob-copy" tabindex="0"><h2 id="ob-title" tabindex="-1"></h2><p id="ob-desc"></p>
        <p class="ob-feedback" role="status" aria-live="polite"></p></div>
      <div class="ob-foot"><button type="button" class="ghost" data-ob-skip>跳过</button>
        <button type="button" class="secondary" data-ob-prev>上一步</button><button type="button" data-ob-next></button></div>
    </div>`;
  document.body.append(root);
  const find = selector => root.querySelector(selector);
  const next = find("[data-ob-next]"), prev = find("[data-ob-prev]"), skip = find("[data-ob-skip]");
  const feedback = find(".ob-feedback");
  const controller = new AbortController();
  const { signal } = controller;
  let step = 1, frame = 0, observed = [];
  const size = new ResizeObserver(schedule);
  const mutations = new MutationObserver(schedule);

  function schedule() {
    if (!frame && !signal.aborted) frame = requestAnimationFrame(layout);
  }
  function layout() {
    cancelAnimationFrame(frame);
    frame = 0;
    const group = targets(step);
    if (group.length !== observed.length || group.some((el, i) => el !== observed[i])) {
      size.disconnect();
      size.observe(find(".ob-card"));
      for (const el of group) if (el) size.observe(el);
      observed = group;
    }
    position(root, group);
  }
  function message(text, done = false) {
    feedback.textContent = text;
    feedback.classList.toggle("is-done", done);
    schedule();
  }
  function finish(action) {
    if (signal.aborted) return;
    controller.abort();
    cancelAnimationFrame(frame);
    size.disconnect();
    mutations.disconnect();
    root.remove();
    onDone(action);
  }
  function ensureRole() {
    if (!$("#role-chips [aria-pressed=true]")) $("#role-chips .role-chip")?.click();
  }
  function show(i) {
    closePanels();
    if (i === 1 && step !== 1) showLibrary();
    if (i === 2) clearDemoAnnotations?.();
    if (i >= 3) applyDemoAnnotations?.();
    if (i === 4 || i === 6) ensureRole();
    step = i;
    if (i === 1) $(".omni").scrollIntoView({ block: "nearest", behavior: "instant" });
    if (i === 2 || i === 3 || i === 6) scrollTo({ top: 0, behavior: "instant" });
    if (i === 4) {
      const line = $(".dialogue.mine.has-ann") ?? $(".dialogue.has-ann");
      if (line?.closest("details")) line.closest("details").open = true;
      line?.parentElement.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    }
    const [title, desc, hint] = steps[i - 1];
    find(".ob-brand").textContent = i === 1 ? "走本记 · 新手引导" : "新手引导 · 示范本（不入书架）";
    find(".ob-count").textContent = `${i} / ${steps.length}`;
    [...find(".ob-progress").children].forEach((bar, j) => bar.classList.toggle("filled", j < i));
    find("#ob-title").textContent = title;
    find("#ob-desc").textContent = desc;
    message(i === 4 && !visible($(".bar-toggles")) ? "点顶栏「Aa」，再试试面板里的标注开关。" : hint);
    prev.hidden = i === 1;
    skip.hidden = i === steps.length;
    next.textContent = i === 1 ? "打开示范本体验" : i === steps.length ? "完成引导" : "下一步";
    next.disabled = false;
    find(".ob-copy").scrollTop = 0;
    layout();
    find("#ob-title").focus({ preventScroll: true });
  }
  next.onclick = async () => {
    if (step === steps.length) return finish("complete");
    if (step === 1) {
      next.disabled = true;
      next.textContent = "正在打开…";
      try {
        const bundle = await loadDemo();
        if (signal.aborted) return;
        await enterDemoReader(bundle);
        if (signal.aborted) return;
      } catch {
        if (signal.aborted) return;
        showLibrary();
        next.disabled = false;
        next.textContent = "重新打开示范本";
        message("示范本暂时没能打开。可以重试，也可以跳过引导。");
        return;
      }
    }
    show(step + 1);
  };
  prev.onclick = () => show(step - 1);
  skip.onclick = find(".ob-close").onclick = () => finish("skip");

  function inside(target) {
    return root.contains(target) || targets(step).some(el => el?.contains(target));
  }
  function block(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  // 四块遮罩负责指针命中；捕获阶段也守住窗口留白、键盘激活及书架上的导入动作。
  document.addEventListener("click", event => {
    if (!inside(event.target) || (step === 1 && event.target.closest(".lib-import, #btn-fetch")) ||
        (step === 6 && event.target.closest("#btn-more"))) {
      block(event);
      if (step === 1 && inside(event.target)) message("点「打开示范本体验」，用示范本试走一次。");
    }
  }, { capture: true, signal });
  for (const name of ["dragenter", "dragover", "drop"]) document.addEventListener(name, block, { capture: true, signal });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") { block(event); finish("skip"); return; }
    if (event.key === "Tab") {
      const controls = [...targets(step), find(".ob-card")].flatMap(el => el ?
        [el, ...el.querySelectorAll("button, input, select, textarea, summary, audio[controls], a[href], [tabindex]")] : [])
        .filter(el => el.tabIndex >= 0 && !el.disabled && !el.closest("[inert]") && visible(el));
      const index = controls.indexOf(document.activeElement);
      block(event);
      const n = controls.length;
      controls[(index < 0 ? (event.shiftKey ? n - 1 : 0) : (index + (event.shiftKey ? -1 : 1) + n) % n)]?.focus({ preventScroll: true });
    } else if (step === 6 && !event.metaKey && !event.ctrlKey && event.key.toLowerCase() === "n") {
      block(event);
      const button = $(event.shiftKey ? "#prev-mine" : "#next-mine");
      if (visible(button)) button.click();
    } else if (!inside(event.target) || (step === 1 && event.key === "Enter" && !event.isComposing && event.keyCode !== 229 && event.target.id === "script-url")) block(event);
  }, { capture: true, signal });
  document.addEventListener("click", event => {
    if (step === 2 && event.target.closest("#btn-annotate") && document.body.classList.contains("has-ann-content")) {
      const block = firstAnnotatedBlock();
      if (block) {
        const rect = block.getBoundingClientRect();
        const vh = window.innerHeight;
        if (rect.top < 64 || rect.bottom > vh - 40) {
          block.scrollIntoView({ block: vh < 500 ? "start" : "center", behavior: "instant" });
        }
      }
      message("✓ 示范标注已生成！每句台词下方已出现「演·景·心」提示", true);
      if (!document.activeElement || document.activeElement === document.body) find("#ob-title").focus({ preventScroll: true });
    }
    if (step === 3 && event.target.closest(".role-chip")) {
      const role = $("#role-chips [aria-pressed=true]")?.textContent.replace(/ \(\d+\)$/, "");
      message(role ? `✓ 已选「${role}」：你的台词已高亮，对手标注已收起` : steps[2][2], !!role);
    }
    if (step === 4 && event.target.closest("#btn-display") && !$("#display-panel").hidden) message("✓ 已打开显示设置，可以试试标注开关。", true);
    if (step === 5 && event.target.closest("#btn-analysis") && document.body.classList.contains("analysis-open")) {
      message("✓ 已打开示范本分析，可上下滑动查看人物小传与演绎建议", true);
    }
    if (step === 6 && event.target.closest("#next-mine, #prev-mine")) message("✓ 已跳到你的下一句台词！", true);
    layout();
  }, { signal });
  document.addEventListener("change", event => {
    if (step === 4 && event.target.matches("input[data-ann-type]")) message("✓ 标注显隐已实时生效，排练时可只留需要的那一层", true);
  }, { signal });
  window.addEventListener("scroll", schedule, { capture: true, passive: true, signal });
  window.addEventListener("resize", schedule, { signal });
  document.addEventListener("transitionend", schedule, { signal });
  for (const el of [$("#library"), $("#main")]) mutations.observe(el, {
    attributes: true, attributeFilter: ["hidden", "class", "aria-expanded"], childList: true, subtree: true,
  });
  show(1);
  return { close: () => finish(null) };
}
