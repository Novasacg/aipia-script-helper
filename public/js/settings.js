import { getReaderToken, setReaderToken } from "./session.js?v=4";

const memStore = new Map();

const get = (key, fallback) => {
  if (memStore.has(key)) return memStore.get(key);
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
    memStore.delete(key);
  } catch {
    /* 隐私模式/存满时改用内存暂存,保证本页交互一致 */
    memStore.set(key, value);
  }
};

export { getReaderToken as getToken };
// 旧版记录没有账号字段。仅升级时已登录的账号可以沿用它们。
const LEGACY_OWNER = "pia.reading.legacyOwner";
let readingPrefix = "";
let ownsLegacyReading = false;
export function setReadingAccount(account) {
  readingPrefix = `pia.reader:${encodeURIComponent(account)}:`;
  if (get(LEGACY_OWNER, null) === null) set(LEGACY_OWNER, account);
  ownsLegacyReading = get(LEGACY_OWNER, null) === account;
  // 阅读进度与最近阅读已迁移至云端书架,每个账号仅清理一次浏览器遗留的旧本地进度键
  try {
    const cleanedKey = `pia.reading.cleaned:${encodeURIComponent(account)}`;
    if (localStorage.getItem(cleanedKey) !== "1") {
      const posPrefix = readingPrefix + "pos.";
      const recentKey = readingPrefix + "recent";
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (!k) continue;
        if (k === recentKey || k.startsWith(posPrefix) || k === "pia.recent" || k.startsWith("pia.pos.")) {
          localStorage.removeItem(k);
        }
      }
      localStorage.setItem(cleanedKey, "1");
    }
  } catch {
    /* 隐私模式等受限环境忽略 */
  }
}
export function setToken(token) {
  if (get(LEGACY_OWNER, null) === null) set(LEGACY_OWNER, false);
  setReaderToken(token);
}
function readPersonal(key, fallback) {
  if (!readingPrefix) return fallback;
  return get(readingPrefix + key, null) ?? (ownsLegacyReading ? get("pia." + key, fallback) : fallback);
}

export function getMyRoles(scriptId) {
  const roles = readPersonal(`myRoles.${scriptId}`, []);
  return Array.isArray(roles) ? roles.filter(role => typeof role === "string" && role) : [];
}
export const setMyRoles = (scriptId, roles) => set(readingPrefix + `myRoles.${scriptId}`, roles);

export function getAnnPrefs() {
  const prefs = get("pia.annPrefs", null);
  const defaults = { performance: true, scene: true, subtext: true, collapsed: false };
  for (const key of Object.keys(defaults)) {
    if (typeof prefs?.[key] === "boolean") defaults[key] = prefs[key];
  }
  return defaults;
}
export const setAnnPrefs = (prefs) => set("pia.annPrefs", prefs);

/** 宽屏右侧分析栏是否展开(窄屏是按需弹出的面板,不记忆) */
export const getAnalysisOpen = () => get("pia.analysisOpen", true) !== false;
export const setAnalysisOpen = (open) => set("pia.analysisOpen", Boolean(open));

const voiceStorageKey = (scriptId) => `pia.voices.${scriptId}`;
const speedStorageKey = (scriptId) => `pia.voiceSpeeds.${scriptId}`;

function loadVoiceChoices(key, valid) {
  if (memStore.has(key)) {
    const mem = memStore.get(key);
    return mem && typeof mem === "object" ? Object.fromEntries(Object.entries(mem).filter(([, value]) => valid(value))) : {};
  }
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter(([, value]) => valid(value)));
  } catch {
    return {};
  }
}

function saveVoiceChoices(key, choices) {
  try {
    if (Object.keys(choices).length) localStorage.setItem(key, JSON.stringify(choices));
    else localStorage.removeItem(key);
    memStore.delete(key);
  } catch {
    /* 隐私模式/存满时内存暂存,本次打开仍按选的读 */
    memStore.set(key, { ...choices });
  }
}

export const getRoleVoices = (scriptId) => loadVoiceChoices(voiceStorageKey(scriptId), (id) => typeof id === "string" && id);
/** 不在服务端档位里的语速服务端按 1 倍速读,这里不用核对 */
export const getRoleSpeeds = (scriptId) => loadVoiceChoices(speedStorageKey(scriptId), (speed) => Number.isFinite(speed) && speed > 0 && speed !== 1);
export const saveRoleVoices = (scriptId, choices) => saveVoiceChoices(voiceStorageKey(scriptId), choices);
export const saveRoleSpeeds = (scriptId, speeds) => saveVoiceChoices(speedStorageKey(scriptId), speeds);
