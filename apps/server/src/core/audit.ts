import { isIP } from "node:net";
import type { KVStore } from "../storage/types.ts";
import { getJson, putJson } from "../storage/types.ts";
import { withAccountWrite } from "./account-lifecycle.ts";

export type AuditAction =
  | "login"
  | "add-script"
  | "delete-script"
  | "annotate"
  | "analyze"
  | "review"
  | "upload"
  | "import-bookmarklet"
  | "edit-tags"
  /** 管理员建号、删号、停用/启用、授予/撤销管理员、重置密码、调整上限 */
  | "manage-user"
  /** 管理员改供应商/API Key/模型/任务分配/站点设置、跑维护工具;target 只写改了什么,绝不写密钥或密码 */
  | "change-settings"
  /** 有声剧制作台:建/删工程、全本合成、导出(导出写明已确认商用授权) */
  | "studio";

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
  cachedAt?: number;
  region: string; // 展示用:国家 省 市
  regionKey: string; // 去重用:国家/省(同省不同市不算两地区,降低误报)
}

const isPrivate = (ip: string) =>
  !ip ||
  ip === "::1" ||
  ip.startsWith("127.") ||
  ip.startsWith("10.") ||
  ip.startsWith("192.168.") ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
  ip === "::" || ip.startsWith("169.254.") || ip.startsWith("0.") ||
  /^fe[89ab]/i.test(ip) ||
  ip.startsWith("fc") ||
  ip.startsWith("fd");

const GEO_TIMEOUT_MS = 3000;
/** 归属地服务连不上时这段时间内不再查:审计写在请求路径上,不能让每个操作都陪着等一次超时 */
const GEO_BACKOFF_MS = 5 * 60 * 1000;
let geoUnavailableUntil = 0;

const GEO_TTL_MS = 30 * 24 * 3600_000;

/** 默认仅查本地缓存。显式启用后才通过 HTTPS 查询，旧缓存没有时间戳视为已过期。 */
export async function lookupGeo(store: KVStore, ip: string, enabled = false): Promise<GeoInfo> {
  const unknown = { region: "未知", regionKey: "unknown" };
  if (!isIP(ip) || ip.includes("%")) return unknown;
  if (isPrivate(ip)) return { region: "本地/内网", regionKey: "local" };
  const cached = await getJson<GeoInfo>(store, `geo:${ip}`);
  const now = Date.now();
  if (cached?.cachedAt && cached.cachedAt <= now && now - cached.cachedAt < GEO_TTL_MS) return cached;
  if (!enabled || now < geoUnavailableUntil) return unknown;
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}?lang=zh-CN`, {
      signal: AbortSignal.timeout(GEO_TIMEOUT_MS), redirect: "error",
    });
    if (!res.ok) throw new Error("查询失败");
    const d = await res.json() as { success?: boolean; country?: string; region?: string; city?: string };
    if (d.success !== true || !d.country) throw new Error("无地区信息");
    const geo = {
      region: [d.country, d.region, d.city].filter(Boolean).join(" "),
      regionKey: `${d.country}/${d.region ?? "?"}`,
      cachedAt: now,
    };
    await putJson(store, `geo:${ip}`, geo);
    return geo;
  } catch {
    geoUnavailableUntil = Date.now() + GEO_BACKOFF_MS;
    return unknown;
  }
}

/* ── 行为日志(每事件一个键,键名按时间排序;读取只取最近 N 条) ── */

const MAX_EVENTS = 20_000;

function eventKey(ts: string): string {
  const safe = ts.replace(/[:.]/g, "-");
  const rand = Math.floor(Math.random() * 1e6).toString(36);
  return `audit:${safe}-${rand}`;
}

async function persistEvent(
  store: KVStore,
  evt: Omit<AuditEvent, "ts">,
): Promise<void> {
  const ts = new Date().toISOString();
  const full: AuditEvent = { ...evt, ts };
  await putJson(store, eventKey(ts), full);
  // 偶尔修剪,控制总量
  if (Math.random() < 0.03) {
    const keys = await store.list("audit:");
    if (keys.length > MAX_EVENTS) {
      for (const k of keys.slice(0, keys.length - MAX_EVENTS)) await store.delete(k);
    }
  }
}

export async function logEvent(
  store: KVStore,
  evt: Omit<AuditEvent, "ts" | "region"> & { region?: string },
  geoEnabled = false,
): Promise<void> {
  const region = evt.region ?? (await lookupGeo(store, evt.ip, geoEnabled)).region;
  await withAccountWrite(store, evt.slug, () => persistEvent(store, { ...evt, region }));
}

export async function recentEvents(store: KVStore, limit = 200): Promise<AuditEvent[]> {
  const keys = await store.list("audit:"); // 已按键名(时间)升序
  const tail = keys.slice(Math.max(0, keys.length - limit));
  const results: (AuditEvent | null)[] = Array.from({ length: tail.length }, () => null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < tail.length) {
      const idx = cursor++;
      results[idx] = await getJson<AuditEvent>(store, tail[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(32, tail.length) }, worker));
  return results.filter((e): e is AuditEvent => e !== null).reverse(); // 最新在前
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
  geoEnabled = false,
): Promise<void> {
  const geo = await lookupGeo(store, ip, geoEnabled);
  await withAccountWrite(store, user.slug, async () => {
    const now = new Date().toISOString();
    const key = `seclogin:${user.slug}`;
    const rec = (await getJson<LoginSecurity>(store, key)) ?? {
      slug: user.slug,
      name: user.name,
      regions: {},
    };
    rec.name = user.name;
    const region = rec.regions[geo.regionKey];
    if (region) {
      region.lastIp = ip || region.lastIp;
      region.lastAt = now;
      region.count += 1;
      region.region = geo.region;
    } else {
      rec.regions[geo.regionKey] = {
        region: geo.region,
        lastIp: ip,
        firstAt: now,
        lastAt: now,
        count: 1,
      };
    }
    await putJson(store, key, rec);
    await persistEvent(store, {
      slug: user.slug,
      name: user.name,
      action: "login",
      ip,
      region: geo.region,
    });
  });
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
  const recs = await Promise.all(keys.map((k) => getJson<LoginSecurity>(store, k)));
  const rows: SecurityRow[] = [];
  const now = Date.now();
  const since = now - 7 * 24 * 3600_000;
  for (const rec of recs) {
    if (!rec) continue;
    const regions = Object.values(rec.regions)
      .map((r) => ({ region: r.region, lastIp: r.lastIp, lastAt: r.lastAt, count: r.count }))
      .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
    const recent = Object.entries(rec.regions).filter(([key, region]) => {
      const last = Date.parse(region.lastAt);
      return key !== "unknown" && key !== "local" && last >= since && last <= now;
    });
    rows.push({
      slug: rec.slug,
      name: rec.name,
      regionCount: regions.length,
      flagged: recent.length >= 2,
      regions,
    });
  }
  // 疑似共享的排前面
  rows.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.regionCount - a.regionCount);
  return rows;
}
