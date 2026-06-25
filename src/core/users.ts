import type { AppConfig } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";

export interface UserRecord {
  slug: string;
  /** 登录用户名(唯一) */
  name: string;
  passwordHash: string;
  salt: string;
  /** null = 用全局默认每日上限 */
  dailyLimit: number | null;
  enabled: boolean;
  isAdmin: boolean;
  createdAt: string;
}

/** 鉴权后的请求身份 */
export interface Identity {
  slug: string;
  name: string;
  isAdmin: boolean;
  /** null = 用全局默认 */
  dailyLimit: number | null;
}

interface SessionRecord {
  slug: string;
  createdAt: string;
  expiresAt: string;
}

const SESSION_TTL_MS = 90 * 24 * 3600 * 1000; // 90 天

const userKey = (slug: string) => `user:${slug}`;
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

/** 常数时间比较,避免时序侧信道 */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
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
  isAdmin: boolean;
}

export async function createUser(
  store: KVStore,
  input: CreateUserInput,
): Promise<UserRecord | { error: string }> {
  const name = input.name.trim();
  if (!name) return { error: "用户名不能为空" };
  if (input.password.length < 6) return { error: "密码至少 6 位" };
  const existing = await listUsers(store);
  if (existing.some((u) => u.name === name)) return { error: "已存在同名用户" };
  let slug = slugify(name);
  while (existing.some((u) => u.slug === slug)) slug = `${slug}x`;
  const salt = randomHex(16);
  const user: UserRecord = {
    slug,
    name,
    passwordHash: await hashPassword(input.password, salt),
    salt,
    dailyLimit: input.dailyLimit,
    enabled: true,
    isAdmin: input.isAdmin,
    createdAt: new Date().toISOString(),
  };
  await putJson(store, userKey(slug), user);
  return user;
}

export async function updateUser(
  store: KVStore,
  slug: string,
  patch: { dailyLimit?: number | null; enabled?: boolean; password?: string; isAdmin?: boolean },
): Promise<UserRecord | { error: string } | null> {
  const user = await getJson<UserRecord>(store, userKey(slug));
  if (!user) return null;
  if (patch.dailyLimit !== undefined) user.dailyLimit = patch.dailyLimit;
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
}

export async function deleteUser(store: KVStore, slug: string): Promise<void> {
  await store.delete(userKey(slug));
  await deleteUserSessions(store, slug);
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
  const token = `pia-s-${randomHex(24)}`;
  const now = Date.now();
  const session: SessionRecord = {
    slug,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
  };
  await putJson(store, sessionKey(token), session);
  return token;
}

export async function deleteSession(store: KVStore, token: string): Promise<void> {
  await store.delete(sessionKey(token));
}

async function deleteUserSessions(store: KVStore, slug: string): Promise<void> {
  for (const key of await store.list("session:")) {
    const s = await getJson<SessionRecord>(store, key);
    if (s?.slug === slug) await store.delete(key);
  }
}

async function resolveSession(store: KVStore, token: string): Promise<UserRecord | null> {
  if (!token.startsWith("pia-s-")) return null;
  const session = await getJson<SessionRecord>(store, sessionKey(token));
  if (!session) return null;
  if (new Date(session.expiresAt).getTime() < Date.now()) {
    await store.delete(sessionKey(token));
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
      return { slug: user.slug, name: user.name, isAdmin: user.isAdmin, dailyLimit: user.dailyLimit };
    }
  }
  if (config.accessToken && token === config.accessToken) {
    return { slug: "__shared__", name: "共享口令", isAdmin: false, dailyLimit: null };
  }
  return null;
}
