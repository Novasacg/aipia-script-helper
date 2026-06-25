import type { Context } from "hono";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";

export type AuditAction =
  | "login"
  | "add-script"
  | "delete-script"
  | "annotate"
  | "analyze"
  | "upload"
  | "import-bookmarklet";

export interface AuditEvent {
  ts: string;
  slug: string;
  name: string;
  action: AuditAction;
  target?: string;
  ip: string;
  region: string;
}

interface GeoInfo {
  region: string; // 展示用:国家 省 市
  regionKey: string; // 去重用:国家/省(同省不同市不算两地区,降低误报)
}

/**
 * 真实客户端 IP。Caddy 反代会把客户端 IP 追加到 X-Forwarded-For 末尾,
 * 取**最后一跳**(Caddy 实际观测到的连接来源)而非第一跳——第一跳可被客户端伪造。
 */
export function clientIp(c: Context): string {
  const xff = c.req.header("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return c.req.header("x-real-ip")?.trim() || "";
}

const isPrivate = (ip: string) =>
  !ip ||
  ip === "::1" ||
  ip.startsWith("127.") ||
  ip.startsWith("10.") ||
  ip.startsWith("192.168.") ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
  ip.startsWith("fe80:") ||
  ip.startsWith("fc") ||
  ip.startsWith("fd");

/** IP → 归属地;结果缓存到 geo:{ip},避免重复外部查询。失败返回"未知"。 */
export async function lookupGeo(store: KVStore, ip: string): Promise<GeoInfo> {
  if (isPrivate(ip)) return { region: "本地/内网", regionKey: "local" };
  const cached = await getJson<GeoInfo>(store, `geo:${ip}`);
  if (cached) return cached;
  let geo: GeoInfo = { region: "未知", regionKey: "unknown" };
  try {
    const res = await fetch(
      `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city&lang=zh-CN`,
      { signal: AbortSignal.timeout(6000) },
    );
    const d = (await res.json()) as {
      status?: string;
      country?: string;
      regionName?: string;
      city?: string;
    };
    if (d.status === "success") {
      const parts = [d.country, d.regionName, d.city].filter(Boolean);
      geo = {
        region: parts.join(" ") || "未知",
        regionKey: `${d.country ?? "?"}/${d.regionName ?? "?"}`,
      };
    }
  } catch {
    return geo; // 查询失败不缓存,下次再试
  }
  await putJson(store, `geo:${ip}`, geo);
  return geo;
}

/* ── 行为日志(每事件一个键,键名按时间排序;读取只取最近 N 条) ── */

const MAX_EVENTS = 20_000;

function eventKey(ts: string): string {
  const safe = ts.replace(/[:.]/g, "-");
  const rand = Math.floor(Math.random() * 1e6).toString(36);
  return `audit:${safe}-${rand}`;
}

export async function logEvent(
  store: KVStore,
  evt: Omit<AuditEvent, "ts" | "region"> & { region?: string },
): Promise<void> {
  let region = evt.region;
  if (region === undefined) region = (await lookupGeo(store, evt.ip)).region;
  const ts = new Date().toISOString();
  const full: AuditEvent = { ...evt, region, ts };
  await putJson(store, eventKey(ts), full);
  // 偶尔修剪,控制总量
  if (Math.random() < 0.03) {
    const keys = await store.list("audit:");
    if (keys.length > MAX_EVENTS) {
      for (const k of keys.slice(0, keys.length - MAX_EVENTS)) await store.delete(k);
    }
  }
}

/** 从 Hono 上下文取已鉴权身份并记录一条事件(业务接口用) */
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
    /* 审计失败不影响主流程 */
  }
}

export async function recentEvents(store: KVStore, limit = 200): Promise<AuditEvent[]> {
  const keys = await store.list("audit:"); // 已按键名(时间)升序
  const tail = keys.slice(Math.max(0, keys.length - limit));
  const events: AuditEvent[] = [];
  for (const k of tail) {
    const e = await getJson<AuditEvent>(store, k);
    if (e) events.push(e);
  }
  return events.reverse(); // 最新在前
}

/* ── 登录安全:按用户记录登录过的地区,2+ 即疑似账号共享 ── */

interface LoginSecurity {
  slug: string;
  name: string;
  regions: Record<string, { region: string; lastIp: string; firstAt: string; lastAt: string; count: number }>;
}

export async function recordLogin(
  store: KVStore,
  user: { slug: string; name: string },
  ip: string,
): Promise<void> {
  const geo = await lookupGeo(store, ip);
  const now = new Date().toISOString();
  const key = `seclogin:${user.slug}`;
  const rec = (await getJson<LoginSecurity>(store, key)) ?? {
    slug: user.slug,
    name: user.name,
    regions: {},
  };
  rec.name = user.name;
  const r = rec.regions[geo.regionKey];
  if (r) {
    r.lastIp = ip || r.lastIp;
    r.lastAt = now;
    r.count += 1;
    r.region = geo.region;
  } else {
    rec.regions[geo.regionKey] = { region: geo.region, lastIp: ip, firstAt: now, lastAt: now, count: 1 };
  }
  await putJson(store, key, rec);
  await logEvent(store, { slug: user.slug, name: user.name, action: "login", ip, region: geo.region });
}

export interface SecurityRow {
  slug: string;
  name: string;
  regionCount: number;
  flagged: boolean;
  regions: { region: string; lastIp: string; lastAt: string; count: number }[];
}

export async function securitySummary(store: KVStore): Promise<SecurityRow[]> {
  const keys = await store.list("seclogin:");
  const rows: SecurityRow[] = [];
  for (const k of keys) {
    const rec = await getJson<LoginSecurity>(store, k);
    if (!rec) continue;
    const regions = Object.values(rec.regions)
      .map((r) => ({ region: r.region, lastIp: r.lastIp, lastAt: r.lastAt, count: r.count }))
      .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
    rows.push({
      slug: rec.slug,
      name: rec.name,
      regionCount: regions.length,
      flagged: regions.length >= 2,
      regions,
    });
  }
  // 疑似共享的排前面
  rows.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.regionCount - a.regionCount);
  return rows;
}
