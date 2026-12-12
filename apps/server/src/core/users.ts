import type { AppConfig } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import { sha256Hex } from "./hash.ts";
import { ScopedSerialLock } from "./serial-lock.ts";
import { deleteOnboardingData } from "./onboarding.ts";
import { deleteUserSuggestions } from "./tag-suggestions.ts";
import { AccountUnavailableError, withAccountLifecycle } from "./account-lifecycle.ts";
import { deleteBookmarkletData, resolveBookmarkletCredential, revokeBookmarkletToken } from "./bookmarklet-token.ts";
import { isExpired, isSessionToken, LEGACY_SESSION_KEY_PREFIX, legacySessionKey, sessionKey } from "./session-key.ts";

export interface UserRecord {
  credentialVersion?: number;
  slug: string;
  /** 登录用户名(唯一) */
  name: string;
  passwordHash: string;
  salt: string;
  /** null/undefined = 用全局默认标注每日上限 */
  dailyLimit: number | null;
  /** null/undefined = 用全局默认剧本分析每日上限 */
  analysisLimit?: number | null;
  /** null/undefined = 用全局默认文件导入每日上限 */
  uploadLimit?: number | null;
  enabled: boolean;
  isAdmin: boolean;
  createdAt: string;
}

/** 鉴权后的请求身份 */
export interface Identity {
  authMethod?: "session" | "shared" | "bookmarklet";
  credentialVersion?: number;
  slug: string;
  name: string;
  isAdmin: boolean;
  /** null = 用全局默认标注上限 */
  dailyLimit: number | null;
  /** null = 用全局默认剧本分析上限 */
  analysisLimit: number | null;
  /** null = 用全局默认文件导入上限 */
  uploadLimit: number | null;
}

interface SessionRecord {
  credentialVersion?: number;
  slug: string;
  createdAt: string;
  expiresAt: string;
}

const SESSION_TTL_MS = 90 * 24 * 3600 * 1000; // 90 天

const userKey = (slug: string) => `user:${slug}`;
const retiredUserKey = async (slug: string) => `retired-user:${await sha256Hex(slug)}`;

/* ── 密码哈希(PBKDF2-SHA256,WebCrypto,Node/Workers 通用) ── */

const toHex = (buf: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(buf as ArrayBuffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hashPassword(password: string, saltHex: string): Promise<string> {
  const salt = new Uint8Array(saltHex.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" },
    keyMaterial,
    256,
  );
  return toHex(bits);
}

/** 常数时间比较,避免时序侧信道。长度不同时仍扫完较长串,降低长度泄漏。 */
function timingSafeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    const ac = i < a.length ? a.charCodeAt(i) : 0;
    const bc = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ac ^ bc;
  }
  return diff === 0;
}

function randomHex(bytes: number): string {
  return toHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export const normalizeUsername = (name: string): string => name.normalize("NFKC").trim().toLowerCase();
const RESERVED_SLUGS = new Set(["__shared__", "__system__", "__admin__", "__anonymous__", "__guest__"]);

function slugify(name: string): string {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (base) return base.slice(0, 24);
  let h = 5381;
  for (let i = 0; i < name.length; i++) h = ((h * 33) ^ name.charCodeAt(i)) >>> 0;
  return `u${h.toString(16)}`;
}

/* ── 用户增删改查 ── */

/** 进程内串行化用户写操作,避免并发建号重名/并发改管理员锁死后台 */
const userWriteLocks = new ScopedSerialLock<KVStore, "users">();

async function withUserWriteLock<T>(store: KVStore, operation: () => Promise<T>): Promise<T> {
  return userWriteLocks.run(store, "users", async () => {
    try {
      return await operation();
    } catch (error) {
      // 写入可能已提交。下次读取从权威记录重建。
      nameIndexes.delete(store);
      throw error;
    }
  });
}

function isEnabledAdmin(user: Pick<UserRecord, "enabled" | "isAdmin">): boolean {
  return user.enabled && user.isAdmin;
}

async function countEnabledAdmins(store: KVStore, exceptSlug?: string): Promise<number> {
  const users = await listUsers(store);
  return users.filter((u) => u.slug !== exceptSlug && isEnabledAdmin(u)).length;
}

export async function listUsers(store: KVStore): Promise<UserRecord[]> {
  const keys = await store.list("user:");
  const records = await Promise.all(keys.map((key) => getJson<UserRecord>(store, key)));
  const users = records.filter((u): u is UserRecord => Boolean(u));
  users.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  return users;
}

// 只缓存名称和 slug，历史等价重名保留全部原名，密码和状态每次都读用户记录。
type NameIndex = Map<string, Map<string, string>>;
const nameIndexes = new WeakMap<KVStore, NameIndex>();

function indexUser(index: NameIndex, user: UserRecord) {
  const key = normalizeUsername(user.name);
  const names = index.get(key) ?? new Map<string, string>();
  names.set(user.name, user.slug);
  index.set(key, names);
}

function unindexUser(index: NameIndex, name: string) {
  const key = normalizeUsername(name);
  const names = index.get(key);
  names?.delete(name);
  if (!names?.size) index.delete(key);
}

/** 冷启动在用户写锁内执行，避免建索引时漏掉并发变更。 */
async function loadIndexLocked(store: KVStore): Promise<NameIndex> {
  const hit = nameIndexes.get(store);
  if (hit) return hit;
  const index: NameIndex = new Map();
  for (const user of await listUsers(store)) indexUser(index, user);
  nameIndexes.set(store, index);
  return index;
}

async function loginUser(store: KVStore, name: string): Promise<UserRecord | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const index = nameIndexes.get(store) ?? await withUserWriteLock(store, () => loadIndexLocked(store));
    const names = index.get(normalizeUsername(name));
    const slug = names?.get(name) ?? (names?.size === 1 ? names.values().next().value : undefined);
    if (!slug) return null;
    const user = await getJson<UserRecord>(store, userKey(slug));
    if (user?.slug === slug && names?.get(user.name) === slug) return user;
    if (nameIndexes.get(store) === index) nameIndexes.delete(store);
  }
  return null;
}

export interface CreateUserInput {
  name: string;
  password: string;
  dailyLimit: number | null;
  analysisLimit?: number | null;
  uploadLimit?: number | null;
  isAdmin: boolean;
}

export async function createUser(
  store: KVStore,
  input: CreateUserInput,
): Promise<UserRecord | { error: string }> {
  return withUserWriteLock(store, async () => {
    const name = input.name.trim();
    if (!name) return { error: "用户名不能为空" };
    if (input.password.length < 6) return { error: "密码至少 6 位" };
    if (name.length > 128) return { error: "用户名最多 128 个字符" };
    const index = await loadIndexLocked(store);
    if (index.has(normalizeUsername(name))) return { error: "已存在同名用户" };
    let slug = slugify(name);
    while (RESERVED_SLUGS.has(slug) || await store.get(userKey(slug)) !== null || await store.get(await retiredUserKey(slug))) {
      slug = `${slug}x`;
    }
    const salt = randomHex(16);
    const user: UserRecord = {
      slug,
      name,
      credentialVersion: 0,
      passwordHash: await hashPassword(input.password, salt),
      salt,
      dailyLimit: input.dailyLimit,
      analysisLimit: input.analysisLimit ?? null,
      uploadLimit: input.uploadLimit ?? null,
      enabled: true,
      isAdmin: input.isAdmin,
      createdAt: new Date().toISOString(),
    };
    await putJson(store, userKey(slug), user);
    indexUser(index, user);
    return user;
  });
}

export async function updateUser(
  store: KVStore,
  slug: string,
  patch: {
    name?: string;
    dailyLimit?: number | null;
    analysisLimit?: number | null;
    uploadLimit?: number | null;
    enabled?: boolean;
    password?: string;
    isAdmin?: boolean;
  },
): Promise<UserRecord | { error: string } | null> {
  return withUserWriteLock(store, async () => {
    const user = await getJson<UserRecord>(store, userKey(slug));
    if (!user) return null;
    const oldName = user.name;
    if (patch.name !== undefined && patch.name.trim() !== oldName) {
      const name = patch.name.trim();
      if (!name || name.length > 128) return { error: "用户名长度须为 1–128 个字符" };
      const names = (await loadIndexLocked(store)).get(normalizeUsername(name));
      if (names && [...names.values()].some((other) => other !== slug)) return { error: "已存在同名用户" };
      user.name = name;
    }
    const revoke = patch.password !== undefined || patch.enabled === false || (patch.isAdmin === true && !user.isAdmin);
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : user.enabled;
    const nextIsAdmin = patch.isAdmin !== undefined ? patch.isAdmin : user.isAdmin;
    if (isEnabledAdmin(user) && !(nextEnabled && nextIsAdmin)) {
      const others = await countEnabledAdmins(store, slug);
      if (others === 0) return { error: "不能停用或取消最后一个管理员" };
    }
    if (patch.dailyLimit !== undefined) user.dailyLimit = patch.dailyLimit;
    if (patch.analysisLimit !== undefined) user.analysisLimit = patch.analysisLimit;
    if (patch.uploadLimit !== undefined) user.uploadLimit = patch.uploadLimit;
    if (patch.enabled !== undefined) user.enabled = patch.enabled;
    if (patch.isAdmin !== undefined) user.isAdmin = patch.isAdmin;
    if (patch.password !== undefined) {
      if (patch.password.length < 6) return { error: "密码至少 6 位" };
      user.salt = randomHex(16);
      user.passwordHash = await hashPassword(patch.password, user.salt);
    }
    await withAccountLifecycle(store, slug, async () => {
      if (revoke) user.credentialVersion = (user.credentialVersion ?? 0) + 1;
      await putJson(store, userKey(slug), user);
      const index = nameIndexes.get(store);
      if (index && oldName !== user.name) {
        unindexUser(index, oldName);
        indexUser(index, user);
      }
      // 版本已落盘，即使清理途中断电，旧凭据也不能恢复权限。
      if (revoke) await deleteUserSessions(store, slug);
    });
    return user;
  });
}

export async function deleteUser(store: KVStore, slug: string): Promise<UserRecord | { error: string } | null> {
  return withUserWriteLock(store, async () => {
    const user = await getJson<UserRecord>(store, userKey(slug));
    if (!user && RESERVED_SLUGS.has(slug)) return null;
    if (user && isEnabledAdmin(user)) {
      const others = await countEnabledAdmins(store, slug);
      if (others === 0) return { error: "不能删除最后一个管理员" };
    }
    // 附属数据先清，用户记录最后删：中途失败后可重试，不会留下无法再达的孤儿数据。
    await withAccountLifecycle(store, slug, async () => {
      await deleteUserOwnedData(store, slug);
      if (user) {
        // 哈希墓碑防止 slug 复用，使旧会话/长请求永久无法写入新账号。
        await putJson(store, await retiredUserKey(slug), { retiredAt: new Date().toISOString() });
        await store.delete(userKey(slug));
        const index = nameIndexes.get(store);
        if (index) unindexUser(index, user.name);
      }
    });
    return user;
  });
}

/* ── 登录与会话 ── */

const DUMMY_SALT = "00".repeat(16);

export async function verifyLogin(
  store: KVStore,
  username: string,
  password: string,
): Promise<UserRecord | null> {
  const user = await loginUser(store, username.trim());
  const normalized = password.normalize("NFKC").trim();
  const candidates = normalized === password ? [password] : [password, normalized];
  let matched = false;
  for (const candidate of candidates) {
    const hash = await hashPassword(candidate, user?.enabled ? user.salt : DUMMY_SALT);
    matched = timingSafeEqual(hash, user?.passwordHash ?? "0".repeat(64)) || matched;
  }
  return user?.enabled && matched ? { ...user, credentialVersion: user.credentialVersion ?? 0 } : null;
}

export async function createSession(
  store: KVStore,
  slug: string,
  expected?: Pick<UserRecord, "credentialVersion" | "passwordHash">,
): Promise<string> {
  return withUserWriteLock(store, async () => {
    const user = await getJson<UserRecord>(store, userKey(slug));
    if (!user?.enabled || user.slug !== slug || (expected && (
      (user.credentialVersion ?? 0) !== (expected.credentialVersion ?? 0) ||
      user.passwordHash !== expected.passwordHash
    ))) throw new AccountUnavailableError();
    const token = `pia-s-${randomHex(24)}`;
    const now = Date.now();
    const session: SessionRecord = {
      slug,
      credentialVersion: user.credentialVersion ?? 0,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    };
    await putJson(store, await sessionKey(token), session);
    return token;
  });
}

/**
 * 启动迁移(幂等):把 v1 明文令牌键改存为哈希键,过期的直接删掉。
 * 运行期间到达的请求由 resolveSession 的兼容读取兜底,不会被误判为登录失效。
 */
export async function migrateLegacySessionKeys(store: KVStore): Promise<{ migrated: number; dropped: number }> {
  return withUserWriteLock(store, async () => {
    let migrated = 0;
    let dropped = 0;
    for (const key of await store.list(LEGACY_SESSION_KEY_PREFIX)) {
      const session = await getJson<SessionRecord>(store, key);
      if (session && !isExpired(session.expiresAt)) {
        const hashedKey = await sessionKey(key.slice("session:".length));
        if (!(await store.get(hashedKey))) await putJson(store, hashedKey, session);
        migrated++;
      } else {
        dropped++;
      }
      await store.delete(key);
    }
    return { migrated, dropped };
  });
}

/** 哈希键未命中时读一次 v1 明文键,命中就当场迁移,保证迁移前登录的会话照常可用。 */
async function migrateLegacySession(store: KVStore, token: string, key: string): Promise<SessionRecord | null> {
  const legacyKey = legacySessionKey(token);
  // 常见路径(无效令牌、已迁移)不进全局用户锁,伪造令牌刷请求也不会和登录/改号抢锁。
  if ((await store.get(legacyKey)) === null) return null;
  return withUserWriteLock(store, async () => {
    const migrated = await getJson<SessionRecord>(store, key);
    if (migrated) return migrated;
    const legacy = await getJson<SessionRecord>(store, legacyKey);
    if (!legacy) return null;
    await putJson(store, key, legacy);
    await store.delete(legacyKey);
    return legacy;
  });
}

/** 仅供书签导入路由使用；书签凭据(v2,见 bookmarklet-token.ts)不能作为普通 Bearer 会话。 */
export async function authenticateBookmarklet(
  store: KVStore,
  _config: AppConfig,
  token: string,
): Promise<Identity | null> {
  const credential = await resolveBookmarkletCredential(store, token);
  if (!credential) return null;
  const user = await getJson<UserRecord>(store, userKey(credential.slug));
  if (!user?.enabled || user.slug !== credential.slug || (user.credentialVersion ?? 0) !== credential.credentialVersion) return null;
  return userToIdentity(user, "bookmarklet");
}

export function userToIdentity(user: UserRecord, authMethod: Identity["authMethod"] = "session"): Identity {
  return {
    authMethod,
    credentialVersion: user.credentialVersion ?? 0,
    slug: user.slug,
    name: user.name,
    isAdmin: user.isAdmin,
    dailyLimit: user.dailyLimit ?? null,
    analysisLimit: user.analysisLimit ?? null,
    uploadLimit: user.uploadLimit ?? null,
  };
}

export async function deleteSession(store: KVStore, token: string): Promise<void> {
  if (!isSessionToken(token)) return;
  const key = await sessionKey(token);
  await withUserWriteLock(store, async () => {
    await store.delete(key);
    await store.delete(legacySessionKey(token));
  });
}

async function deleteUserSessions(store: KVStore, slug: string): Promise<void> {
  // 按记录里的 slug 匹配,哈希键与尚未迁移的 v1 明文键一并删除。
  for (const key of await store.list("session:")) {
    const s = await getJson<SessionRecord>(store, key);
    if (s?.slug === slug) await store.delete(key);
  }
  // 停用/改密/删号时书签凭据一并作废。
  await revokeBookmarkletToken(store, slug);
}

async function deletePrefix(store: KVStore, prefix: string): Promise<void> {
  for (const key of await store.list(prefix)) await store.delete(key);
}

async function deleteUserOwnedData(store: KVStore, slug: string): Promise<void> {
  await deleteUserSessions(store, slug);
  await deleteBookmarkletData(store, slug);
  await deleteOnboardingData(store, slug);
  await deleteUserSuggestions(store, slug);
  await deletePrefix(store, `lib:${slug}:`);
  await deletePrefix(store, `quota:${slug}:`);
  await store.delete(`seclogin:${slug}`);
  for (const key of await store.list("audit:")) {
    const event = await getJson<{ slug?: string }>(store, key);
    if (event?.slug === slug) await store.delete(key);
  }
}

async function resolveSession(store: KVStore, token: string): Promise<UserRecord | null> {
  if (!isSessionToken(token)) return null;
  const key = await sessionKey(token);
  const session = await getJson<SessionRecord>(store, key) ?? await migrateLegacySession(store, token, key);
  if (!session) return null;
  if (isExpired(session.expiresAt)) {
    await withUserWriteLock(store, () => store.delete(key));
    return null;
  }
  const user = await getJson<UserRecord>(store, userKey(session.slug));
  if (!user?.enabled || user.slug !== session.slug || (session.credentialVersion ?? 0) !== (user.credentialVersion ?? 0)) return null;
  return user;
}

/**
 * 根据 Bearer token 解析请求身份:
 * - 会话令牌(账号密码登录所得) → 对应用户
 * - ACCESS_TOKEN(.env 共享口令,兼容旧用法) → 共享身份
 * 鉴权失败返回 null。
 */
export async function authenticate(
  store: KVStore,
  config: AppConfig,
  token: string,
): Promise<Identity | null> {
  if (token) {
    const user = await resolveSession(store, token);
    if (user) return userToIdentity(user);
  }
  if (config.accessToken && timingSafeEqual(token, config.accessToken)) {
    return {
      authMethod: "shared",
      slug: "__shared__",
      name: "共享口令",
      isAdmin: false,
      dailyLimit: null,
      analysisLimit: null,
      uploadLimit: null,
    };
  }
  return null;
}
