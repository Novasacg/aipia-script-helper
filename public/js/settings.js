const get = (key, fallback) => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
};
const set = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 隐私模式/存满时放弃记忆,不影响当前页面 */
  }
};

export const getToken = () => get("pia.token", "");
export const setToken = (token) => set("pia.token", token);

export const getMyRoles = (scriptId) => get(`pia.myRoles.${scriptId}`, []);
export const setMyRoles = (scriptId, roles) => set(`pia.myRoles.${scriptId}`, roles);

export const getAnnPrefs = () =>
  get("pia.annPrefs", { performance: true, scene: true, subtext: true, collapsed: false });
export const setAnnPrefs = (prefs) => set("pia.annPrefs", prefs);

/** 宽屏右侧分析栏是否展开(窄屏是按需弹出的面板,不记忆) */
export const getAnalysisOpen = () => get("pia.analysisOpen", true) !== false;
export const setAnalysisOpen = (open) => set("pia.analysisOpen", Boolean(open));

/** 最近打开时间:书架按它排序,刚读过的在最上面 */
const RECENT_KEY = "pia.recent";
const RECENT_MAX = 200;
export const getRecent = () => {
  const value = get(RECENT_KEY, {});
  return value && typeof value === "object" ? value : {};
};
export function touchRecent(scriptId) {
  const recent = getRecent();
  recent[scriptId] = Date.now();
  const kept = Object.entries(recent).sort((a, b) => b[1] - a[1]).slice(0, RECENT_MAX);
  set(RECENT_KEY, Object.fromEntries(kept));
}
export function forgetRecent(scriptId) {
  const recent = getRecent();
  if (!(scriptId in recent)) return;
  delete recent[scriptId];
  set(RECENT_KEY, recent);
}

/** 阅读位置:{ i: 视口顶部的段落号, p: 进度百分比 } */
export const getReadPos = (scriptId) => {
  const pos = get(`pia.pos.${scriptId}`, null);
  return pos && Number.isFinite(pos.i) ? pos : null;
};
export const setReadPos = (scriptId, pos) => set(`pia.pos.${scriptId}`, pos);
