/**
 * 从 aipiaxi 页面内嵌的 `window.__INITIAL_PINIA_DATA__` JSON 中提取剧本正文。
 *
 * 背景:aipiaxi 是 Vue SPA,正文以 JSON 形式注入页面(SSR 数据),再由 Vue 渲染成 DOM。
 * - 新编辑器(is_new_editor:1):content 即 `<p class="xj-paragraph" type="conversation">` 格式
 * - 老编辑器(is_new_editor:0):content 是 `<p style="color:#xxx" data-number>角色:台词` 格式,
 *   且页面**不渲染** .xj-article DOM —— 只能从 JSON 拿到正文
 * 直接读 JSON 比抓渲染后的 DOM 更可靠(无渲染时机依赖、不挑编辑器版本)。
 */

export interface AipiaxiState {
  content: string;
  roleNames: string[];
}

/** 从 fromIndex 处的 `{` 开始,按括号配对(感知字符串/转义)切出完整 JSON 对象 */
function sliceJsonObject(text: string, fromIndex: number): string | null {
  const start = text.indexOf("{", fromIndex);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** 递归找出既有字符串 content、又有数组 role 的节点(即剧本对象);取 content 最长者 */
function findArticleNode(obj: unknown): { content: string; role: unknown[] } | null {
  let best: { content: string; role: unknown[] } | null = null;
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    if (typeof rec.content === "string" && Array.isArray(rec.role)) {
      if (!best || rec.content.length > best.content.length) {
        best = { content: rec.content, role: rec.role };
      }
    }
    for (const v of Object.values(rec)) {
      if (v && typeof v === "object") visit(v);
    }
  };
  visit(obj);
  return best;
}

export function extractAipiaxiState(fullHtml: string): AipiaxiState | null {
  const markers = ["__INITIAL_PINIA_DATA__", "__INITIAL_DATA__", "__INITIAL_STATE__"];
  for (const marker of markers) {
    const at = fullHtml.indexOf(marker);
    if (at < 0) continue;
    const json = sliceJsonObject(fullHtml, at);
    if (!json) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      continue;
    }
    const article = findArticleNode(parsed);
    if (!article || !article.content) continue;
    const roleNames = article.role
      .map((r) => (r && typeof r === "object" ? (r as Record<string, unknown>).name : null))
      .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
      .map((n) => n.trim());
    return { content: article.content, roleNames };
  }
  return null;
}
