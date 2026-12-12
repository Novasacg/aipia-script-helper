export const SCRIPT_ID_RE = /^[\w-]{1,64}$/;
const ARTICLE_HOSTS = new Set(["www.aipiaxi.com", "aipiaxi.com", "m.aipiaxi.com"]);
/**
 * 浏览器交来的详情请求体上限。服务器不再自己连爱Pia戏(新服务器 IP 被它的阿里云高防拦了,且不必在服务器上保管
 * 它的 auth-key):添加剧本一律由玩家浏览器取详情接口,再把 JSON 的 data 交给服务器校验入库。
 */
export const MAX_PUBLIC_FETCH_BYTES = 8 * 1024 * 1024;

export class PublicFetchError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(`抓取失败:${detail}`, options);
    this.name = "PublicFetchError";
  }
}

interface AipiaxiArticleDetail {
  id?: number;
  name?: string;
  desc?: string;
  content?: string;
  /** 作者在原站填写的标签，如 ["轮本","游戏","历史","川剧"] */
  tag?: string[];
  /** 老编辑器可能只在 detail.role 里给角色列表 */
  roleNames?: string[];
}

function normalizeDigits(text: string): string {
  return text.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

function extractIdFromUrlString(raw: string): string | null {
  const candidate = /^(?:www\.|m\.)?aipiaxi\.com\//i.test(raw) ? `https://${raw}` : raw;
  try {
    const u = new URL(candidate);
    if (!ARTICLE_HOSTS.has(u.hostname)) return null;
    const m =
      u.pathname.match(/^\/article-detail\/(\d+)/) ??
      u.pathname.match(/^\/article\/(\d+)\/detail/) ??
      u.pathname.match(/^\/Index\/post\/id\/(\d+)/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** 从纯数字 ID、aipiaxi 链接(含无协议头)或分享文案中提取剧本 ID */
export function extractArticleId(input: string): string | null {
  const id = extractUnboundedArticleId(input);
  return id && SCRIPT_ID_RE.test(id) ? id : null;
}

function extractUnboundedArticleId(input: string): string | null {
  const s = normalizeDigits(input).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return s;
  const direct = extractIdFromUrlString(s);
  if (direct) return direct;
  const urlMatch = s.match(/https?:\/\/[^\s"'<>]+/i) ?? s.match(/(?:www\.|m\.)?aipiaxi\.com\/[^\s"'<>]+/i);
  if (urlMatch) {
    const cleaned = urlMatch[0].replace(/[，。,.;；!！?？)）\]】》"'`]+$/, "");
    const fromUrl = extractIdFromUrlString(cleaned);
    if (fromUrl) return fromUrl;
  }
  const idMatch = s.match(/(?:本号|剧本号|剧号|房间号|ID)\s*[:：#]?\s*(\d{3,})/i);
  if (idMatch) return idMatch[1];
  return null;
}

export function articleUrl(id: string): string {
  return `https://m.aipiaxi.com/article/${id}/detail`;
}

function asArticleDetail(value: unknown): AipiaxiArticleDetail | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const detail = value as Record<string, unknown>;
  if (typeof detail.content !== "string" || !detail.content) return null;
  if (detail.name != null && typeof detail.name !== "string") return null;
  if (detail.desc != null && typeof detail.desc !== "string") return null;
  const tag = Array.isArray(detail.tag)
    ? detail.tag.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim().slice(0, 20)).slice(0, 20)
    : undefined;
  const roleNames = Array.isArray(detail.role)
    ? [...new Set(
        detail.role
          .map((r) => (r && typeof r === "object" && typeof (r as { name?: unknown }).name === "string"
            ? (r as { name: string }).name.trim()
            : ""))
          .filter((n) => n.length > 0 && n.length <= 24),
      )].slice(0, 60)
    : undefined;
  return {
    content: detail.content,
    name: typeof detail.name === "string" ? detail.name : undefined,
    desc: typeof detail.desc === "string" ? detail.desc : undefined,
    ...(tag ? { tag } : {}),
    ...(roleNames?.length ? { roleNames } : {}),
  };
}

/**
 * 玩家浏览器取回的详情(上游 JSON 的 data 字段原样):校验后拼成与原页面同结构的 HTML + 上游 tag(仅作分类提示) + 角色名。
 * 内容由已登录用户提交,服务器无法再向上游核对,与书签导入同一信任级别。
 */
export function articleDetailFromBrowser(
  id: string,
  value: unknown,
): { html: string; upstreamTags: string[]; knownRoles: string[] } {
  return prepareBrowserArticle(id, value)();
}

/** 本号先校验。已有剧本只取封面时，保留已有正文，也省去构造整本 HTML。 */
export function prepareBrowserArticle(id: string, value: unknown) {
  if (!SCRIPT_ID_RE.test(id)) throw new PublicFetchError("本号无效");
  const upstreamId = value && typeof value === "object" ? (value as Record<string, unknown>).id : undefined;
  if (upstreamId !== undefined && ((typeof upstreamId !== "number" && typeof upstreamId !== "string") || String(upstreamId) !== id)) {
    throw new PublicFetchError("浏览器取回的不是这个本号的剧本");
  }
  return () => {
    const detail = asArticleDetail(value);
    if (!detail) throw new PublicFetchError("浏览器取回的内容里没有剧本正文");
    return { html: detailToHtml(id, detail), upstreamTags: detail.tag ?? [], knownRoles: detail.roleNames ?? [] };
  };
}

function detailToHtml(id: string, detail: AipiaxiArticleDetail): string {
  const title = detail.name || `剧本 ${id}`;
  const description = detail.desc || "";
  return `<!doctype html><html><head><title>${esc(title)} - 爱Pia戏网</title><meta name="description" content="${escAttr(
    description,
  )}"></head><body><div class="xj-article">${detail.content}</div></body></html>`;
}

function esc(s: string): string {
  return s.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch] ?? ch);
}

function escAttr(s: string): string {
  return esc(s).replace(/"/g, "&quot;");
}
