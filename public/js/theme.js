/**
 * 主题:auto(跟随系统) / light / dark 三态,记忆到 localStorage。
 * 实际生效值(light|dark)写到 <html data-theme>;head 内联脚本已先行设过一次防闪。
 */
const KEY = "pia.theme";
const mq = () => matchMedia("(prefers-color-scheme: dark)");

export const getTheme = () => localStorage.getItem(KEY) || "auto";

const resolved = (t) => (t === "dark" || (t === "auto" && mq().matches) ? "dark" : "light");

function apply(t) {
  document.documentElement.setAttribute("data-theme", resolved(t));
}

/**
 * 绑定切换按钮:点击在 auto→light→dark 间循环;auto 时跟随系统并监听系统切换。
 * showLabel=true 按钮显示「图标 文字」,否则只显示图标。
 */
export function initThemeToggle(btn, showLabel = false) {
  const meta = { auto: ["🖥️", "跟随系统"], light: ["☀️", "浅色"], dark: ["🌙", "深色"] };
  const render = () => {
    const t = getTheme();
    const [icon, label] = meta[t];
    btn.textContent = showLabel ? `${icon} ${label}` : icon;
    btn.title = `主题:${label} · 点击切换`;
  };
  apply(getTheme());
  render();
  btn.onclick = (e) => {
    e.preventDefault();
    const order = ["auto", "light", "dark"];
    const next = order[(order.indexOf(getTheme()) + 1) % 3];
    localStorage.setItem(KEY, next);
    apply(next);
    render();
  };
  mq().addEventListener("change", () => {
    if (getTheme() === "auto") apply("auto");
  });
}
