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

function ensureAnnotationToggle(lineEl, bar) {
  let toggle = lineEl.querySelector(":scope > .ann-toggle");
  if (!toggle) {
    toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "ann-toggle";
    lineEl.append(toggle);
  }

  toggle.setAttribute("aria-controls", ensureBarId(bar));
  // Assigning onclick replaces the previous handler when applyAnnotations runs again.
  toggle.onclick = (event) => {
    event.stopPropagation();
    const activeBar = getAnnotationBar(lineEl);
    if (!activeBar || !isFoldedByMode(lineEl)) return;
    activeBar.classList.toggle("pinned");
    syncAnnotationToggles(lineEl);
  };
  return toggle;
}

function syncAnnotationToggle(lineEl) {
  const toggle = lineEl.querySelector(":scope > .ann-toggle");
  if (!toggle) return;
  const bar = getAnnotationBar(lineEl);
  const available = lineEl.classList.contains("has-ann") && Boolean(bar);
  const foldedByMode = available && isFoldedByMode(lineEl);
  const expanded = available && (!foldedByMode || bar.classList.contains("pinned"));

  toggle.hidden = !foldedByMode;
  toggle.setAttribute("aria-expanded", String(expanded));
  toggle.textContent = expanded ? "▾" : "▸";

  if (bar) toggle.setAttribute("aria-controls", ensureBarId(bar));
  else toggle.removeAttribute("aria-controls");

  const role = lineEl.dataset.role?.trim();
  const target = role ? `「${role}」的台词标注` : "这句台词的标注";
  const label = `${expanded ? "收起" : "展开"}${target}`;
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
}

/** 按全局折叠、我的角色和单行 pinned 状态同步标注按钮。 */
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
    lineEl.removeAttribute("tabindex");
    lineEl.removeAttribute("role");
    lineEl.removeAttribute("aria-label");
    let bar = lineEl.nextElementSibling;
    if (!bar || !bar.classList.contains("ann-bar")) {
      bar = document.createElement("div");
      bar.className = "ann-bar";
      lineEl.after(bar);
    }
    ensureAnnotationToggle(lineEl, bar);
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
