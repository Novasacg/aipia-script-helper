const highlightTimers = new WeakMap();

const defaultClock = {
  setTimeout: (callback, delay) => setTimeout(callback, delay),
  clearTimeout: (timer) => clearTimeout(timer),
};

/**
 * 把分析证据定位到正文并重触高亮。
 * 长正文使用 content-visibility 时，smooth scroll 会基于估算高度计算终点，
 * 实际布局展开后可能离目标很远；同步锚点跳转可让浏览器先落实目标布局。
 */
export function focusEvidenceTarget(target, clock = defaultClock) {
  const oldTimer = highlightTimers.get(target);
  if (oldTimer) clock.clearTimeout(oldTimer);

  target.scrollIntoView({ behavior: "auto", block: "center" });
  target.classList.remove("evidence-target");
  // 目标已经进入视口后再重触动画，避免长距离跳转消耗掉高亮时间。
  void target.offsetWidth;
  target.classList.add("evidence-target");

  const timer = clock.setTimeout(() => {
    target.classList.remove("evidence-target");
    highlightTimers.delete(target);
  }, 2_400);
  highlightTimers.set(target, timer);
}
