import type { Context } from "hono";
import { logEvent, type AuditAction } from "../core/audit.ts";
import type { KVStore } from "../storage/types.ts";

/**
 * 真实客户端 IP。Caddy 反代会把客户端 IP 追加到 X-Forwarded-For 末尾，
 * 取最后一跳(Caddy 实际观测到的连接来源)，不信任客户端可伪造的第一跳。
 */
export function clientIp(c: Context): string {
  const xff = c.req.header("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return c.req.header("x-real-ip")?.trim() || "";
}

/** 从 HTTP 上下文取已鉴权身份并记录事件；审计失败不影响主流程。 */
export async function recordAction(
  store: KVStore,
  c: Context,
  action: AuditAction,
  target?: string,
): Promise<void> {
  const identity = c.get("identity") as { slug: string; name: string } | undefined;
  if (!identity) return;
  try {
    await logEvent(store, { slug: identity.slug, name: identity.name, action, target, ip: clientIp(c) });
  } catch {
    // best-effort audit
  }
}
