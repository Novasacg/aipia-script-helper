import { sha256Hex } from "./hash.ts";

/**
 * 会话令牌只以哈希做存储键:数据目录或备份泄露也拿不到能直接登录的令牌(书签凭据同理,见 bookmarklet-token.ts)。
 * 令牌本身是 24 字节随机数,单次 SHA-256 足够,不需要慢哈希。
 */
export const sessionKey = async (token: string): Promise<string> =>
  `session:${await sha256Hex(`pia-session-v2:${token}`)}`;

/** v1 旧键:令牌明文直接当键名。只在兼容读取与启动迁移时出现。 */
export const legacySessionKey = (token: string): string => `session:${token}`;

export const LEGACY_SESSION_KEY_PREFIX = "session:pia-s-";

/** 新旧版会话均由 24 字节随机数生成，校验通过后才可构造旧文件名。 */
export const isSessionToken = (token: string): boolean =>
  token.length === 54 && /^pia-s-[a-f0-9]{48}$/.test(token);

export function isExpired(expiresAt: string, now = Date.now()): boolean {
  const exp = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
  return !Number.isFinite(exp) || exp <= now;
}
