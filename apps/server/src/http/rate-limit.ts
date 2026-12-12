import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "./context.ts";
import { clientIp } from "./audit.ts";

/**
 * 花钱接口(调用模型)的短时限流:按账号和 IP 各自计数的固定窗口。
 * 与每日配额互补:每日配额管总量,这里防止脚本/连点在短时间内刷爆上游。
 * 状态在进程内存里(单实例部署),重启即清零;管理员不受限。
 */
export interface RateLimitRule {
  windowMs: number;
  perUser: number;
  perIp?: number;
  exemptAdmins?: boolean;
}

export const MODEL_RATE_LIMIT: RateLimitRule = { windowMs: 60_000, perUser: 6, perIp: 15 };

/** 返回剩余等待毫秒数(0 表示放行),供需要在命中缓存后再限流的路由使用 */
export function createRateLimitChecker(rule: RateLimitRule = MODEL_RATE_LIMIT): (c: Context<AppEnv>) => number {
  const hits = new Map<string, { start: number; count: number }>();
  const capacity = 10_000;
  let nextSweep = 0;
  const take = (key: string, max: number, now: number): number => {
    const entry = hits.get(key);
    if (!entry || now - entry.start >= rule.windowMs) {
      if (entry) hits.delete(key);
      if (hits.size >= capacity) return Math.max(1, nextSweep - now);
      hits.set(key, { start: now, count: 1 });
      return 0;
    }
    if (entry.count >= max) return entry.start + rule.windowMs - now;
    entry.count++;
    return 0;
  };
  return (c: Context<AppEnv>): number => {
    const identity = c.get("identity");
    if (identity?.isAdmin && rule.exemptAdmins !== false) return 0;
    const now = Date.now();
    if (now >= nextSweep) {
      nextSweep = now + Math.min(10_000, rule.windowMs);
      // 重开窗口时重新插入，按窗口开始时间有序，遇到活跃键立即结束。
      for (const [key, entry] of hits) {
        if (now - entry.start < rule.windowMs) break;
        hits.delete(key);
      }
    }
    const waitUser = identity ? take(`u:${identity.slug}`, rule.perUser, now) : 0;
    const waitIp = waitUser || rule.perIp === undefined ? 0 : take(`ip:${clientIp(c)}`, rule.perIp, now);
    return waitUser || waitIp;
  };
}

export function rateLimitedResponse(c: Context<AppEnv>, name: string, waitMs: number): Response {
  const seconds = Math.max(1, Math.ceil(waitMs / 1000));
  c.header("retry-after", String(seconds));
  return c.json({ error: `操作太频繁,请 ${seconds} 秒后再试`, code: "rate_limited", scope: name }, 429);
}

export function modelRateLimiter(name: string, rule: RateLimitRule = MODEL_RATE_LIMIT): MiddlewareHandler<AppEnv> {
  const check = createRateLimitChecker(rule);
  return async (c, next) => {
    if (c.req.method !== "POST") return next();
    const wait = check(c);
    if (wait) return rateLimitedResponse(c, name, wait);
    return next();
  };
}
