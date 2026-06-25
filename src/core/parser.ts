import { parse, HTMLElement } from "node-html-parser";
import type { Paragraph, ParagraphType, RoleInfo, ScriptDoc, ScriptSource } from "../types.ts";
import { extractAipiaxiState } from "./aipiaxi-state.ts";
import { sha256Hex } from "./hash.ts";

export const PARSER_VERSION = 8;

export interface PageParts {
  title: string;
  description: string;
  articleHtml: string;
  /** 老编辑器从 JSON 拿到的角色名,供按 `角色:台词` 识别台词 */
  knownRoles?: string[];
}

/**
 * 从完整页面 HTML 中提取标题、简介与正文。
 * 优先用已渲染的 `.xj-article` DOM(新编辑器,含 .xj-paragraph);
 * 若 DOM 未渲染正文,则回退到页面 JSON 里的 content(老编辑器/未渲染场景)。
 * 都拿不到返回 null。
 */
export function extractPageParts(fullHtml: string): PageParts | null {
  const root = parse(fullHtml);
  const rawTitle = (root.querySelector("title")?.text ?? "").trim();
  const title = rawTitle.replace(/\s*-\s*爱[Pp]ia戏网[\s\S]*$/, "").trim() || `剧本`;
  const description =
    root.querySelector('meta[name="description"]')?.getAttribute("content")?.trim() ?? "";

  // 1) 已渲染的新编辑器正文(含 .xj-paragraph)→ 走原路径,保持既有解析结果与缓存哈希
  const domArticle = root.querySelector(".xj-article");
  if (domArticle && domArticle.querySelector(".xj-paragraph")) {
    return { title, description, articleHtml: domArticle.outerHTML };
  }

  // 2) 回退:从页面 JSON 取 content(老编辑器,或 DOM 尚未渲染)
  const state = extractAipiaxiState(fullHtml);
  if (state && state.content.trim()) {
    return {
      title,
      description,
      articleHtml: `<div class="xj-article">${state.content}</div>`,
      knownRoles: state.roleNames,
    };
  }

  // 3) 兜底:有 .xj-article 容器但无 xj-paragraph(尽力解析)
  if (domArticle) return { title, description, articleHtml: domArticle.outerHTML };
  return null;
}

/** structuredText 处理 <br> 为换行;逐行修剪、去空行 */
function textOf(el: HTMLElement): string {
  return el.structuredText
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** 去掉台词开头的 `角色名：` 前缀(全/半角冒号) */
function stripRolePrefix(text: string, role: string): string {
  const t = text.trimStart();
  if (t.startsWith(role)) {
    const rest = t.slice(role.length).trimStart();
    if (rest.startsWith("：") || rest.startsWith(":")) return rest.slice(1).trim();
  }
  return text.trim();
}

/** voice-effect 行没有 label 属性,从 `角色名：台词` 文本解析 */
function parseRoleLine(text: string): { role: string; text: string } | null {
  const m = text.match(/^\s*([^：:\n]{1,20})[：:]\s*([\s\S]*)$/);
  if (!m) return null;
  return { role: m[1].trim(), text: m[2].trim() };
}

const CN_NUM = "一二三四五六七八九十百千万两〇零0-9";
const SECTION_PREFIX_RE = new RegExp(
  `^(?:第?[${CN_NUM}]+(?:幕|场|章|节|课|回|段|部分)|第?[${CN_NUM}]+组(?:CP)?|[上中下]幕|序幕|楔子|尾声|番外)$`,
  "iu",
);
const NON_DIALOGUE_PREFIX_RE =
  /(?:旁白|全员|全体|众人|合|合读|齐读|报幕|作者|编剧|导演|策划|后期|美工|监制|出品|制作|剧本|简介|剧情|主题|题目|标题|声明|禁商|禁止商用|开本提醒|提醒|提示|注意|备注|注明|注|BGM|BG|音乐|音效|歌名|歌曲|歌词|唱词|CV|CAST|STAFF|SC|ED|宣传|翻唱|场控|剧务|填词|修音|分流|画师|字幕|片源|主唱|歌手)/iu;
const ROLE_NAME_RE = /^[\p{Script=Han}A-Za-z0-9][\p{Script=Han}A-Za-z0-9·・•._\-()（）\s]{0,19}$/u;

function compactRole(s: string): string {
  return s.replace(/\s+/g, "");
}

function isSectionPrefix(role: string): boolean {
  return SECTION_PREFIX_RE.test(compactRole(role));
}

function isLikelyPlainRoleName(role: string): boolean {
  const compact = compactRole(role);
  if (!compact || compact.length > 20) return false;
  if (NON_DIALOGUE_PREFIX_RE.test(compact) || isSectionPrefix(compact)) return false;
  if (/^(?:\d+|[0-9]{1,2}[:：][0-9]{2})$/.test(compact)) return false;
  if (/[，。！？；、“”‘’《》<>〈〉【】[\]{}]/.test(role)) return false;
  if (/[说问答道曰想叹笑喊哭念唱]$/.test(compact) && compact.length > 1) return false;
  return ROLE_NAME_RE.test(role);
}

function hasSpokenCue(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^[（(][^）)]{1,24}[）)]/.test(t)) return true;
  if (/[。！？?!…]|\.{2,}|[“”「」]/.test(t)) return true;
  if (/[，,；;]/.test(t) && /[我你他她它咱吾朕臣妾君卿]/.test(t)) return true;
  if (/[~～]/.test(t) && /[啊呀呢吧啦哦嘛]/.test(t)) return true;
  return false;
}

function looksLikeProductionOrContactLine(role: string, text: string): boolean {
  const compact = compactRole(role);
  const full = `${role}：${text}`.trim();
  const right = text.trim();
  if (!right) return true;
  if (/(?:QQ|QQ群|微信|公众号|微博|B站|BV号?|群号|粉丝群|考核群|交流群|审核群|互动群|联系)/i.test(compact)) {
    return true;
  }
  if (/^(?:\d[\d\s-]{4,}|[A-Za-z]{1,6}[A-Za-z0-9_-]{5,}|https?:\/\/\S+)$/i.test(right)) {
    return true;
  }
  if (hasSpokenCue(right)) return false;
  if (/(?:QQ|微信|公众号|微博|B站|BV[0-9A-Za-z]+|欢迎收看|搜索|搜[“"]?|加群|私戳|考核|粉丝|互动|出品|剧团|社团|工作室)/i.test(full)) {
    return true;
  }
  const listSeparators = (right.match(/[、&＆/／]/g) ?? []).length;
  if (listSeparators >= 1 && /(?:【[^】]+】|\[[^\]]+\]|CV|staff|声|配音|录音|组|社|团|工作室)/i.test(right)) {
    return true;
  }
  if (listSeparators >= 2) return true;
  return false;
}

function djb2Hex(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

interface RawPara {
  dataId: string | null;
  type: ParagraphType;
  text: string;
  role?: string;
  roleId?: string;
  align?: "center";
  voiceEffect?: boolean;
  src?: string;
  plainCandidate?: { role: string; text: string };
}

function classify(el: HTMLElement, knownRoles: Set<string>): RawPara | null {
  const tag = (el.tagName ?? "").toUpperCase();
  const dataId = el.getAttribute("data-id") ?? null;
  const cls = el.classList;
  const text = textOf(el);

  if (tag === "P") {
    if (el.getAttribute("type") === "conversation") {
      const label = el.getAttribute("label")?.trim();
      if (label) {
        return {
          dataId,
          type: "dialogue",
          role: label,
          roleId: el.getAttribute("role-id") ?? undefined,
          text: stripRolePrefix(text, label),
        };
      }
      const parsed = parseRoleLine(text);
      if (parsed) return { dataId, type: "dialogue", role: parsed.role, text: parsed.text };
      return text ? { dataId, type: "narration", text } : null;
    }
    if (el.getAttribute("data-type") === "voice-effect") {
      const parsed = parseRoleLine(text);
      if (parsed) {
        return { dataId, type: "dialogue", voiceEffect: true, role: parsed.role, text: parsed.text };
      }
      return text ? { dataId, type: "narration", voiceEffect: true, text } : null;
    }
    if (el.querySelector("span.xj-sound-effect")) return { dataId, type: "sound", text };
    if (el.querySelector("span.xj-emphasize")) return { dataId, type: "emphasis", text };
    const img = el.querySelector("img");
    if (img) return { dataId, type: "image", text, src: img.getAttribute("src") ?? undefined };
    if (!text) return null;
    const parsed = parseRoleLine(text);
    if (parsed && isSectionPrefix(parsed.role)) return { dataId, type: "heading", text };
    // 老编辑器:有站点角色表时优先信角色表。
    if (parsed && knownRoles.has(parsed.role)) {
      return { dataId, type: "dialogue", role: parsed.role, text: parsed.text };
    }
    // 剧情歌/读文本:无 xj 标记的 `<p>` 常直接写 `角色名:台词`。
    // 这里先记录候选,稍后结合全局上下文判断,避免把 CV 表、群号、宣传入口误收为角色。
    if (parsed && isLikelyPlainRoleName(parsed.role)) {
      return { dataId, type: "narration", text, plainCandidate: parsed };
    }
    const align = /text-align:\s*center/.test(el.getAttribute("style") ?? "") ? "center" : undefined;
    return { dataId, type: "narration", text, ...(align ? { align } : {}) };
  }

  if (tag === "DIV") {
    if (el.getAttribute("data-type") === "boundary") return { dataId, type: "boundary", text: "" };
    if (cls.contains("xj-backgound-music")) {
      const inner = el.querySelector(".xj-backgound-music-content");
      return { dataId, type: "bgm", text: inner ? textOf(inner) : text };
    }
    if (cls.contains("xj-announce")) {
      const inner = el.querySelector(".xj-announce-content");
      return { dataId, type: "announce", text: inner ? textOf(inner) : text };
    }
    if (cls.contains("xj-prelude")) return { dataId, type: "prelude", text };
    if (cls.contains("xj-lyrics")) return { dataId, type: "lyrics", text };
    const img = el.querySelector("img");
    if (img) return { dataId, type: "image", text, src: img.getAttribute("src") ?? undefined };
    return text ? { dataId, type: "narration", text } : null;
  }

  if (tag === "HR") return { dataId, type: "boundary", text: "" };
  if (/^H[1-6]$/.test(tag)) return { dataId, type: "heading", text };
  return text ? { dataId, type: "narration", text } : null;
}

function resolvePlainRoleCandidates(raws: RawPara[]): RawPara[] {
  const stats = new Map<string, { total: number; spoken: number }>();
  for (const raw of raws) {
    const c = raw.plainCandidate;
    if (!c || looksLikeProductionOrContactLine(c.role, c.text)) continue;
    const s = stats.get(c.role) ?? { total: 0, spoken: 0 };
    s.total += 1;
    if (hasSpokenCue(c.text)) s.spoken += 1;
    stats.set(c.role, s);
  }

  return raws.map((raw) => {
    const c = raw.plainCandidate;
    if (!c) return raw;
    const { plainCandidate: _plainCandidate, ...rest } = raw;
    const s = stats.get(c.role);
    const accept = Boolean(s && !looksLikeProductionOrContactLine(c.role, c.text) && (hasSpokenCue(c.text) || s.spoken > 0));
    return accept ? { ...rest, type: "dialogue", role: c.role, text: c.text } : rest;
  });
}

export interface ParseMeta {
  id: string;
  url: string;
  title: string;
  description: string;
  source: ScriptSource;
  fetchedAt: string;
}

export async function parseArticle(
  meta: ParseMeta,
  articleHtml: string,
  knownRoles: string[] = [],
): Promise<ScriptDoc> {
  const root = parse(articleHtml);
  let article = root.querySelector(".xj-article") ?? root;
  // 老编辑器 JSON 正文可能带 <html><head><body> 外壳,钻到真正放段落的 body 再遍历
  const body = article.querySelector("body");
  if (body) article = body;
  const roleSet = new Set(knownRoles);

  const rawCandidates: RawPara[] = [];
  for (const child of article.childNodes) {
    if (!(child instanceof HTMLElement)) continue;
    const para = classify(child, roleSet);
    if (para) rawCandidates.push(para);
  }
  const raws = resolvePlainRoleCandidates(rawCandidates);

  // 段落 ID:优先 data-id(站点 nanoid,稳定);缺失/重复时用位置+文本哈希兜底
  const seen = new Set<string>();
  const paragraphs: Paragraph[] = raws.map((raw, index) => {
    let id = raw.dataId ?? `p${index}-${djb2Hex(raw.text)}`;
    while (seen.has(id)) id = `${id}-x`;
    seen.add(id);
    const { dataId: _dataId, ...rest } = raw;
    return { id, index, ...rest };
  });

  // 角色表:按首次出现顺序分配 colorIndex
  const roleMap = new Map<string, RoleInfo>();
  const voiceCount = new Map<string, number>(); // 角色 → 干音台词数,用于判定"全干音=音效角色"
  for (const p of paragraphs) {
    if (p.type !== "dialogue" || !p.role) continue;
    const existing = roleMap.get(p.role);
    if (existing) {
      existing.lineCount += 1;
      if (!existing.roleId && p.roleId) existing.roleId = p.roleId;
    } else {
      roleMap.set(p.role, {
        name: p.role,
        roleId: p.roleId ?? null,
        colorIndex: roleMap.size,
        lineCount: 1,
      });
    }
    if (p.voiceEffect) voiceCount.set(p.role, (voiceCount.get(p.role) ?? 0) + 1);
  }
  // 台词全部为干音的角色标记为音效(contentHash 不含此标记,缓存不受影响)
  for (const r of roleMap.values()) {
    if ((voiceCount.get(r.name) ?? 0) === r.lineCount) r.voiceEffect = true;
  }
  const roles = [...roleMap.values()];

  const contentHash = await sha256Hex(
    JSON.stringify(paragraphs.map((p) => [p.id, p.type, p.role ?? "", p.text])),
  );

  // 截断启发式:无登录样本下的保守判断 —— 公开抓取且正文很短时提示可能不完整。
  // UI 只显示提示徽章并引导书签导入,不做硬性判定。
  const dialogueCount = roles.reduce((n, r) => n + r.lineCount, 0);
  const maybeTruncated =
    meta.source === "public-fetch" && (dialogueCount < 20 || articleHtml.length < 12_000);

  return {
    id: meta.id,
    url: meta.url,
    title: meta.title,
    description: meta.description,
    source: meta.source,
    fetchedAt: meta.fetchedAt,
    parserVersion: PARSER_VERSION,
    contentHash,
    maybeTruncated,
    roles,
    paragraphs,
  };
}
