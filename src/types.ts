export type ParagraphType =
  | "dialogue"
  | "narration"
  | "sound"
  | "bgm"
  | "announce"
  | "emphasis"
  | "prelude"
  | "lyrics"
  | "heading"
  | "image"
  | "boundary";

export type ScriptSource = "public-fetch" | "cookie-fetch" | "bookmarklet" | "upload";

export interface Paragraph {
  id: string;
  index: number;
  type: ParagraphType;
  text: string;
  role?: string;
  roleId?: string;
  align?: "center";
  voiceEffect?: boolean;
  src?: string;
}

export interface RoleInfo {
  name: string;
  roleId: string | null;
  colorIndex: number;
  lineCount: number;
  /** 台词全部为干音(预录音效)→ 视为音效角色:不上"我的角色"、不参与标注与分析 */
  voiceEffect?: boolean;
}

export interface ScriptDoc {
  id: string;
  url: string;
  title: string;
  description: string;
  source: ScriptSource;
  fetchedAt: string;
  parserVersion: number;
  contentHash: string;
  maybeTruncated: boolean;
  roles: RoleInfo[];
  paragraphs: Paragraph[];
}

/** 原始层缓存:永久保留原始 HTML,改版后可重解析 */
export interface ArticleRecord {
  id: string;
  url: string;
  title: string;
  description: string;
  articleHtml: string;
  /** 老编辑器从页面 JSON 提取的角色名(用于 `角色:台词` 识别) */
  knownRoles?: string[];
  source: ScriptSource;
  fetchedAt: string;
}

/** 标注契约:英文键、中文值(沿用前一版后端的设计) */
export interface AnnotationItem {
  performance: string;
  scene: string;
  subtext: string;
}

export interface AnnotationDoc {
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  model: string;
  generatedAt: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  /** key = 段落 id */
  items: Record<string, AnnotationItem>;
  /** 最终仍未生成标注的段落 id */
  skipped: string[];
  /** 是否全部标完;false=中途存的进度(可续标);旧缓存无此字段视为已完成 */
  complete?: boolean;
}

/* ── 剧本分析:评分 / AI率 / 简介 三块独立缓存 ── */
export interface AnalysisUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}
interface AnalysisBlock {
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  model: string;
  configFingerprint: string;
  generatedAt: string;
  usage: AnalysisUsage;
  /** 剧本疑似截断(付费预览等),结果仅基于可见片段 */
  truncated?: boolean;
}
export interface ScoreDoc extends AnalysisBlock {
  aiScore: number;
  artScore: number;
  playScore: number;
  scoreComment: string;
}
export interface AiProbEvidence {
  indices: number[];
  reason: string;
}
export interface AiProbDoc extends AnalysisBlock {
  /** AI 痕迹强度 0–100(数字越大越像 AI;不是作者来源概率,也不是质量分) */
  aiProbability: number;
  /** 展示档名:未见明显痕迹 / 痕迹较弱 / 两可 / AI痕迹明显 / AI痕迹很强 */
  aiBand?: string;
  /** 档位色调:human / lean-human / mixed / lean-ai / ai */
  aiTone?: string;
  /** 一两句话依据 */
  aiReason: string;
  /** 模型给出的关键证据段落 */
  aiSignals: AiProbEvidence[];
  /** 模型用于抵消误报的非 AI 证据;参与判断并保存,网页不展示 */
  humanSignals?: AiProbEvidence[];
  /** 媒介适配提醒(听觉同音),单独展示、不进 AI 痕迹分 */
  adaptationSignals?: AiProbEvidence[];
}
export interface OverviewDoc extends AnalysisBlock {
  overview: string;
  characters: { name: string; profile: string }[];
}

export interface ScriptSummary {
  id: string;
  title: string;
  source: ScriptSource;
  fetchedAt: string;
  paragraphCount: number;
  dialogueCount: number;
  roleNames: string[];
  maybeTruncated: boolean;
  hasAnnotations: boolean;
}
