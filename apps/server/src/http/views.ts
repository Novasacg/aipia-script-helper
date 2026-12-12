import type {
  AnalysisDoc,
  AnnotationDoc,
  AnnotationItem,
  Paragraph,
  RoleInfo,
  ScriptDoc,
  ScriptReviewCue,
  ScriptReviewDoc,
  ScriptScore,
  ScriptSource,
} from "../types.ts";

export interface ScriptView {
  id: string;
  title: string;
  description: string;
  source: ScriptSource;
  maybeTruncated: boolean;
  roles: Array<Pick<RoleInfo, "name" | "colorIndex" | "lineCount" | "voiceEffect">>;
  paragraphs: Array<
    Pick<Paragraph, "id" | "index" | "type" | "text" | "role" | "align" | "voiceEffect" | "src" | "cue" | "inlineCues">
  >;
}

export interface AnnotationView {
  items: Record<string, AnnotationItem>;
  skipped: string[];
  complete: boolean;
}

export interface AnalysisView {
  overview: string;
  characters: AnalysisDoc["characters"];
  performanceTips: string[];
  truncated?: boolean;
  fromCache?: boolean;
}

export interface ScriptReviewView {
  aiRate: number;
  aiSummary: string;
  aiCues: ScriptReviewCue[];
  humanCues: ScriptReviewCue[];
  score: ScriptScore;
  generatedAt: string;
  truncated?: boolean;
  fromCache?: boolean;
}

export function scriptView(doc: ScriptDoc): ScriptView {
  return {
    id: doc.id,
    title: doc.title,
    description: doc.description,
    source: doc.source,
    maybeTruncated: doc.maybeTruncated,
    roles: doc.roles.map(({ name, colorIndex, lineCount, voiceEffect }) => ({
      name,
      colorIndex,
      lineCount,
      ...(voiceEffect === undefined ? {} : { voiceEffect }),
    })),
    paragraphs: doc.paragraphs.map(({ id, index, type, text, role, align, voiceEffect, src, cue, inlineCues }) => ({
      id,
      index,
      type,
      text,
      ...(role === undefined ? {} : { role }),
      ...(align === undefined ? {} : { align }),
      ...(voiceEffect === undefined ? {} : { voiceEffect }),
      ...(src === undefined ? {} : { src }),
      ...(cue === undefined ? {} : { cue }),
      ...(inlineCues ? { inlineCues } : {}),
    })),
  };
}

export function annotationView(doc: AnnotationDoc): AnnotationView {
  return {
    items: doc.items,
    skipped: doc.skipped,
    complete: doc.complete !== false,
  };
}

/** 只取要显示的三项:旧缓存里可能还带着已下线的综合评分和 AI 痕迹字段,不往外发 */
export function analysisView(doc: AnalysisDoc): AnalysisView {
  return {
    overview: doc.overview,
    characters: doc.characters,
    performanceTips: doc.performanceTips,
    ...(doc.truncated === undefined ? {} : { truncated: doc.truncated }),
  };
}

/** 剥离模型名、缓存指纹与 token 用量,只向阅读器输出公开评估结果 */
export function scriptReviewView(doc: ScriptReviewDoc): ScriptReviewView {
  return {
    aiRate: doc.aiRate,
    aiSummary: doc.aiSummary,
    aiCues: doc.aiCues,
    humanCues: doc.humanCues,
    score: doc.score,
    generatedAt: doc.generatedAt,
    ...(doc.truncated === undefined ? {} : { truncated: doc.truncated }),
  };
}
