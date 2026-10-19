import type { AiStyleCue, AiStyleDoc } from "../core/ai-style.ts";
import type {
  AnalysisDoc,
  AnnotationDoc,
  AnnotationItem,
  Paragraph,
  RoleInfo,
  ScriptDoc,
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
    Pick<Paragraph, "id" | "index" | "type" | "text" | "role" | "align" | "voiceEffect" | "src" | "cue">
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
  overallScore: number;
  scoreComment: string;
  aiProbability: number | null;
  aiReason: string;
  aiAssessment?: AnalysisDoc["aiAssessment"];
  truncated?: boolean;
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
    paragraphs: doc.paragraphs.map(({ id, index, type, text, role, align, voiceEffect, src, cue }) => ({
      id,
      index,
      type,
      text,
      ...(role === undefined ? {} : { role }),
      ...(align === undefined ? {} : { align }),
      ...(voiceEffect === undefined ? {} : { voiceEffect }),
      ...(src === undefined ? {} : { src }),
      ...(cue === undefined ? {} : { cue }),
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

export interface AiStyleView {
  version: number;
  score: number;
  samples: number[];
  aiCues: AiStyleCue[];
  humanCues: AiStyleCue[];
  generatedAt: string;
}

export function aiStyleView(doc: AiStyleDoc): AiStyleView {
  return {
    version: doc.version,
    score: doc.score,
    samples: doc.samples,
    aiCues: doc.aiCues.map(({ cue, quote }) => ({ cue, quote })),
    humanCues: doc.humanCues.map(({ cue, quote }) => ({ cue, quote })),
    generatedAt: doc.generatedAt,
  };
}

export function analysisView(doc: AnalysisDoc): AnalysisView {
  return {
    overview: doc.overview,
    characters: doc.characters,
    performanceTips: doc.performanceTips,
    overallScore: doc.overallScore,
    scoreComment: doc.scoreComment,
    aiProbability: doc.aiProbability,
    aiReason: doc.aiReason,
    ...(doc.aiAssessment ? { aiAssessment: {
      version: doc.aiAssessment.version,
      status: doc.aiAssessment.status,
      scope: doc.aiAssessment.scope,
      evidence: doc.aiAssessment.evidence.map(({ kind, explanation, alternative, verdict, refs }) => ({
        kind, explanation, alternative, verdict,
        refs: refs.map(({ index, paragraphId, quote }) => ({ index, paragraphId, quote })),
      })),
      counterEvidence: doc.aiAssessment.counterEvidence.map(({ kind, claim, limitation, explanation, refs }) => ({
        ...(kind === undefined ? {} : { kind }),
        ...(claim === undefined ? {} : { claim }),
        ...(limitation === undefined ? {} : { limitation }),
        explanation, refs: refs.map(({ index, paragraphId, quote }) => ({ index, paragraphId, quote })),
      })),
      limitations: doc.aiAssessment.limitations,
    } } : {}),
    ...(doc.truncated === undefined ? {} : { truncated: doc.truncated }),
  };
}
