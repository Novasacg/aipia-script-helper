import { Hono } from "hono";
import type { AppDeps, AppEnv } from "../http/context.ts";
import { recordLogin } from "../core/audit.ts";
import { clientIp } from "../http/audit.ts";
import { createSession, deleteSession, normalizeUsername, verifyLogin } from "../core/users.ts";
import { bearerToken } from "../http/auth-token.ts";

/* 登录失败限速(进程内存,重启清零):
 * - 同一账号连错 8 次锁 15 分钟
 * - 同一 IP 连错 20 次锁 15 分钟
 * 双维度防:单账号爆破 + 换号扫账号
 */
const USER_MAX_FAILURES = 8;
const IP_MAX_FAILURES = 20;
const LOCK_MS = 15 * 60 * 1000;

const MAX_BUCKETS = 10_000;
const userInFlight = new Map<string, number>();
const ipInFlight = new Map<string, number>();
let verifying = 0;
let nextSweep = 0;

interface FailureBucket {
  lastSeenAt: number;
  count: number;
  lockedUntil: number;
}

const userFailures = new Map<string, FailureBucket>();
const ipFailures = new Map<string, FailureBucket>();

function sweepFailures(now: number) {
  if (now < nextSweep) return;
  nextSweep = now + 60_000;
  for (const map of [userFailures, ipFailures]) {
    for (const [key, bucket] of map) {
      if (bucket.lockedUntil <= now && now - bucket.lastSeenAt >= LOCK_MS) map.delete(key);
    }
  }
}

function release(map: Map<string, number>, key: string) {
  const left = (map.get(key) ?? 1) - 1;
  if (left > 0) map.set(key, left);
  else map.delete(key);
}

export function lockedSeconds(bucket: FailureBucket | undefined, now = Date.now()): number {
  if (!bucket || bucket.lockedUntil <= now) return 0;
  return Math.ceil((bucket.lockedUntil - now) / 1000);
}

export function recordFailure(
  map: Map<string, FailureBucket>,
  key: string,
  maxFailures: number,
  now = Date.now(),
): FailureBucket {
  const f = map.get(key) ?? { count: 0, lockedUntil: 0, lastSeenAt: now };
  // 锁已过期则从 0 重新计
  if ((f.lockedUntil > 0 && f.lockedUntil <= now) || now - f.lastSeenAt >= LOCK_MS) {
    f.count = 0;
    f.lockedUntil = 0;
  }
  f.lastSeenAt = now;
  f.count += 1;
  if (f.count >= maxFailures) {
    f.lockedUntil = now + LOCK_MS;
    f.count = 0;
  }
  if (map.has(key) || map.size < MAX_BUCKETS) map.set(key, f);
  return f;
}

export function clearFailure(map: Map<string, FailureBucket>, key: string): void {
  map.delete(key);
}

/** 测试用:清空进程内限速状态 */
export function resetLoginRateLimitsForTests(): void {
  userFailures.clear();
  ipFailures.clear();
  nextSweep = 0;
}

function lockMessage(waitSec: number): string {
  return `尝试次数过多,请 ${Math.ceil(waitSec / 60)} 分钟后再试`;
}

/** 账号密码登录:成功后发会话令牌(90 天),后续请求走 Bearer */
export function authRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store } = deps;

  app.post("/login", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const username = String(body?.username ?? "").trim();
    const password = String(body?.password ?? "");
    if (!username || !password) return c.json({ error: "请输入账号和密码" }, 400);

    if (username.length > 128) return c.json({ error: "用户名最多 128 个字符" }, 400);
    const userKey = normalizeUsername(username);
    sweepFailures(Date.now());
    const ip = clientIp(c) || "unknown";

    const userWait = lockedSeconds(userFailures.get(userKey));
    if (userWait > 0) return c.json({ error: lockMessage(userWait) }, 429);
    const ipWait = lockedSeconds(ipFailures.get(ip));
    if (ipWait > 0) return c.json({ error: lockMessage(ipWait) }, 429);

    // 同步占位，按已失败次数预留剩余尝试。容量饱和时保留现有锁，等下次清理再接纳新键。
    const users = userInFlight.get(userKey) ?? 0;
    const ips = ipInFlight.get(ip) ?? 0;
    if (verifying >= 64 || users >= 3 || ips >= 8 ||
        users + (userFailures.get(userKey)?.count ?? 0) >= USER_MAX_FAILURES ||
        ips + (ipFailures.get(ip)?.count ?? 0) >= IP_MAX_FAILURES ||
        (!users && !userFailures.has(userKey) && userFailures.size + userInFlight.size >= MAX_BUCKETS) ||
        (!ips && !ipFailures.has(ip) && ipFailures.size + ipInFlight.size >= MAX_BUCKETS)) {
      return c.json({ error: "登录请求过多，请稍后再试" }, 429);
    }
    userInFlight.set(userKey, users + 1);
    ipInFlight.set(ip, ips + 1);
    verifying++;
    try {
      const user = await verifyLogin(store, username, password);
      if (!user) {
        recordFailure(userFailures, userKey, USER_MAX_FAILURES);
        recordFailure(ipFailures, ip, IP_MAX_FAILURES);
        return c.json({ error: "账号或密码不正确,或账号已被停用" }, 401);
      }
      const token = await createSession(store, user.slug, user);
      clearFailure(userFailures, userKey);
      // IP 成功登录不整清(防换号试探后立刻清空),仅减半计数
      const ipBucket = ipFailures.get(ip);
      if (ipBucket) {
        ipBucket.count = Math.floor(ipBucket.count / 2);
        if (ipBucket.count <= 0 && ipBucket.lockedUntil <= Date.now()) ipFailures.delete(ip);
        else ipFailures.set(ip, ipBucket);
      }
      // 记录登录地区(用于账号共享检测)+ 审计日志;失败不影响登录
      recordLogin(store, { slug: user.slug, name: user.name }, ip === "unknown" ? "" : ip, deps.config.geoIpEnabled).catch(() => {});
      return c.json({ token, slug: user.slug, name: user.name, isAdmin: user.isAdmin });
    } finally {
      verifying--;
      release(userInFlight, userKey);
      release(ipInFlight, ip);
    }
  });

  app.post("/logout", async (c) => {
    const token = bearerToken(c.req.header("authorization"));
    // ACCESS_TOKEN 是所有共享客户端的全局 parent；任一客户端退出不得撤销其他人已拖取的书签。
    if (token && c.get("identity").authMethod === "session") await deleteSession(store, token);
    return c.json({ ok: true });
  });

  return app;
}
