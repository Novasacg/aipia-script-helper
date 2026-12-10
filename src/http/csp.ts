/**
 * 页面 CSP。script 只允许本源 + 两页内联主题防闪 IIFE(sha256 hash);style 放行 inline(admin.html 有内联样式);
 * font 默认只放行本源;配了字体 CDN(FONT_ASSET_BASE,见 http/font-assets.ts)时由入口传入它的 origin。
 * img 只放行本源、data: 与剧本插图实际用到的图床(2026-10-19 扫描线上 script/article:static.aipiaxi.com 为主,
 * 个别老本引用 img.baidu.com);新增图源时在 IMG_HOSTS 补充。frame-ancestors none 防点击劫持。
 *
 * 改了 index.html / admin.html / studio.html 里的内联脚本必须同步 THEME_IIFE_HASH;test/csp.test.ts 会按页面实际内容校验。
 */
export const IMG_HOSTS = ["https://static.aipiaxi.com", "https://img.baidu.com"];
export const AIPIAXI_API_ORIGIN = "https://api.aipiaxi.com";
export const THEME_IIFE_HASH = "Vr7ElRvTd10/5qooDW3NyLgk+nzPlSj/ch9ocPh5XC0=";

// 首页在首屏按本机是否有会话选择入口，API 仍负责身份校验。
const SHELF_BOOT_HASH = "C4/mkHN7wYgyF9sVf5snUONuyTXvSakcwAHWws75PcE=";

export function buildCsp({ fontOrigins = [] }: { fontOrigins?: string[] } = {}): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'sha256-${THEME_IIFE_HASH}' 'sha256-${SHELF_BOOT_HASH}'`,
    "style-src 'self' 'unsafe-inline'",
    ["font-src 'self'", ...fontOrigins].join(" "),
    `img-src 'self' data: ${IMG_HOSTS.join(" ")}`,
    // 示范朗读 + 原站 BGM 的签名音频地址;data: 只用于首次点击时解锁 <audio> 的静音 WAV。
    "media-src 'self' blob: data: https://xaudio.aipiaxi.com",
    // 添加剧本由浏览器直接取爱Pia戏详情接口(服务器不连爱Pia戏;上游放行本站跨域)
    `connect-src 'self' ${AIPIAXI_API_ORIGIN}`,
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export const CSP = buildCsp();
