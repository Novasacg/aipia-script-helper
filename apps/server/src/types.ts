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

/** 原文提示在正文中的 UTF-16 区间，[start, end)，用于排版和提取朗读提示。 */
export interface InlineCue {
  start: number;
  end: number;
  kind: "direction" | "sound" | "emphasis";
}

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
  inlineCues?: InlineCue[];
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

/** 这句怎么接上一句有声台词:抢话紧咬着接 / 正常接 / 中间过了一拍 */
export const ANNOTATION_ENTRIES = ["cut", "follow", "beat"] as const;
export type AnnotationEntry = (typeof ANNOTATION_ENTRIES)[number];

/** 声音要送多远:内心独白 / 耳语 / 近距离 / 正常对话 / 隔着距离喊 */
export const ANNOTATION_DISTANCES = ["inner", "whisper", "close", "normal", "far"] as const;
export type AnnotationDistance = (typeof ANNOTATION_DISTANCES)[number];

/** 标注契约:英文键、中文值(沿用前一版后端的设计) */
export interface AnnotationItem {
  performance: string;
  scene: string;
  subtext: string;
  /** 只交给示范朗读语音模型的完整说戏(承接上下句情绪 + 处境 + 读法),阅读器不显示;v11 前的标注没有 */
  voice?: string;
  /** 停连稿:这句要念的字照抄,「/」停、「//」断、删掉的逗号顿号处连读;示范朗读据此改标点(v15 起) */
  phrasing?: string;
  /** 和上一句有声台词怎么接,示范朗读连读时据此定句间停多久(v15 起) */
  entry?: AnnotationEntry;
  /** 朗读信号(给示范朗读用):情绪强度 1–5;旧标注或模型漏给时没有 */
  intensity?: number;
  distance?: AnnotationDistance;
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
  /** 实验:开着强度曲线标的才有,续标沿用这条(见 core/intensity-curve.ts) */
  intensityCurve?: StoredIntensityCurve;
}

/** 整本强度曲线存档:key = 段落 index */
export interface StoredIntensityCurve {
  version: number;
  points: Record<string, {
    intensity: number;
    planned: number;
    turn: string;
    prev?: { index: number; intensity: number };
  }>;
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
}

/* ── AI 率与剧本评分:独立按需查询,不阻塞普通剧本分析 ── */
export interface ScriptReviewCue {
  cue: string;
  quote: string;
}

export interface ScriptScoreDimensions {
  plot: number;
  characters: number;
  playability: number;
  writing: number;
}

export interface ScriptScore {
  overall: number;
  dimensions: ScriptScoreDimensions;
  highlights: string[];
  drawbacks: string[];
  comment: string;
}

export interface ScriptReviewDoc {
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  pipelineVersion: number;
  inputFingerprint?: string;
  model: string;
  configFingerprint: string;
  generatedAt: string;
  usage: AnalysisUsage;
  truncated?: boolean;
  /** 0–100 整数:主体文本由大模型生成的风格倾向估算(非创作来源确证) */
  aiRate: number;
  aiSummary: string;
  aiCues: ScriptReviewCue[];
  humanCues: ScriptReviewCue[];
  score: ScriptScore;
}

/** 云端阅读进度:视口顶部正在读的段落索引 + 阅读进度百分比(0–100) */
export interface ReadingPos {
  i: number;
  p: number;
}

export interface ScriptSummary {
  cover?: string | null;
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
  /** 加入当前用户书架的时间(ISO 8601);全局列表无此字段 */
  addedAt?: string;
  /** 当前用户最近打开/阅读该剧本的时间(ISO 8601);未读过或全局列表无此字段 */
  lastReadAt?: string;
  /** 当前用户的云端阅读进度;未记录或全局列表无此字段 */
  readPos?: ReadingPos;
}
