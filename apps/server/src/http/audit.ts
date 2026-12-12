import { isIP } from "node:net";
import type { Context } from "hono";
import { logEvent, type AuditAction } from "../core/audit.ts";
import type { KVStore } from "../storage/types.ts";

function validIp(value?: string): string {
  const ip = value?.trim() ?? "";
  if (ip.includes("%") || !isIP(ip)) return "";
  if (isIP(ip) === 4) return ip;
  const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(normalized);
  return mapped ? mapped.slice(1).flatMap((word) => [parseInt(word, 16) >> 8, parseInt(word, 16) & 255]).join(".") : normalized;
}

/** 只信任直连代理追加的末跳。无 socket 的测试及非 Node 适配器保留原有行为。 */
export function clientIp(c: Context): string {
  const remote = c.env?.incoming?.socket?.remoteAddress;
  const peer = validIp(remote);
  const trust = c.get("config")?.trustProxy ?? "";
  const trusted = !remote || peer === "::1" || peer.startsWith("127.") ||
    (peer && trust.split(",").some((entry: string) => validIp(entry) === peer));
  if (!trusted || /^(0|false|off|no)$/i.test(trust)) return peer;
  const last = c.req.header("x-forwarded-for")?.split(",").at(-1);
  return validIp(last || c.req.header("x-real-ip")) || peer;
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
    await logEvent(store, { slug: identity.slug, name: identity.name, action, target, ip: clientIp(c) }, c.get("config")?.geoIpEnabled);
  } catch {
    // best-effort audit
  }
}
