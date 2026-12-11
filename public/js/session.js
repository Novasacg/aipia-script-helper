const READER = "pia.token";
const ADMIN = "pia.adminSession";
const LEGACY_ADMIN = "pia.adminToken";
const SHELF_CACHE = "pia.shelfCache.v1";
const SHELF_CACHE_META = "pia.shelfCacheMeta";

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
  await Promise.allSettled(tokens.map((token) => fetch("/api/logout", {
    method: "POST", headers: { authorization: `Bearer ${token}` }, keepalive: true,
  }).catch(() => {})));
}

export function clearAllSessions() {
  for (const key of [READER, ADMIN, LEGACY_ADMIN, SHELF_CACHE, SHELF_CACHE_META]) write(key, "");
}
