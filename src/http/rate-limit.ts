import type { MiddlewareHandler } from "hono";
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
  perIp: number;
}

export const MODEL_RATE_LIMIT: RateLimitRule = { windowMs: 60_000, perUser: 6, perIp: 15 };

export function modelRateLimiter(name: string, rule: RateLimitRule = MODEL_RATE_LIMIT): MiddlewareHandler<AppEnv> {
  const hits = new Map<string, { start: number; count: number }>();
  const take = (key: string, max: number, now: number): number => {
    const entry = hits.get(key);
    if (!entry || now - entry.start >= rule.windowMs) {
      hits.set(key, { start: now, count: 1 });
      return 0;
    }
    if (entry.count >= max) return entry.start + rule.windowMs - now;
    entry.count++;
    return 0;
  };
  return async (c, next) => {
    if (c.req.method !== "POST") return next();
    const identity = c.get("identity");
    if (identity?.isAdmin) return next();
    const now = Date.now();
    if (hits.size > 5000) {
      for (const [key, entry] of hits) if (now - entry.start >= rule.windowMs) hits.delete(key);
    }
    const waitUser = identity ? take(`u:${identity.slug}`, rule.perUser, now) : 0;
    const waitIp = waitUser ? 0 : take(`ip:${clientIp(c)}`, rule.perIp, now);
    const wait = waitUser || waitIp;
    if (wait) {
      c.header("retry-after", String(Math.max(1, Math.ceil(wait / 1000))));
      return c.json({ error: "操作太频繁,请稍后再试", code: "rate_limited", scope: name }, 429);
    }
    return next();
  };
}
