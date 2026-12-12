/**
 * 字体走 CDN(FONT_ASSET_BASE,如 https://xxx.cos.ap-guangzhou.myqcloud.com):服务器出口带宽小,
 * 字体占首次打开剧本流量的大头。字体 CSS 里每个分片先从 CDN 取,取不到(CDN 挂了、CORS 没配好、404)
 * 浏览器自动回落本机 /fonts/,所以 CDN 配错最多是慢,不会没字体。CSP 的 font-src 要同步放行 CDN 的 origin。
 */

export interface FontAssetBase {
  /** 去掉末尾斜杠的前缀,拼上 /fonts/... */
  base: string;
  /** CSP font-src 与 preconnect 用 */
  origin: string;
}

/** 只认 https 地址(可带路径);空或不合法返回 null,调用方按没配处理 */
export function parseFontAssetBase(raw: string | undefined): FontAssetBase | null {
  if (!raw || /\p{Cc}/u.test(raw)) return null;
  const base = raw.trim();
  if (!base) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || /[?#]/.test(url.href) || url.username || url.password) return null;
  return { base: url.href.replace(/\/+$/, ""), origin: url.origin };
}

/** 把字体 CSS 里的 url(/fonts/…) 改成「CDN 优先、本机兜底」两个来源 */
export function rewriteFontCss(css: string, base: string): string {
  const quoted = (value: string) => `url("${value.replace(/["\\]/g, "\\$&")}")`;
  return css.replace(
    /url\((\/fonts\/[^)\s]+)\)((?:\s*format\([^)]*\))?)/g,
    (_match, path: string, format: string) => `${quoted(base + path)}${format},${quoted(path)}${format}`,
  );
}
