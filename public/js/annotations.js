import { getAnnPrefs, setAnnPrefs } from "./settings.js?v=2";

let annotationBarSeq = 0;

function ensureBarId(bar) {
  if (bar.id) return bar.id;
  let id;
  do {
    id = `ann-bar-${++annotationBarSeq}`;
  } while (document.getElementById(id));
  bar.id = id;
  return id;
}

function getAnnotationBar(lineEl) {
  const bar = lineEl.nextElementSibling;
  return bar?.classList.contains("ann-bar") ? bar : null;
}

function isFoldedByMode(lineEl) {
  return document.body.classList.contains("ann-collapsed") ||
    (document.body.classList.contains("has-mine") && !lineEl.classList.contains("mine"));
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
 * 点一下展开这句的标注，再点收起;键盘 Tab 聚焦后 Enter/空格切换。
 * 只在折叠态生效;展开态时台词行恢复为普通文本。
 */
function ensureLineToggle(lineEl, bar) {
  lineEl.querySelector(":scope > .ann-toggle")?.remove(); // 旧版行尾按钮
  ensureBarId(bar);
  // 赋值 onclick/onkeydown 会替换旧处理器,applyAnnotations 重复调用也只有一份
  lineEl.onclick = (event) => {
    if (lineEl.dataset.annFold !== "true") return;
    const inner = event.target instanceof Element ? event.target.closest(INTERACTIVE) : null;
    if (inner && lineEl.contains(inner)) return;
    if (selectingInside(lineEl, event)) return;
    toggleLine(lineEl);
  };
  lineEl.onkeydown = (event) => {
    if (lineEl.dataset.annFold !== "true" || event.target !== lineEl) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleLine(lineEl);
    }
  };
}

const FOLD_ATTRS = ["role", "tabindex", "aria-expanded", "aria-controls", "aria-description", "title"];

/** 清掉折叠开关留在台词行上的属性(展开态、重新标注前用) */
export function clearLineToggle(lineEl) {
  for (const name of FOLD_ATTRS) lineEl.removeAttribute(name);
  delete lineEl.dataset.annFold;
  lineEl.classList.remove("ann-foldable", "ann-open");
}

function syncAnnotationToggle(lineEl) {
  lineEl.querySelector(":scope > .ann-toggle")?.remove();
  const bar = getAnnotationBar(lineEl);
  const available = lineEl.classList.contains("has-ann") && Boolean(bar);
  if (!available || !isFoldedByMode(lineEl)) {
    clearLineToggle(lineEl);
    return;
  }
  const expanded = bar.classList.contains("pinned");
  lineEl.dataset.annFold = "true";
  lineEl.classList.add("ann-foldable");
  lineEl.classList.toggle("ann-open", expanded);
  lineEl.setAttribute("role", "button");
  lineEl.tabIndex = 0;
  lineEl.setAttribute("aria-expanded", String(expanded));
  lineEl.setAttribute("aria-controls", ensureBarId(bar));
  const hint = expanded ? "点击收起这句的标注" : "点击展开这句的标注";
  lineEl.setAttribute("aria-description", hint);
  lineEl.removeAttribute("title"); // 不弹悬停提示:折叠行在视觉上和普通台词一样
}

/** 按全局折叠、我的角色和单行 pinned 状态同步台词行的折叠开关。 */
export function syncAnnotationToggles(root = document) {
  if (root instanceof Element && root.classList.contains("dialogue")) {
    syncAnnotationToggle(root);
    return;
  }
  for (const lineEl of root.querySelectorAll(".dialogue")) syncAnnotationToggle(lineEl);
}

/**
 * 把标注注入到台词行下方:演(表演指导)/景(场景沉浸)/心(潜台词心理)。
 * items: { 段落id: {performance, scene, subtext} }
 */
export function applyAnnotations(lineEls, items) {
  const touched = [];
  for (const [pid, item] of Object.entries(items)) {
    const lineEl = lineEls.get(pid);
    if (!lineEl) continue;
    lineEl.classList.add("has-ann");
    lineEl.removeAttribute("aria-label");
    let bar = lineEl.nextElementSibling;
    if (!bar || !bar.classList.contains("ann-bar")) {
      bar = document.createElement("div");
      bar.className = "ann-bar";
      lineEl.after(bar);
    }
    ensureLineToggle(lineEl, bar);
    bar.textContent = "";
    bar.append(
      annLine("ann-performance", "tag-perf", "演", item.performance),
      annLine("ann-scene", "tag-scene", "景", item.scene),
      annLine("ann-subtext", "tag-sub", "心", item.subtext),
    );
    touched.push(lineEl);
  }
  // 流式上屏每条标注都会调一次本函数;只同步受影响的行,全量扫是 O(n²)
  for (const lineEl of touched) syncAnnotationToggle(lineEl);
}

function annLine(cls, tagCls, label, text) {
  const div = document.createElement("div");
  div.className = cls;
  const tag = document.createElement("span");
  tag.className = `tag ${tagCls}`;
  tag.textContent = label;
  div.append(tag, document.createTextNode(text));
  return div;
}

/**
 * 三类开关 + 折叠模式,状态存 localStorage、用 body class 控制显隐。
 * 同一类型可能有多个开关(工具栏快捷开关 + 显示设置面板),用 data-ann-type 归组并保持同步。
 */
export function initAnnotationControls() {
  const prefs = getAnnPrefs();
  const bodyClass = { performance: "hide-performance", scene: "hide-scene", subtext: "hide-subtext" };
  for (const [key, bodyCls] of Object.entries(bodyClass)) {
    const inputs = [...document.querySelectorAll(`input[data-ann-type="${key}"]`)];
    document.body.classList.toggle(bodyCls, !prefs[key]);
    for (const input of inputs) {
      input.checked = prefs[key];
      input.onchange = () => {
        prefs[key] = input.checked;
        for (const other of inputs) other.checked = input.checked;
        document.body.classList.toggle(bodyCls, !input.checked);
        setAnnPrefs(prefs);
      };
    }
  }
  const collapse = document.getElementById("toggle-collapse");
  if (!collapse) {
    console.warn("元素缺失,跳过折叠开关: #toggle-collapse");
    return;
  }
  collapse.checked = prefs.collapsed;
  document.body.classList.toggle("ann-collapsed", prefs.collapsed);
  syncAnnotationToggles();
  collapse.onchange = () => {
    prefs.collapsed = collapse.checked;
    document.body.classList.toggle("ann-collapsed", collapse.checked);
    setAnnPrefs(prefs);
    syncAnnotationToggles();
  };
}
