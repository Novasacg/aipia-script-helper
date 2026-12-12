const READER = "pia.token";
const ADMIN = "pia.adminSession";
const LEGACY_ADMIN = "pia.adminToken";
const SHELF_CACHE = "pia.shelfCache.v1";
const SHELF_CACHE_META = "pia.shelfCacheMeta";

/** 与 index.html 内联脚本一致的 32 位 FNV-1a 会话指纹,仅用于隔离不同账号的本地书架快照。 */
export function tokenSignature(token) {
  if (typeof token !== "string" || !token) return "";
  let sig = 2166136261;
  for (let i = 0; i < token.length; i++) {
    sig ^= token.charCodeAt(i);
    sig = Math.imul(sig, 16777619);
  }
  return (sig >>> 0).toString(36);
}

// 仅保留当前标签页、当前会话确认过的账号，用于过期后同账号续读。
const ACCOUNT = "pia.sessionAccount";
const RESUME = "pia.expiredReader";
export function rememberAccount(me) {
  try {
    sessionStorage.setItem(ACCOUNT, JSON.stringify({ sig: tokenSignature(getReaderToken()), slug: me.slug }));
  } catch {}
}

export function saveExpiredReader() {
  try {
    sessionStorage.removeItem(RESUME);
    const account = JSON.parse(sessionStorage.getItem(ACCOUNT));
    const hash = location.hash;
    if (account?.slug && account.sig === tokenSignature(getReaderToken()) && /^#[\w-]{1,64}$/.test(hash)) {
      sessionStorage.setItem(RESUME, JSON.stringify({ slug: account.slug, hash }));
    }
  } catch {}
}

export function takeExpiredReader() {
  try {
    const raw = sessionStorage.getItem(RESUME);
    sessionStorage.removeItem(RESUME);
    const saved = JSON.parse(raw);
    return saved?.slug && /^#[\w-]{1,64}$/.test(saved.hash) ? saved : null;
  } catch { return null; }
}

function read(key) {
  try { return localStorage.getItem(key) || ""; }
  catch { return ""; }
}

function write(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function getReaderToken() {
  try {
    const token = JSON.parse(read(READER));
    return typeof token === "string" ? token : "";
  } catch { return ""; }
}

export function setReaderToken(token) {
  write(READER, typeof token === "string" && token ? JSON.stringify(token) : "");
}

export function getStoredAdminSessionOnly() {
  const current = read(ADMIN);
  if (current) return current;
  const legacy = read(LEGACY_ADMIN);
  if (legacy) setAdminToken(legacy);
  return legacy;
}

export function setAdminToken(token) {
  if (write(ADMIN, token)) write(LEGACY_ADMIN, "");
}

export function getAdminToken() {
  return getStoredAdminSessionOnly() || getReaderToken();
}

export function getAnyTokens() {
  return [...new Set([getStoredAdminSessionOnly(), getReaderToken()].filter(Boolean))];
}

export function isSessionStorageKey(key) {
  return key === null || key === READER || key === ADMIN || key === LEGACY_ADMIN;
}

export async function logoutAllSessions() {
  const tokens = getAnyTokens();
  clearAllSessions();
  const sent = Promise.allSettled(tokens.map((token) => fetch("/api/logout", {
    method: "POST", headers: { authorization: `Bearer ${token}` }, keepalive: true,
  })));
  let timer;
  try {
    await Promise.race([sent, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function clearAllSessions() {
  try {
    sessionStorage.removeItem(ACCOUNT);
    sessionStorage.removeItem(RESUME);
  } catch {}
  for (const key of [READER, ADMIN, LEGACY_ADMIN, SHELF_CACHE, SHELF_CACHE_META]) write(key, "");
}
