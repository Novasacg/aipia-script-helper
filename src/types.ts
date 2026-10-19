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
  | "boundary"
  /** 人物介绍(「人物角色」段里的 `角色:简介`):保留角色名供配色,不计台词、不标注 */
  | "cast";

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
  /** 干音行首的 BGM 时间点(如 `00:34`),从角色名前剥离出来单独展示 */
  cue?: string;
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
  /** 爱Pia戏详情接口的 tag 数组(如 ["轮本","游戏","历史"]),仅作分类提示 */
  upstreamTags?: string[];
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
  /** 完整标注上下文指纹;v1/v2 历史缓存可能缺失。 */
  inputFingerprint?: string;
  model: string;
  configFingerprint: string;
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

/* ── 剧本分析:一次请求返回完整结果 ── */
export interface AnalysisUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}
export interface AnalysisCharacter {
  name: string;
  profile: string;
}

export type AiEvidenceKind =
  | "context_break"
  | "unearned_turn"
  | "interaction_loop"
  | "voice_convergence"
  | "audio_medium_mismatch"
  | "formulaic_progression"
  | "generation_residue";

export interface AiEvidenceRef {
  index: number;
  /** 服务端核对原文后填入，模型不能指定 DOM 定位目标。 */
  paragraphId: string;
  quote: string;
}

export interface AiEvidence {
  kind: AiEvidenceKind;
  explanation: string;
  alternative: string;
  /** 对文本现象的判断，不表示对 AI 创作来源的确信程度。 */
  verdict: "unexplained" | "ambiguous";
  refs: AiEvidenceRef[];
}

export interface AiAssessment {
  version: 1 | 2;
  status: "assessed" | "insufficient";
  /** 仅描述已采纳证据的位置，不表示整本 AI 生成的比例。 */
  scope: "local" | "distributed" | "undetermined";
  evidence: AiEvidence[];
  counterEvidence: Array<{
    /** v2 必填；历史 v1 结果可能没有限定反证对象及边界。 */
    kind?: AiEvidenceKind;
    claim?: string;
    limitation?: string;
    explanation: string;
    refs: AiEvidenceRef[];
  }>;
  limitations: string[];
}

export interface AnalysisDoc {
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  /** 完整分析输入指纹;v1 历史缓存可能缺失。 */
  inputFingerprint?: string;
  model: string;
  configFingerprint: string;
  generatedAt: string;
  usage: AnalysisUsage;
  /** 剧本疑似截断(付费预览等),结果仅基于可见片段 */
  truncated?: boolean;
  /** 不剧透结局的全局简介 */
  overview: string;
  /** 核心上麦角色的小传 */
  characters: AnalysisCharacter[];
  /** 可直接用于开本的演绎建议 */
  performanceTips: string[];
  /** 剧本文本综合评分，与 AI 痕迹指数无关 */
  overallScore: number;
  scoreComment: string;
  /** 未经来源校准的痕迹指数；证据不足时为 null，不是作者使用 AI 的概率。 */
  aiProbability: number | null;
  aiReason: string;
  /** v2 分析新增；旧结果可以没有。 */
  aiAssessment?: AiAssessment;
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
  /** 分类标签;null = 尚未打标签,era:null = 判断不出时代 */
  tags: { era: string | null; subEra: string | null; genres: string[] } | null;
}
