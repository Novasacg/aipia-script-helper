import { Hono } from "hono";
import type { AppDeps } from "../app.ts";
import { clientIp, recordLogin } from "../core/audit.ts";
import { createSession, deleteSession, verifyLogin } from "../core/users.ts";

/* 登录失败限速(进程内存,重启清零):同一账号连错 8 次锁 15 分钟,防公网爆破 */
const MAX_FAILURES = 8;
const LOCK_MS = 15 * 60 * 1000;
const failures = new Map<string, { count: number; lockedUntil: number }>();

function lockedSeconds(key: string): number {
  const f = failures.get(key);
  if (!f || f.lockedUntil <= Date.now()) return 0;
  return Math.ceil((f.lockedUntil - Date.now()) / 1000);
}

function recordFailure(key: string): void {
  const f = failures.get(key) ?? { count: 0, lockedUntil: 0 };
  f.count += 1;
  if (f.count >= MAX_FAILURES) {
    f.lockedUntil = Date.now() + LOCK_MS;
    f.count = 0;
  }
  failures.set(key, f);
}

/** 账号密码登录:成功后发会话令牌(90 天),后续请求走 Bearer */
export function authRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { store } = deps;

  app.post("/login", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const username = String(body.username ?? "").trim();
    const password = String(body.password ?? "");
    if (!username || !password) return c.json({ error: "请输入账号和密码" }, 400);

    const lockKey = username.toLowerCase();
    const wait = lockedSeconds(lockKey);
    if (wait > 0) {
      return c.json({ error: `尝试次数过多,请 ${Math.ceil(wait / 60)} 分钟后再试` }, 429);
    }
    const user = await verifyLogin(store, username, password);
    if (!user) {
      recordFailure(lockKey);
      return c.json({ error: "账号或密码不正确,或账号已被停用" }, 401);
    }
    failures.delete(lockKey);
    const token = await createSession(store, user.slug);
    // 记录登录地区(用于账号共享检测)+ 审计日志;失败不影响登录
    recordLogin(store, { slug: user.slug, name: user.name }, clientIp(c)).catch(() => {});
    return c.json({ token, name: user.name, isAdmin: user.isAdmin });
  });

  app.post("/logout", async (c) => {
    const token = (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (token) await deleteSession(store, token);
    return c.json({ ok: true });
  });

  return app;
}
