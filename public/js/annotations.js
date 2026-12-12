import { getAnnPrefs, setAnnPrefs } from "./settings.js?v=10";

let annotationBarSeq = 0;
const delegatedRoots = new WeakSet();

function ensureBarId(bar) {
  if (!bar.id) bar.id = `ann-bar-${++annotationBarSeq}`;
  return bar.id;
}

function getAnnotationBar(lineEl) {
  const bar = lineEl.nextElementSibling;
  return bar?.classList.contains("ann-bar") ? bar : null;
}

function readBodyFoldFlags() {
  const body = document.body.classList;
  return {
    collapsed: body.contains("ann-collapsed"),
    hasMine: body.contains("has-mine"),
    showPerf: !body.contains("hide-performance"),
    showScene: !body.contains("hide-scene"),
    showSub: !body.contains("hide-subtext"),
  };
}

function isFoldedByMode(lineEl, flags = readBodyFoldFlags()) {
  return flags.collapsed || (flags.hasMine && !lineEl.classList.contains("mine"));
}

const INTERACTIVE = "a[href], button, input, select, textarea, summary, label, [contenteditable='true']";

/** 用户正在这句里选文字(拖选、双击选词)时不切换折叠 */
function selectingInside(lineEl, event) {
  if (event.detail > 1) return true;
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.toString().trim()) return false;
  for (let i = 0; i < sel.rangeCount; i++) {
    if (sel.getRangeAt(i).intersectsNode(lineEl)) return true;
  }
  return false;
}

function toggleLine(lineEl) {
  const bar = getAnnotationBar(lineEl);
  if (!bar || !lineEl.classList.contains("has-ann") || !isFoldedByMode(lineEl)) return;
  bar.classList.toggle("pinned");
  syncAnnotationToggle(lineEl);
}

/**
 * 折叠态下整句台词就是展开/收起开关(不再单独放箭头按钮):
 * 使用容器级事件委托代替每句挂载两个闭包,长本减少数百个监听器分配。
 */
function ensureDelegatedToggle(lineEl) {
  const root = lineEl.closest("#reader") ?? lineEl.parentElement?.parentElement;
  if (!root || delegatedRoots.has(root)) return;
  delegatedRoots.add(root);
  root.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const line = target?.closest?.('.dialogue[data-ann-fold="true"]');
    if (!line || !root.contains(line)) return;
    const inner = target.closest(INTERACTIVE);
    if (inner && inner !== line && line.contains(inner)) return;
    if (selectingInside(line, event)) return;
    toggleLine(line);
  });
  root.addEventListener("keydown", (event) => {
    const line = event.target instanceof Element && event.target.matches('.dialogue[data-ann-fold="true"]') ? event.target : null;
    if (!line || !root.contains(line)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleLine(line);
    }
  });
}

const FOLD_ATTRS = ["role", "tabindex", "aria-expanded", "aria-controls", "aria-description", "title"];

/** 清掉折叠开关留在台词行上的属性(展开态、重新标注前用)；未设置过时直接跳过以减少 DOM 写入 */
export function clearLineToggle(lineEl) {
  if (lineEl.dataset.annFold !== "true" && !lineEl.classList.contains("ann-foldable")) return;
  for (const name of FOLD_ATTRS) lineEl.removeAttribute(name);
  delete lineEl.dataset.annFold;
  lineEl.classList.remove("ann-foldable", "ann-open");
}

function hasVisibleAnnotation(bar, flags) {
  return (flags.showPerf && bar.classList.contains("has-perf")) ||
    (flags.showScene && bar.classList.contains("has-scene")) ||
    (flags.showSub && bar.classList.contains("has-sub"));
}

function syncAnnotationToggle(lineEl, flags = readBodyFoldFlags()) {
  if (!lineEl.classList.contains("has-ann")) {
    clearLineToggle(lineEl);
    return;
  }
  const bar = getAnnotationBar(lineEl);
  if (!bar || !hasVisibleAnnotation(bar, flags) || !isFoldedByMode(lineEl, flags)) {
    clearLineToggle(lineEl);
    return;
  }
  const expanded = bar.classList.contains("pinned");
  const expandedStr = String(expanded);
  const wasFoldable = lineEl.dataset.annFold === "true";
  if (!wasFoldable) {
    lineEl.dataset.annFold = "true";
    lineEl.classList.add("ann-foldable");
    lineEl.setAttribute("role", "button");
    lineEl.tabIndex = 0;
    lineEl.setAttribute("aria-controls", ensureBarId(bar));
    if (lineEl.hasAttribute("title")) lineEl.removeAttribute("title");
  }
  if (!wasFoldable || lineEl.getAttribute("aria-expanded") !== expandedStr) {
    lineEl.classList.toggle("ann-open", expanded);
    lineEl.setAttribute("aria-expanded", expandedStr);
    lineEl.setAttribute("aria-description", expanded ? "点击收起这句的标注" : "点击展开这句的标注");
  }
}

/** 按全局折叠、我的角色和单行 pinned 状态差量同步台词行的折叠开关。 */
export function syncAnnotationToggles(root = document) {
  const flags = readBodyFoldFlags();
  if (root instanceof Element && root.classList.contains("dialogue")) {
    syncAnnotationToggle(root, flags);
    return;
  }
  const lines = root && typeof root[Symbol.iterator] === "function"
    ? root
    : (root instanceof Document ? (document.getElementById("reader") ?? root) : root).querySelectorAll(".dialogue.has-ann, .dialogue.ann-foldable");
  for (const lineEl of lines) syncAnnotationToggle(lineEl, flags);
}

const QUOTE_SPAN_RE = /“[^”]+”|「[^」]+」/gu;
const WHISPER_STAGE_RE = /耳语|悄悄|低语|轻声细语/u;
const FAR_STAGE_RE = /远喊|大喊|高喊|喊道|隔远喊/u;

/** 把引号里的台词词句标成轻量高亮，方便上麦一眼找到重音词。 */
function appendWithQuotes(parent, text) {
  let cursor = 0;
  for (const match of text.matchAll(QUOTE_SPAN_RE)) {
    const start = match.index;
    if (start > cursor) parent.append(document.createTextNode(text.slice(cursor, start)));
    const kw = document.createElement("span");
    kw.className = "ann-kw";
    kw.textContent = match[0];
    parent.append(kw);
    cursor = start + match[0].length;
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

/** 找引号外第一个间隔号，把「基调 · 抓手」拆出视觉主次。 */
function findToneSplit(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "“" || ch === "‘" || ch === "「") depth++;
    else if ((ch === "”" || ch === "’" || ch === "」") && depth > 0) depth--;
    else if (depth === 0 && ch === "·") return i;
  }
  return -1;
}

function appendPerformanceText(parent, text) {
  const split = findToneSplit(text);
  if (split > 0) {
    const tone = text.slice(0, split).trim();
    const detail = text.slice(split + 1).trim();
    if (tone && detail) {
      const toneEl = document.createElement("span");
      toneEl.className = "ann-tone";
      appendWithQuotes(toneEl, tone);
      const sep = document.createElement("span");
      sep.className = "ann-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = " · ";
      const detailEl = document.createElement("span");
      detailEl.className = "ann-detail";
      appendWithQuotes(detailEl, detail);
      parent.append(toneEl, sep, detailEl);
      return;
    }
  }
  // 无抓手的短基调口令直接突出显示；较长的旧版标注保留平滑排版并高亮引文词。
  if ([...text].length <= 12 && !/[，,；;。！？!?]/u.test(text)) {
    const toneEl = document.createElement("span");
    toneEl.className = "ann-tone";
    appendWithQuotes(toneEl, text);
    parent.append(toneEl);
    return;
  }
  appendWithQuotes(parent, text);
}

function stageCueText(lineEl) {
  const cues = [...lineEl.querySelectorAll(".original-cue")].map((el) => el.textContent ?? "").join(" ");
  if (cues) return cues;
  const raw = lineEl.querySelector(".text")?.textContent ?? "";
  return (raw.match(/[（(][^）)]*[）)]/gu) ?? []).join(" ");
}

function performanceCues(item, lineEl) {
  const cues = [];
  if (item.entry === "cut") cues.push({ text: "抢话", cls: "ann-cue ann-cue-cut", title: "紧接上一句抢话，不留空" });
  else if (item.entry === "beat") cues.push({ text: "停一拍", cls: "ann-cue ann-cue-beat", title: "留一拍空当再开口" });
  if (item.distance === "whisper" || item.distance === "far") {
    const stage = stageCueText(lineEl);
    if (item.distance === "whisper" && !WHISPER_STAGE_RE.test(stage)) {
      cues.push({ text: "耳语", cls: "ann-cue ann-cue-dist", title: "压成耳语音量" });
    } else if (item.distance === "far" && !FAR_STAGE_RE.test(stage)) {
      cues.push({ text: "远喊", cls: "ann-cue ann-cue-dist", title: "隔着距离放声喊" });
    }
  }
  return cues;
}

/**
 * 把标注注入到台词行下方:演(表演指导)/景(场景沉浸)/心(潜台词心理)。
 * scene 与 subtext 允许留白(空串时不渲染该行)。
 */
export function applyAnnotations(lineEls, items) {
  const touched = [];
  for (const [pid, item] of Object.entries(items)) {
    const lineEl = lineEls.get(pid);
    if (!lineEl) continue;
    const perfText = typeof item?.performance === "string" ? item.performance.trim() : "";
    const sceneText = typeof item?.scene === "string" ? item.scene.trim() : "";
    const subText = typeof item?.subtext === "string" ? item.subtext.trim() : "";
    let bar = lineEl.nextElementSibling;
    const existing = Boolean(bar && bar.classList.contains("ann-bar"));
    if (!perfText && !sceneText && !subText) {
      if (existing) bar.remove();
      lineEl.classList.remove("has-ann");
      clearLineToggle(lineEl);
      continue;
    }
    lineEl.classList.add("has-ann");
    if (!existing) {
      bar = document.createElement("div");
      bar.className = "ann-bar";
    } else {
      bar.textContent = "";
    }
    bar.classList.toggle("has-perf", Boolean(perfText));
    bar.classList.toggle("has-scene", Boolean(sceneText));
    bar.classList.toggle("has-sub", Boolean(subText));
    ensureBarId(bar);
    ensureDelegatedToggle(lineEl);
    if (perfText) {
      const perf = annLine("ann-performance", "tag-perf", "演", null);
      for (const cue of performanceCues(item, lineEl)) {
        const badge = document.createElement("span");
        badge.className = cue.cls;
        badge.textContent = cue.text;
        badge.title = cue.title;
        perf.append(badge);
      }
      appendPerformanceText(perf, perfText);
      if (linePlayer && (canPlayLine?.(pid) ?? true)) perf.append(playButton(pid));
      bar.append(perf);
    }
    if (sceneText) bar.append(annLine("ann-scene", "tag-scene", "景", sceneText));
    if (subText) bar.append(annLine("ann-subtext", "tag-sub", "心", subText));
    // 新标注块在拼装完子节点后再一次性挂入 DOM,减少重排次数
    if (!existing) lineEl.after(bar);
    touched.push(lineEl);
  }
  // 流式上屏每条标注都会调一次本函数;只同步受影响的行,全量扫是 O(n²)
  const flags = readBodyFoldFlags();
  for (const lineEl of touched) syncAnnotationToggle(lineEl, flags);
}

/**
 * 示范朗读:main 按 /api/me 的 tts 开关注入 (pid, button) => void;null = 不显示 ▶。
 * canPlay(pid):这句有没有能读出声的字(整句都是括号舞台提示的不给 ▶)。
 */
let linePlayer = null;
let canPlayLine = null;
export function setLinePlayer(fn, { canPlay = null } = {}) {
  linePlayer = typeof fn === "function" ? fn : null;
  canPlayLine = typeof canPlay === "function" ? canPlay : null;
}

function playButton(pid) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ann-play";
  button.textContent = "▶";
  button.title = "按这条指导示范朗读";
  button.setAttribute("aria-label", "按这条指导示范朗读");
  button.onclick = () => linePlayer?.(pid, button);
  return button;
}

function annLine(cls, tagCls, label, text) {
  const div = document.createElement("div");
  div.className = cls;
  const tag = document.createElement("span");
  tag.className = `tag ${tagCls}`;
  tag.textContent = label;
  div.append(tag);
  if (typeof text === "string" && text) div.append(document.createTextNode(text));
  return div;
}

/**
 * 三类开关 + 折叠模式,状态存 localStorage、用 body class 控制显隐。
 * 同一类型可能有多个开关(工具栏快捷开关 + 显示设置面板),用 data-ann-type 归组并保持同步。
 */
const annClasses = { performance: "hide-performance", scene: "hide-scene", subtext: "hide-subtext" };
let prefs;

export function applyAnnPrefsState(next, { persist = false } = {}) {
  prefs = { ...next };
  for (const input of document.querySelectorAll("input[data-ann-type]")) input.checked = prefs[input.dataset.annType];
  for (const [key, cls] of Object.entries(annClasses)) document.body.classList.toggle(cls, !prefs[key]);
  const collapse = document.getElementById("toggle-collapse");
  if (collapse) collapse.checked = prefs.collapsed;
  document.body.classList.toggle("ann-collapsed", prefs.collapsed);
  if (persist) setAnnPrefs(prefs);
  syncAnnotationToggles();
}

export function initAnnotationControls() {
  applyAnnPrefsState(getAnnPrefs());
  for (const input of document.querySelectorAll("input[data-ann-type], #toggle-collapse")) {
    input.onchange = () => applyAnnPrefsState({ ...prefs, [input.dataset.annType ?? "collapsed"]: input.checked }, {
      persist: !document.body.classList.contains("onboarding-demo"),
    });
  }
}
