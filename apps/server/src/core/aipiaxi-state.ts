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

interface Candidate {
  content: string;
  role: unknown[];
  id?: string;
  detail: boolean;
}

const MAX_NODES = 20_000;
const MAX_DEPTH = 40;

/** 只检查有限个节点。截断搜索时不把仅见的一份无编号内容认作唯一候选。 */
function collectArticles(root: unknown, candidates: Candidate[]): boolean {
  const queue = [{ value: root, depth: 0, detail: false }];
  let scanned = 0;
  let complete = true;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const { value, depth, detail } = queue[cursor];
    if (!value || typeof value !== "object") continue;
    const rec = value as Record<string, unknown>;
    if (typeof rec.content === "string" && rec.content.trim() && Array.isArray(rec.role)) {
      const id = rec.id ?? rec.articleId ?? rec.article_id ?? rec.scriptId;
      candidates.push({
        content: rec.content, role: rec.role, detail,
        id: id == null || id === "" ? undefined : typeof id === "string" || typeof id === "number" ? String(id) : "",
      });
    }
    for (const key in rec) {
      if (++scanned > MAX_NODES) return false;
      const child = rec[key];
      if (!Object.hasOwn(rec, key) || !child || typeof child !== "object") continue;
      if (depth >= MAX_DEPTH) { complete = false; continue; }
      queue.push({ value: child, depth: depth + 1, detail: /^(?:article|article[_-]?detail|detail)$/i.test(key) });
    }
  }
  return complete;
}

export function extractAipiaxiState(fullHtml: string, scriptId?: string): AipiaxiState | null {
  const markers = ["__INITIAL_PINIA_DATA__", "__INITIAL_DATA__", "__INITIAL_STATE__"];
  const candidates: Candidate[] = [];
  let complete = true;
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
    if (!collectArticles(parsed, candidates)) complete = false;
  }
  const exact = scriptId ? candidates.filter(c => c.id === scriptId) : [];
  const article = exact.find(c => c.detail) ?? exact[0] ??
    (complete && candidates.length === 1 && (!scriptId || candidates[0].id === undefined) ? candidates[0] : undefined);
  if (!article) return null;
  const roleNames = article.role.slice(0, 500)
    .map(r => (r && typeof r === "object" ? (r as Record<string, unknown>).name : null))
    .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
    .map(n => n.trim());
  return { content: article.content, roleNames };
}
