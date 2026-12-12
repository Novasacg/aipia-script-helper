import { parse, HTMLElement, TextNode } from "node-html-parser";
import type { InlineCue, Paragraph, ParagraphType, RoleInfo, ScriptDoc, ScriptSource } from "../types.ts";
import { extractAipiaxiState } from "./aipiaxi-state.ts";
import { sha256Hex } from "./hash.ts";

export function paragraphContentHash(paragraphs: Paragraph[]): Promise<string> {
  return sha256Hex(
    JSON.stringify(
      paragraphs.map((p) => [
        p.id,
        p.type,
        p.role ?? "",
        p.text,
        ...(p.voiceEffect ? ["ve"] : []),
        ...(p.cue ? [`cue:${p.cue}`] : []),
      ]),
    ),
  );
}

export const PARSER_VERSION = 13;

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
export function extractPageParts(fullHtml: string, scriptId?: string): PageParts | null {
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
  const state = extractAipiaxiState(fullHtml, scriptId);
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

/** 去掉台词末尾常见的 `-CV/配音社团` 署名,避免当成正文参与分析 */
function stripTrailingCastCredit(text: string): string {
  const t = text.trim();
  const explicitCredit = /(?:配音|广播剧社|高校配音联盟|工作室|社团|剧社|CV|staff|STAFF)/i;
  // 括号结尾 `）— ...` 仅在明确含 CV/社团关键词时才剥离,免误伤 `（停顿）—我也去` 这类台词
  const m = t.match(/^([\s\S]*?[。！？?!…」”)])\s*[-—]\s*([\p{Script=Han}A-Za-z0-9·・•._\s（）()]{1,28})$/u);
  if (!m) return t;
  const credit = m[2].trim();
  if (/[。！？?!…，,；;、：“”"「」]/.test(credit)) return t;
  if (explicitCredit.test(credit)) return m[1].trim();
  if (/[)）]$/.test(m[1])) return t;
  if (/^[我你他她它咱这那别不要快走啊呀呢吧吗哦嗯]/.test(credit)) return t;
  if (credit.length <= 12) return m[1].trim();
  return t;
}

/** 干音行首常带 BGM 时间点:`00:34小禾:`、`(1:40)警察:`、`1:01老板:` */
const TIMECODE_RE = /^\s*[（(]?\s*(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[:：]\s*(\d{2}))?\s*[）)]?\s*/;

function splitTimecode(text: string): { cue?: string; rest: string } {
  const m = text.match(TIMECODE_RE);
  if (!m) return { rest: text };
  const rest = text.slice(m[0].length);
  if (!rest.trim()) return { rest: text };
  return { cue: [m[1].padStart(2, "0"), m[2], m[3]].filter(Boolean).join(":"), rest };
}

interface RoleLine {
  role: string;
  text: string;
  cue?: string;
}

/** 整句包在括号里的台词(电话音、回忆音):`「言母:……」`、`【陈立国:……】` */
const WRAPPED_LINE_CLOSE: Record<string, string> = { "「": "」", "『": "』", "【": "】", "[": "]" };
/** 名字前的方位/状态提示:`(门外)谷语母亲:……` */
const LEADING_DIRECTION_RE = /^[（(]([^（）()]{1,10})[）)]+\s*/;

/**
 * 从 `[时间点]角色名：台词` 文本解析说话人(voice-effect 行没有 label 属性)。
 * spoken=true 表示站点已把这一行标成台词/干音,才进一步拆外层括号和名字前的提示;
 * 普通段落不拆,避免把 `【地点:咖啡厅】` 之类的说明误认成角色。
 */
function parseRoleLine(text: string, spoken = false): RoleLine | null {
  const { cue, rest } = splitTimecode(text);
  let body = rest.trimStart();
  const close = spoken ? WRAPPED_LINE_CLOSE[body[0]] ?? "" : "";
  if (close) body = body.slice(1);
  const direction = spoken ? body.match(LEADING_DIRECTION_RE) : null;
  if (direction) body = body.slice(direction[0].length);
  const m = body.match(/^\s*([^：:\n]{1,20})[：:]\s*([\s\S]*)$/);
  if (!m) return null;
  const role = m[1].trim();
  // `(1:40)` 这类残缺时间点、仍以括号开头的,不是角色
  if (/^[[【〔「『《<〈(（]/.test(role)) return null;
  // 冒号前带句读或语气符号,说明那是一句话而不是名字(如「准备好了吗？321~开始喽！(CV:…)」);
  // 单独的「？」「？？」是作者有意写的神秘说话人,不在此列
  if (/[，,。！!~～…、]/.test(role)) return null;
  // `[音效-八戒:小僧我本是~]`、`【BGM:…】` 是音效说明
  if (close && isNonDialoguePrefix(role)) return null;
  let speech = m[2];
  // 去掉与开头配对的收尾括号(其后可能还跟着 `——CV某某` 署名)
  if (close) speech = speech.replace(new RegExp(`\\${close}(?=\\s*(?:[-—].*)?$)`), "");
  const lead = direction ? `（${direction[1].trim()}）` : "";
  return { role, text: lead + stripTrailingCastCredit(speech), ...(cue ? { cue } : {}) };
}

const CN_NUM = "一二三四五六七八九十百千万两〇零0-9";
const SECTION_PREFIX_RE = new RegExp(
  `^(?:第?[${CN_NUM}]+(?:幕|场|章|节|课|回|段|部分)|第?[${CN_NUM}]+组(?:CP)?|[上中下]幕|序幕|楔子|尾声|番外)$`,
  "iu",
);
// 注意:不含「旁白」。pia 戏里「旁白/N」是需要真人朗读的正式角色(常有独立配色),
// 作者显式写「旁白:台词」时应识别成可选角色(新编辑器的 label=旁白 本就已按角色处理,这里保持一致)。
// 拆开精确匹配与子串匹配:短词「合/注/ED/SC/BG/CV」不能按子串拒掉「百合/沈合/Ed/Fred/Scarlett」等真名。
const NON_DIALOGUE_EXACT_RE =
  /^(?:全员|全体|众人|合|合读|齐读|报幕|播报|快讯|插播|注|备注|注明|BGM|BG|CV|CAST|STAFF|SC|ED|作者|编剧|导演|策划|后期|美工|监制|出品|制作|画师|字幕|片源|主唱|歌手|宣传|翻唱|场控|剧务|填词|修音|分流)$/iu;
const NON_DIALOGUE_SUBSTR_RE =
  /(?:全员|全体|众人|合读|齐读|报幕|播报|快讯|插播|作者|编剧|导演|策划|后期|美工|监制|出品|制作|剧本|简介|剧情|主题|题目|标题|声明|禁商|禁止商用|开本提醒|提醒|提示|注意|备注|注明|BGM|音乐|音效|歌名|歌曲|歌词|唱词|CAST|STAFF|宣传|翻唱|场控|剧务|填词|修音|分流|画师|字幕|片源|主唱|歌手|\b(?:CV|SC|ED|BG)\b)/iu;
const isNonDialoguePrefix = (role: string): boolean => {
  const c = compactRole(role);
  return NON_DIALOGUE_EXACT_RE.test(c) || NON_DIALOGUE_SUBSTR_RE.test(role);
};
/** 作者附注、人物设定里的 `标签:内容`(如「关于背景:」「性格:」),不是可演的角色 */
const META_LABEL_RE =
  /^(?:关于.{0,12}|最后的.{0,6}|后记|前言|序言?|写在.{0,10}|作者的话|作者有话说|碎碎念|角色分配|人物(?:介绍|简介|设定|关系|小传|问题|转变|矛盾|弧光|分析)|角色(?:介绍|简介|设定|小传|分析)|性格(?:特点)?|核心痛点|行动逻辑|故事背景|时代背景|背景|时间线|世界观|设定|龙套|主角|配角|鸣谢|特别鸣谢|彩蛋|地点|时间|场景|场地|画面|环境|镜头|天气)$/u;
const ROLE_NAME_RE = /^[\p{Script=Han}A-Za-z0-9][\p{Script=Han}A-Za-z0-9·・•._\-()（）\s]{0,19}$/u;
/** `林川(声音塌下去)` 这类「本名 + 括号」角色名 */
const ROLE_NOTE_RE = /^(.+?)\s*[（(]([^（）()]{1,16})[）)]$/u;
/** 括号表示身份区分(男/女/少年/甲乙…)时是另一个可选角色,不能并回本名 */
const ROLE_IDENTITY_NOTE_RE =
  /^(?:男|女|男声|女声|男版|女版|可男可女|男女不限|不限性别|性转|[0-9一二三四五六七八九十]+号?|[甲乙丙丁]|[A-Za-z]|少年|少女|青年|中年|老年|幼年|童年|孩童|儿童|孩子|小孩|幼时|儿时|小时候|成年|长大后|年少|年轻|老|小|大|旧|新|过去|现在|未来|回忆|前世|今生|本体|兼.{0,8}|CV.*)$/iu;
/** 括号是读法/状态提示(声音、语气、动作)时,应作为台词开头的舞台提示 */
const ROLE_DIRECTION_NOTE_RE =
  /[声音气息调语说念唱笑哭叹喘颤哑]|[，,]|压低|轻|低|停|顿|沉默|呼吸|急|慢|快|冷|淡|闭|望|看|决定|犹豫|内心|心声|画外|OS|VO/iu;
const CAST_HEADING_RE =
  /^(?:(?:主要|出场)?(?:人物|角色)(?:角色|介绍|简介|设定|小传|表|列表|关系|一览)?|主角|配角|龙套|人设|人物卡|CAST)$/iu;
const DUAL_GENDER_COUNT_RE =
  /(?:^|[「《【\s(（·\-_/+])([一二两三四五六七八九十\d])\s*男\s*([一二两三四五六七八九十\d])\s*女(?:$|[」》】\s)）·\-_/+])/u;
const DUAL_GENDER_REV_RE =
  /(?:^|[「《【\s(（·\-_/+])([一二两三四五六七八九十\d])\s*女\s*([一二两三四五六七八九十\d])\s*男(?:$|[」》】\s)）·\-_/+])/u;
const PLAYER_COUNT_RE = /(?:^|[「《【\s(（])(?:([一二两三四五六七八九十\d])\s*(?:普|男|女|人)|([单双三四五六七八九十])\s*普)(?:$|[」》】\s)）])/u;
const PLAYER_COUNT: Record<string, number> = {
  单: 1,
  一: 1,
  双: 2,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function compactRole(s: string): string {
  return s.replace(/\s+/g, "");
}

function isSectionPrefix(role: string): boolean {
  return SECTION_PREFIX_RE.test(compactRole(role));
}

function isMetaLabel(role: string): boolean {
  return META_LABEL_RE.test(compactRole(role));
}

function isCastHeading(text: string): boolean {
  const t = compactRole(text).replace(/[:：]$/, "").replace(/^[【[「《]|[】\]」》]$/g, "");
  return t.length > 0 && t.length <= 10 && CAST_HEADING_RE.test(t);
}

/** 人物介绍的典型写法:`109句。43岁,…`、`女,37岁,…`、`妻子,29岁,会计`,或不带说话语气的名词短语 */
function looksLikeCastDescription(text: string): boolean {
  const t = text.trim().replace(/^[（(][^）)]{0,16}[）)]\s*/, "");
  if (!t) return false;
  if (/^\d+\s*句/.test(t) || /\d+\s*岁/.test(t) || /^[男女][，,、。\s]/.test(t)) return true;
  if (/(?:性别|年龄|职业|身份|性格)[:：]/.test(t)) return true;
  if (/[！？!?…“”「」~～]|\.{2,}/.test(t) || /[我你咱]/.test(t)) return false;
  return t.length <= 120;
}

function splitRoleNote(role: string): { base: string; note: string } | null {
  const m = role.match(ROLE_NOTE_RE);
  const base = m?.[1].trim();
  return m && base ? { base, note: m[2].trim() } : null;
}

function isLikelyPlainRoleName(role: string): boolean {
  const compact = compactRole(role);
  if (!compact || compact.length > 20) return false;
  if (isNonDialoguePrefix(role) || isSectionPrefix(compact) || isMetaLabel(compact)) return false;
  // 纯数字:1–2 位多是列表序号、hh:mm 时间戳一律拒;但 ≥3 位常是编号型角色名
  // (如仿生人「19003」),放行成候选,由第二遍 resolvePlainRoleCandidates 按"重复+说话线索"证据裁定。
  if (/^[0-9]{1,2}$/.test(compact) || /^[0-9]{1,2}[:：][0-9]{2}$/.test(compact)) return false;
  if (/[，。！？；、“”‘’《》<>〈〉【】[\]{}]/.test(role)) return false;
  // 过滤「他轻声说:」「众人喊:」这类叙述动词短语,但放行「林念/顾念/沈笑」等常见两字姓名
  if (/[说问答道曰想叹笑喊哭念唱]$/.test(compact) && (compact.length >= 3 || /^[我你他她它咱谁]/.test(compact))) {
    return false;
  }
  return ROLE_NAME_RE.test(role);
}

function parseCountToken(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = /^\d$/.test(raw) ? Number(raw) : PLAYER_COUNT[raw];
  return Number.isFinite(n) && n > 0 ? n : null;
}

function expectedPlayableRoleCount(meta: ParseMeta): number | null {
  const text = `${meta.title} ${meta.description}`;
  const dual = text.match(DUAL_GENDER_COUNT_RE) ?? text.match(DUAL_GENDER_REV_RE);
  if (dual) {
    const a = parseCountToken(dual[1]);
    const b = parseCountToken(dual[2]);
    if (a && b) return a + b;
  }
  const m = text.match(PLAYER_COUNT_RE);
  return parseCountToken(m?.[1] ?? m?.[2]);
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
  cue?: string;
  plainCandidate?: RoleLine;
}

function classify(el: HTMLElement, knownRoles: Set<string>): RawPara | null {
  const tag = (el.tagName ?? "").toUpperCase();
  const attr = el.getAttribute("data-id");
  const dataId = attr?.trim() ? attr : null;
  const cls = el.classList;
  const text = textOf(el);

  if (tag === "P") {
    if (el.getAttribute("type") === "conversation") {
      const label = el.getAttribute("label")?.trim();
      if (label) {
        // 只有时间点后紧跟 `角色名:` 时才当时间点剥离,避免误伤以数字开头的台词
        const timed = splitTimecode(text);
        const withoutCue = timed.cue ? stripRolePrefix(timed.rest, label) : "";
        const cue = timed.cue && withoutCue !== timed.rest.trim() ? timed.cue : undefined;
        return {
          dataId,
          type: "dialogue",
          role: label,
          roleId: el.getAttribute("role-id") ?? undefined,
          text: stripTrailingCastCredit(cue ? withoutCue : stripRolePrefix(text, label)),
          ...(cue ? { cue } : {}),
        };
      }
      const parsed = parseRoleLine(text, true);
      if (parsed) return { dataId, type: "dialogue", ...parsed };
      return text ? { dataId, type: "narration", text } : null;
    }
    if (el.getAttribute("data-type") === "voice-effect") {
      const parsed = parseRoleLine(text, true);
      if (parsed) return { dataId, type: "dialogue", voiceEffect: true, ...parsed };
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
    if (parsed && knownRoles.has(parsed.role)) return { dataId, type: "dialogue", ...parsed };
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
    return accept ? { ...rest, type: "dialogue", ...c } : rest;
  });
}

/** `关于背景:…`、`性格:…` 之类作者附注退回旁白,保留原文标签 */
function demoteMetaLabels(raws: RawPara[]): RawPara[] {
  return raws.map((raw) => {
    if (raw.type !== "dialogue" || !raw.role || !isMetaLabel(raw.role)) return raw;
    const { role, roleId: _roleId, cue: _cue, voiceEffect: _voiceEffect, ...rest } = raw;
    return { ...rest, type: "narration", text: `${role}：${raw.text}` };
  });
}

/** `林川(声音塌下去)` 并回 `林川`,括号内容作为台词开头的舞台提示;身份区分(男/女/少年…)保持独立角色 */
function mergeRoleVariants(raws: RawPara[]): RawPara[] {
  const names = new Set(raws.filter((raw) => raw.type === "dialogue" && raw.role).map((raw) => raw.role!));
  return raws.map((raw) => {
    if (raw.type !== "dialogue" || !raw.role) return raw;
    const split = splitRoleNote(raw.role);
    if (!split || ROLE_IDENTITY_NOTE_RE.test(split.note)) return raw;
    if (!names.has(split.base) && !ROLE_DIRECTION_NOTE_RE.test(split.note)) return raw;
    const { roleId: _roleId, ...rest } = raw;
    return { ...rest, role: split.base, text: `（${split.note}）${raw.text}` };
  });
}

/**
 * 「人物角色/主角/配角/人物介绍:」标题之后的 `角色:简介` 是人物介绍而不是台词:
 * 不计台词数、不做标注,阅读器单独排版。遇到分隔线、幕、BGM、音效或非人物标题结束;
 * 同一段里角色重复出现或文本像在说话时也立即结束,避免把紧随其后的正文吞进去。
 */
function markCastSections(raws: RawPara[]): RawPara[] {
  const knownRoles = new Set(raws.filter((raw) => raw.type === "dialogue" && raw.role).map((raw) => raw.role!));
  let inCast = false;
  let seen = new Set<string>();
  return raws.map((raw) => {
    if (raw.type === "heading" || raw.type === "narration" || raw.type === "emphasis") {
      if (isCastHeading(raw.text)) {
        inCast = true;
        seen = new Set();
        return raw;
      }
      if (raw.type === "heading") inCast = false;
      if (!inCast || raw.type !== "narration") return raw;
      // 「郝合理 (兼其他角色):牛翠花的孙子…」这类没被识别成台词的介绍行
      const parsed = parseRoleLine(raw.text);
      const base = parsed ? splitRoleNote(parsed.role)?.base ?? parsed.role : "";
      if (!parsed || !knownRoles.has(base) || seen.has(base)) return raw;
      if (looksLikeProductionOrContactLine(parsed.role, parsed.text)) return raw;
      seen.add(base);
      return toCast(raw, parsed.role, parsed.text);
    }
    if (raw.type !== "dialogue") {
      if (raw.type !== "image") inCast = false;
      return raw;
    }
    if (!inCast || !raw.role) return raw;
    const base = splitRoleNote(raw.role)?.base ?? raw.role;
    if (seen.has(base) || !looksLikeCastDescription(raw.text)) {
      inCast = false;
      return raw;
    }
    seen.add(base);
    return toCast(raw, raw.role, raw.text);
  });
}

function toCast(raw: RawPara, role: string, text: string): RawPara {
  const { roleId: _roleId, cue: _cue, voiceEffect: _voiceEffect, align: _align, ...rest } = raw;
  const split = splitRoleNote(role);
  return split
    ? { ...rest, type: "cast", role: split.base, text: `（${split.note}）${text}` }
    : { ...rest, type: "cast", role, text };
}

const INLINE_CUE_SELECTOR = '.xj-tips, [type="xj-tips"], .xj-sound-effect, .xj-emphasize';

/** 原始节点和最终正文都忽略空白来对齐，区间仍指向未经改写的正文。
 * 连普通文字一起遍历，避免同一个词既是动作又是台词时标错位置。 */
function inlineCues(el: HTMLElement, para: RawPara): InlineCue[] {
  if ((para.type !== "dialogue" && para.type !== "narration") || !el.querySelector(INLINE_CUE_SELECTOR)) return [];
  const marks: InlineCue[] = [];
  let source = "";
  function visit(node: HTMLElement | TextNode) {
    if (node instanceof TextNode) {
      source += node.text.replace(/\s/g, "");
      return;
    }
    const cls = node.classList;
    const kind = cls.contains("xj-tips") || node.getAttribute("type") === "xj-tips" ? "direction"
      : cls.contains("xj-sound-effect") ? "sound" : cls.contains("xj-emphasize") ? "emphasis" : null;
    if (kind) {
      const start = source.length;
      source += node.text.replace(/\s/g, "");
      if (source.length > start) marks.push({ start, end: source.length, kind });
    } else {
      for (const child of node.childNodes) {
        if (child instanceof HTMLElement || child instanceof TextNode) visit(child);
      }
    }
  }
  visit(el);
  const offsets: number[] = [];
  let body = "";
  for (const match of para.text.matchAll(/\S/g)) {
    offsets.push(match.index);
    body += match[0];
  }
  if (!body) return [];

  // 去掉角色前缀、时间码和末尾署名后，正文通常是源文本的连续子串。
  // 名字附带的读法有时由解析器移到正文开头，这段合成文字不占原文区间。
  const role = (el.getAttribute("label") || para.role || "").replace(/\s/g, "");
  const timed = splitTimecode(source).rest;
  const prefix = role && (timed.startsWith(role + "：") || timed.startsWith(role + ":"))
    ? source.length - timed.length + role.length + 1 : 0;
  let start = source.indexOf(body, prefix);
  let shift = 0;
  if (start < 0 && para.type === "dialogue") {
    shift = body.match(/^（[^（）]+）/)?.[0].length ?? 0;
    start = source.indexOf(body.slice(shift), prefix);
  }
  if (start < 0 || shift === body.length) return [];
  const result: InlineCue[] = [];
  for (const mark of marks) {
    const from = mark.start - start + shift;
    const to = mark.end - start + shift;
    if (from >= shift && to <= offsets.length) {
      result.push({ start: offsets[from], end: offsets[to - 1] + 1, kind: mark.kind });
    }
  }
  return result;
}

const INLINE_TAG_RE = /^(?:SPAN|STRONG|B|I|EM|U|FONT|SMALL|BIG|A|S|DEL|MARK|SUB|SUP|RUBY|CODE|IMG)$/;

/** 只给顶层连续的文字和行内标签补段落，规范块节点原样交给 classify。 */
function articleElements(article: HTMLElement): HTMLElement[] {
  const elements: HTMLElement[] = [];
  let inline: HTMLElement | null = null;
  const flush = () => {
    if (inline) elements.push(inline);
    inline = null;
  };
  for (const node of article.childNodes) {
    if (node instanceof HTMLElement && !INLINE_TAG_RE.test(node.tagName)) {
      flush();
      if (node.tagName !== "BR") elements.push(node);
    } else if (node instanceof HTMLElement || node instanceof TextNode) {
      if (!inline && node instanceof TextNode && !node.text.trim()) continue;
      inline ??= new HTMLElement("p", {});
      inline.appendChild(node);
    }
  }
  flush();
  return elements;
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
  const sourceElements: HTMLElement[] = [];
  for (const child of articleElements(article)) {
    const para = classify(child, roleSet);
    if (para) {
      rawCandidates.push(para);
      sourceElements.push(child);
    }
  }
  const raws = markCastSections(mergeRoleVariants(demoteMetaLabels(resolvePlainRoleCandidates(rawCandidates))));

  // 段落 ID:优先 data-id(站点 nanoid,稳定);缺失/重复时用位置+文本哈希兜底
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  const paragraphs: Paragraph[] = raws.map((raw, index) => {
    const base = raw.dataId ?? `p${index}-${djb2Hex(raw.text)}`;
    let count = counts.get(base) ?? 0;
    let id = base;
    while (seen.has(id)) {
      count++;
      id = base + (count === 1 ? "-x" : "-x" + count);
    }
    counts.set(base, count);
    seen.add(id);
    const { dataId: _dataId, ...rest } = raw;
    const cues = inlineCues(sourceElements[index], raw);
    // 旧式干音会直接在台词里写动作。只补常用的明确提示，保留注音及普通括注。
    if (raw.type === "dialogue") {
      // cues 按 start 升序且彼此不重叠，用双指针游标把重叠检测从 O(M²) 降为 O(M)。
      const extra: InlineCue[] = [];
      let cursor = 0;
      for (const match of raw.text.matchAll(/[（(](?:气音|抽烟|打量|电话音|混响|轻笑|笑|苦笑|冷笑|点头|摇头|低声|叹气|深呼吸|停顿|顿)[）)]/g)) {
        const start = match.index, end = start + match[0].length;
        while (cursor < cues.length && cues[cursor]!.end <= start) cursor++;
        if (cursor >= cues.length || cues[cursor]!.start >= end) {
          extra.push({ start, end, kind: "direction" });
        }
      }
      if (extra.length) {
        cues.push(...extra);
        cues.sort((a, b) => a.start - b.start);
      }
    }
    return { id, index, ...rest, ...(cues.length ? { inlineCues: cues } : {}) };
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
  // 配色按首次出现排序(含人物介绍),让人物表里靠前的主角拿到靠前的颜色
  const order = [...new Set(
    paragraphs.filter((p) => (p.type === "dialogue" || p.type === "cast") && p.role && roleMap.has(p.role)).map((p) => p.role!),
  )];
  order.forEach((name, colorIndex) => (roleMap.get(name)!.colorIndex = colorIndex));
  const roles = order.map((name) => roleMap.get(name)!);

  // 标题/简介写明「双普/三普/2人」时,保守只保留台词量最高的 N 个上麦角色。
  // 爱 Pia 戏部分本会把客串、新闻、音效也渲染成 conversation,否则会被误当成可选角色。
  const playableCount = expectedPlayableRoleCount(meta);
  if (playableCount && roles.length > playableCount) {
    const playable = new Set(
      roles
        .slice()
        .sort((a, b) => b.lineCount - a.lineCount || a.colorIndex - b.colorIndex)
        .slice(0, playableCount)
        .map((r) => r.name),
    );
    // 双普等描述的是演员人数，同一演员可以分饰多个有正式角色名的角色。
    for (const r of roles) {
      if (r.roleId || roleSet.has(r.name)) playable.add(r.name);
    }
    for (const r of roles) {
      if (!playable.has(r.name)) r.voiceEffect = true;
    }
    for (const p of paragraphs) {
      if (p.type === "dialogue" && p.role && !playable.has(p.role)) p.voiceEffect = true;
    }
  }

  // 台词全部为干音的角色标记为音效(contentHash 不含此标记,缓存不受影响)
  for (const r of roleMap.values()) {
    if ((voiceCount.get(r.name) ?? 0) === r.lineCount) r.voiceEffect = true;
  }

  const contentHash = await paragraphContentHash(paragraphs);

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
