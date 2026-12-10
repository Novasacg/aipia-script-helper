/**
 * 主题:auto(跟随系统) / light / dark 三态,记忆到 localStorage。
 * 实际生效值(light|dark)写到 <html data-theme>;head 内联脚本已先行设过一次防闪。
 */
const KEY = "pia.theme";
const EVENT = "pia-theme";
const darkMq = matchMedia("(prefers-color-scheme: dark)");
const ORDER = ["auto", "light", "dark"];
let memTheme = null;

export const getTheme = () => {
  if (memTheme && ORDER.includes(memTheme)) return memTheme;
  try {
    const t = localStorage.getItem(KEY);
    return ORDER.includes(t) ? t : "auto";
  } catch {
    return "auto";
  }
};

const resolved = (t) => (t === "dark" || (t === "auto" && darkMq.matches) ? "dark" : "light");

function apply(t) {
  document.documentElement.setAttribute("data-theme", resolved(t));
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.content = t === "auto" ? "light dark" : t;
}

function setTheme(t) {
  try {
    localStorage.setItem(KEY, t);
    memTheme = null;
  } catch {
    /* 隐私模式写不进去也保留本页内存状态,避免再次点击卡在原地 */
    memTheme = t;
  }
  apply(t);
  document.dispatchEvent(new CustomEvent(EVENT, { detail: t }));
}

let systemListening = false;
function followSystem() {
  apply(getTheme());
  if (systemListening) return;
  systemListening = true;
  darkMq.addEventListener("change", () => {
    if (getTheme() === "auto") apply("auto");
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== KEY && event.key !== null) return;
    memTheme = null;
    const t = getTheme();
    apply(t);
    document.dispatchEvent(new CustomEvent(EVENT, { detail: t }));
  });
}

const svg = (body) =>
  `<svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24">${body}</svg>`;
const ICONS = {
  auto: svg('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
  light: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  dark: svg('<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z"/>'),
};
const LABELS = { auto: "跟随系统", light: "浅色", dark: "深色" };

/**
 * 绑定切换按钮(管理后台用):点击在 auto→light→dark 间循环。
 * showLabel=true 按钮显示「图标 文字」,否则只显示图标。
 */
export function initThemeToggle(btn, showLabel = false, signal) {
  const render = () => {
    const t = getTheme();
    btn.innerHTML = showLabel ? `${ICONS[t]}<span>${LABELS[t]}</span>` : ICONS[t];
    btn.title = `主题:${LABELS[t]} · 点击切换`;
    btn.setAttribute("aria-label", `切换主题(当前:${LABELS[t]})`);
  };
  followSystem();
  render();
  btn.onclick = (e) => {
    e.preventDefault();
    setTheme(ORDER[(ORDER.indexOf(getTheme()) + 1) % ORDER.length]);
  };
  document.addEventListener(EVENT, render, { signal });
}

/** 把每个 .theme-seg 渲染成「跟随系统 / 浅色 / 深色」三段选择,多处实例保持同步 */
export function initThemeSegments(root = document) {
  const groups = [...root.querySelectorAll(".theme-seg")];
  const render = () => {
    const t = getTheme();
    for (const group of groups) {
      for (const btn of group.querySelectorAll("button")) {
        const on = btn.dataset.theme === t;
        btn.setAttribute("aria-checked", String(on));
        btn.tabIndex = on ? 0 : -1;
      }
    }
  };
  for (const group of groups) {
    group.textContent = "";
    for (const t of ORDER) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "radio");
      btn.dataset.theme = t;
      btn.textContent = LABELS[t];
      btn.onclick = () => setTheme(t);
      group.append(btn);
    }
    // 单选组的方向键习惯:左右/上下/Home/End 切换并立即生效
    group.addEventListener("keydown", (event) => {
      let next = null;
      if (event.key === "Home") next = ORDER[0];
      else if (event.key === "End") next = ORDER.at(-1);
      else {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
        if (!step) return;
        next = ORDER[(ORDER.indexOf(getTheme()) + step + ORDER.length) % ORDER.length];
      }
      event.preventDefault();
      setTheme(next);
      group.querySelector(`[data-theme="${next}"]`)?.focus();
    });
  }
  followSystem();
  render();
  document.addEventListener(EVENT, render);
}
