import { getAnnPrefs, setAnnPrefs } from "./settings.js";

/**
 * 把标注注入到台词行下方:演(表演指导)/景(场景沉浸)/心(潜台词心理)。
 * items: { 段落id: {performance, scene, subtext} }
 */
export function applyAnnotations(lineEls, items) {
  for (const [pid, item] of Object.entries(items)) {
    const lineEl = lineEls.get(pid);
    if (!lineEl) continue;
    lineEl.classList.add("has-ann");
    let bar = lineEl.nextElementSibling;
    if (!bar || !bar.classList.contains("ann-bar")) {
      bar = document.createElement("div");
      bar.className = "ann-bar";
      lineEl.after(bar);
      // 折叠态(全局折叠,或选了我的角色后其他角色折叠)点击台词行,临时展开/收起该行标注
      lineEl.addEventListener("click", () => {
        const collapsed = document.body.classList.contains("ann-collapsed");
        const mineFolded =
          document.body.classList.contains("has-mine") && !lineEl.classList.contains("mine");
        if (collapsed || mineFolded) bar.classList.toggle("pinned");
      });
    }
    bar.textContent = "";
    bar.append(
      annLine("ann-performance", "tag-perf", "演", item.performance),
      annLine("ann-scene", "tag-scene", "景", item.scene),
      annLine("ann-subtext", "tag-sub", "心", item.subtext),
    );
  }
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

/** 三类开关 + 折叠模式,状态存 localStorage、用 body class 控制显隐 */
export function initAnnotationControls() {
  const prefs = getAnnPrefs();
  const bindings = [
    ["toggle-performance", "performance", "hide-performance"],
    ["toggle-scene", "scene", "hide-scene"],
    ["toggle-subtext", "subtext", "hide-subtext"],
  ];
  for (const [inputId, key, bodyCls] of bindings) {
    const input = document.getElementById(inputId);
    input.checked = prefs[key];
    document.body.classList.toggle(bodyCls, !prefs[key]);
    input.onchange = () => {
      prefs[key] = input.checked;
      document.body.classList.toggle(bodyCls, !input.checked);
      setAnnPrefs(prefs);
    };
  }
  const collapse = document.getElementById("toggle-collapse");
  collapse.checked = prefs.collapsed;
  document.body.classList.toggle("ann-collapsed", prefs.collapsed);
  collapse.onchange = () => {
    prefs.collapsed = collapse.checked;
    document.body.classList.toggle("ann-collapsed", collapse.checked);
    setAnnPrefs(prefs);
  };
}
