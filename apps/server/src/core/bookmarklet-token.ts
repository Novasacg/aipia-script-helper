import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import { sha256Hex } from "./hash.ts";
import { SerialLock } from "./serial-lock.ts";
import { withAccountWrite } from "./account-lifecycle.ts";
import { isExpired, isSessionToken, legacySessionKey, sessionKey } from "./session-key.ts";

/**
 * 书签导入凭据(v2):每个账号最多一个，独立于主会话，90 天有效。
 * 只保存 SHA-256 哈希(WebCrypto),明文只在 rotate 时返回一次。
 * - `bmtoken:{slug}`        → 账号当前凭据的元数据
 * - `bmtoken-hash:{sha256}` → 凭据哈希 → 账号(导入时按哈希查找)
 * - `bmtoken-legacy:{slug}` → 上线时作废了旧版明文凭据，前端提示「旧书签已失效」
 * 共享口令身份不支持书签凭据。
 */
export const BOOKMARKLET_TOKEN_TTL_MS = 90 * 24 * 3600 * 1000;
export const SHARED_SLUG = "__shared__";

export type BookmarkletStatus = "none" | "active" | "expired" | "unsupported";

export interface BookmarkletState {
  status: BookmarkletStatus;
  expiresAt: string | null;
  /** 旧版书签已在升级时作废，用户尚未重新生成 */
  legacyRevoked?: boolean;
}

interface TokenMeta {
  credentialVersion?: number;
  hash: string;
  createdAt: string;
  expiresAt: string;
}

interface HashRecord {
  slug: string;
  expiresAt: string;
}

const metaKey = (slug: string) => `bmtoken:${slug}`;
const hashKey = (hash: string) => `bmtoken-hash:${hash}`;
const legacyKey = (slug: string) => `bmtoken-legacy:${slug}`;
const LEGACY_SESSION_PREFIX = "bookmarklet-session:";
const LEGACY_REF_PREFIX = "bookmarklet-session-ref:";

const locks = new WeakMap<KVStore, SerialLock<string>>();
function withSlugLock<T>(store: KVStore, slug: string, op: () => Promise<T>): Promise<T> {
  let lock = locks.get(store);
  if (!lock) locks.set(store, (lock = new SerialLock<string>()));
  return lock.run(slug, op);
}

function randomHex(bytes: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const hashBookmarkletToken = (token: string) => sha256Hex(`pia-bookmarklet-v2:${token}`);

export class SharedIdentityUnsupportedError extends Error {
  constructor() {
    super("共享口令登录不支持书签导入，请使用个人账号");
  }
}

/** 生成新凭据并立即作废旧凭据；返回唯一一次可见的明文。 */
export async function rotateBookmarkletToken(
  store: KVStore,
  slug: string,
  now = Date.now(),
  expectedCredentialVersion?: number,
): Promise<{ token: string; expiresAt: string }> {
  if (slug === SHARED_SLUG) throw new SharedIdentityUnsupportedError();
  return withAccountWrite(store, slug, (credentialVersion) => withSlugLock(store, slug, async () => {
    const previous = await getJson<TokenMeta>(store, metaKey(slug));
    const token = `pia-b-${randomHex(24)}`;
    const hash = await hashBookmarkletToken(token);
    const expiresAt = new Date(now + BOOKMARKLET_TOKEN_TTL_MS).toISOString();
    await putJson(store, hashKey(hash), { slug, expiresAt } satisfies HashRecord);
    await putJson(store, metaKey(slug), { hash, credentialVersion, createdAt: new Date(now).toISOString(), expiresAt } satisfies TokenMeta);
    if (previous?.hash && previous.hash !== hash) await store.delete(hashKey(previous.hash));
    await store.delete(legacyKey(slug));
    return { token, expiresAt };
  }), { expectedCredentialVersion });
}

/** 吊销当前凭据(停用书签、账号停用/改密/删除)。幂等。 */
export async function revokeBookmarkletToken(store: KVStore, slug: string): Promise<void> {
  await withSlugLock(store, slug, async () => {
    const previous = await getJson<TokenMeta>(store, metaKey(slug));
    if (previous?.hash) await store.delete(hashKey(previous.hash));
    await store.delete(metaKey(slug));
  });
}

/** 账号删除时连同「旧书签已失效」标记一起清掉。 */
export async function deleteBookmarkletData(store: KVStore, slug: string): Promise<void> {
  await revokeBookmarkletToken(store, slug);
  await store.delete(legacyKey(slug));
}

export async function bookmarkletState(store: KVStore, slug: string, now = Date.now(), version?: number): Promise<BookmarkletState> {
  if (slug === SHARED_SLUG) return { status: "unsupported", expiresAt: null };
  const [meta, legacy] = await Promise.all([
    getJson<TokenMeta>(store, metaKey(slug)),
    getJson<{ revokedAt: string }>(store, legacyKey(slug)),
  ]);
  const extra = legacy ? { legacyRevoked: true } : {};
  if (!meta || (version !== undefined && (meta.credentialVersion ?? 0) !== version)) return { status: "none", expiresAt: null, ...extra };
  const expired = isExpired(meta.expiresAt, now);
  return { status: expired ? "expired" : "active", expiresAt: meta.expiresAt, ...extra };
}

/** 导入路由用：凭据有效时返回所属账号 slug(账号状态由调用方复核)。 */
export async function resolveBookmarkletToken(store: KVStore, token: string, now = Date.now()): Promise<string | null> {
  return (await resolveBookmarkletCredential(store, token, now))?.slug ?? null;
}

export async function resolveBookmarkletCredential(store: KVStore, token: string, now = Date.now()) {
  if (!/^pia-b-[a-f0-9]{48}$/.test(token)) return null;
  const hash = await hashBookmarkletToken(token);
  const record = await getJson<HashRecord>(store, hashKey(hash));
  if (!record || isExpired(record.expiresAt, now)) return null;
  const meta = await getJson<TokenMeta>(store, metaKey(record.slug));
  // 只认账号当前那一个凭据：重新生成后旧哈希即使残留也无效。
  if (!meta || meta.hash !== hash) return null;
  if (isExpired(meta.expiresAt, now)) return null;
  return { slug: record.slug, credentialVersion: meta.credentialVersion ?? 0 };
}

/**
 * 升级迁移(幂等):作废并删除旧版明文书签凭据(`bookmarklet-session:*` 及其反向索引)。
 * 能识别归属的账号记一个「旧书签已失效」标记，供前端提示重新生成。
 */
export async function purgeLegacyBookmarkletSessions(store: KVStore): Promise<{ removed: number; flagged: number }> {
  const flagged = new Set<string>();
  let removed = 0;
  const revokedAt = new Date().toISOString();
  for (const key of await store.list(LEGACY_SESSION_PREFIX)) {
    const record = await getJson<{ slug?: string; parentToken?: string }>(store, key).catch(() => null);
    let slug = record?.slug;
    if (!slug && record?.parentToken && isSessionToken(record.parentToken)) {
      // 父会话可能已迁移为哈希键,也可能还是 v1 明文键
      for (const key of [await sessionKey(record.parentToken), legacySessionKey(record.parentToken)]) {
        slug = (await getJson<{ slug?: string }>(store, key).catch(() => null))?.slug;
        if (slug) break;
      }
    }
    if (slug && slug !== SHARED_SLUG && !flagged.has(slug)) {
      flagged.add(slug);
      if (!(await getJson(store, metaKey(slug)))) await putJson(store, legacyKey(slug), { revokedAt });
    }
    await store.delete(key);
    removed++;
  }
  for (const key of await store.list(LEGACY_REF_PREFIX)) await store.delete(key);
  return { removed, flagged: flagged.size };
}
