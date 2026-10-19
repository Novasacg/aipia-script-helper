/**
 * 正文显示偏好:字号(13–22px)与加粗,均记忆到 localStorage。
 * 字号通过 <html> 的 --reader-fs 变量驱动(#reader 内正文用 em 按比例缩放);
 * 加粗通过 body.reader-bold 给正文描边增重(宋体只有 Regular/Bold 两档,Bold 已是默认,
 * 故用 text-stroke 做比字重更明显的加粗)。
 */
const KEY = "pia.readerFontSize";
const MIN = 13;
const MAX = 22;
// Only the default follows available space. An explicit reading preference wins.
const mobileScreen = matchMedia("(max-width: 768px)");
const compactScreen = matchMedia("(max-width: 1440px), (max-height: 800px)");
const defaultFontSize = () => mobileScreen.matches ? 16 : compactScreen.matches ? 14 : 15;
const BOLD_KEY = "pia.readerBold";

const clamp = (n) => Math.min(MAX, Math.max(MIN, n));

export const getReaderFontSize = () => {
  const v = parseInt(localStorage.getItem(KEY), 10);
  return Number.isFinite(v) ? clamp(v) : defaultFontSize();
};

const applyFontSize = (fs) => document.documentElement.style.setProperty("--reader-fs", fs + "px");

export const getReaderBold = () => localStorage.getItem(BOLD_KEY) === "1";

const applyBold = (on) => document.body.classList.toggle("reader-bold", on);

// 模块加载即应用记忆值(早于控件绑定,避免正文先用默认值再跳一下)
applyFontSize(getReaderFontSize());
applyBold(getReaderBold());

/** 绑定字号 A− / A+ 按钮与当前值显示;缺控件(旧缓存页面)时静默跳过 */
export function initReaderFontSize(decBtn, incBtn, label) {
  const render = () => {
    const fs = getReaderFontSize();
    applyFontSize(fs);
    if (label) label.textContent = fs;
    decBtn.disabled = fs <= MIN;
    incBtn.disabled = fs >= MAX;
  };
  const set = (fs) => {
    localStorage.setItem(KEY, clamp(fs));
    render();
  };
  render();
  mobileScreen.addEventListener("change", render);
  compactScreen.addEventListener("change", render);
  decBtn.onclick = () => set(getReaderFontSize() - 1);
  incBtn.onclick = () => set(getReaderFontSize() + 1);
}

/** 绑定加粗切换按钮:点击在 正常 / 加粗 间切换并记忆 */
export function initReaderBold(btn) {
  const render = () => {
    const on = getReaderBold();
    applyBold(on);
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  };
  render();
  btn.onclick = () => {
    localStorage.setItem(BOLD_KEY, getReaderBold() ? "0" : "1");
    render();
  };
}
