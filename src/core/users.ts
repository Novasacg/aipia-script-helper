import type { AppConfig } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import { sha256Hex } from "./hash.ts";
import { ScopedSerialLock } from "./serial-lock.ts";
import { withAccountLifecycle } from "./account-lifecycle.ts";
import { deleteBookmarkletData, resolveBookmarkletToken, revokeBookmarkletToken } from "./bookmarklet-token.ts";

export interface UserRecord {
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
  slug: string;
  createdAt: string;
  expiresAt: string;
}

const SESSION_TTL_MS = 90 * 24 * 3600 * 1000; // 90 天

const userKey = (slug: string) => `user:${slug}`;
const retiredUserKey = async (slug: string) => `retired-user:${await sha256Hex(slug)}`;
const sessionKey = (token: string) => `session:${token}`;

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
  return userWriteLocks.run(store, "users", operation);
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
  const users: UserRecord[] = [];
  for (const key of keys) {
    const u = await getJson<UserRecord>(store, key);
    if (u) users.push(u);
  }
  users.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  return users;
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
    const existing = await listUsers(store);
    if (existing.some((u) => u.name === name)) return { error: "已存在同名用户" };
    let slug = slugify(name);
    while (existing.some((u) => u.slug === slug) || await store.get(await retiredUserKey(slug))) {
      slug = `${slug}x`;
    }
    const salt = randomHex(16);
    const user: UserRecord = {
      slug,
      name,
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
    return user;
  });
}

export async function updateUser(
  store: KVStore,
  slug: string,
  patch: {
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
    await putJson(store, userKey(slug), user);
    // 停用或改密后旧会话立即失效
    if (patch.enabled === false || patch.password !== undefined) {
      await deleteUserSessions(store, slug);
    }
    return user;
  });
}

export async function deleteUser(store: KVStore, slug: string): Promise<UserRecord | { error: string } | null> {
  return withUserWriteLock(store, async () => {
    const user = await getJson<UserRecord>(store, userKey(slug));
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
      }
    });
    return user;
  });
}

/* ── 登录与会话 ── */

export async function verifyLogin(
  store: KVStore,
  username: string,
  password: string,
): Promise<UserRecord | null> {
  // 账号做 NFKC 归一化:中文输入法的全角数字/字母(如 １４７)也能匹配
  const name = username.normalize("NFKC").trim();
  const users = await listUsers(store);
  const user = users.find((u) => u.name === name || u.name === username.trim());
  if (!user || !user.enabled) return null;
  // 密码先按原样比对;失败再用 NFKC 归一化兜底(全角 ．/字母/数字 → 半角)
  const candidates = [password, password.normalize("NFKC").trim()];
  for (const candidate of candidates) {
    const hash = await hashPassword(candidate, user.salt);
    if (timingSafeEqual(hash, user.passwordHash)) return user;
  }
  return null;
}

export async function createSession(store: KVStore, slug: string): Promise<string> {
  return withUserWriteLock(store, async () => {
    const user = await getJson<UserRecord>(store, userKey(slug));
    if (!user?.enabled) throw new Error("用户不存在或已停用");
    const token = `pia-s-${randomHex(24)}`;
    const now = Date.now();
    const session: SessionRecord = {
      slug,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    };
    await putJson(store, sessionKey(token), session);
    return token;
  });
}

/** 仅供书签导入路由使用；书签凭据(v2,见 bookmarklet-token.ts)不能作为普通 Bearer 会话。 */
export async function authenticateBookmarklet(
  store: KVStore,
  _config: AppConfig,
  token: string,
): Promise<Identity | null> {
  const slug = await resolveBookmarkletToken(store, token);
  if (!slug) return null;
  const user = await getJson<UserRecord>(store, userKey(slug));
  if (!user?.enabled) return null;
  return {
    slug: user.slug,
    name: user.name,
    isAdmin: user.isAdmin,
    dailyLimit: user.dailyLimit ?? null,
    analysisLimit: user.analysisLimit ?? null,
    uploadLimit: user.uploadLimit ?? null,
  };
}

async function deleteSessionUnlocked(store: KVStore, token: string): Promise<void> {
  await store.delete(sessionKey(token));
}

export async function deleteSession(store: KVStore, token: string): Promise<void> {
  await withUserWriteLock(store, () => deleteSessionUnlocked(store, token));
}

async function deleteUserSessions(store: KVStore, slug: string): Promise<void> {
  for (const key of await store.list("session:")) {
    const s = await getJson<SessionRecord>(store, key);
    if (s?.slug === slug) await deleteSessionUnlocked(store, key.slice("session:".length));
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
  await deletePrefix(store, `lib:${slug}:`);
  await deletePrefix(store, `quota:${slug}:`);
  await store.delete(`seclogin:${slug}`);
  for (const key of await store.list("audit:")) {
    const event = await getJson<{ slug?: string }>(store, key);
    if (event?.slug === slug) await store.delete(key);
  }
}

async function resolveSession(store: KVStore, token: string): Promise<UserRecord | null> {
  if (!token.startsWith("pia-s-")) return null;
  const session = await getJson<SessionRecord>(store, sessionKey(token));
  if (!session) return null;
  if (new Date(session.expiresAt).getTime() < Date.now()) {
    await withUserWriteLock(store, () => deleteSessionUnlocked(store, token));
    return null;
  }
  const user = await getJson<UserRecord>(store, userKey(session.slug));
  if (!user || !user.enabled) return null;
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
    if (user) {
      return {
        slug: user.slug,
        name: user.name,
        isAdmin: user.isAdmin,
        dailyLimit: user.dailyLimit ?? null,
        analysisLimit: user.analysisLimit ?? null,
        uploadLimit: user.uploadLimit ?? null,
      };
    }
  }
  if (config.accessToken && timingSafeEqual(token, config.accessToken)) {
    return {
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
