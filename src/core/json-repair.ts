const KNOWN_KEYS = [
  "score",
  "aiProbability",
  "probability",
  "overallScore",
  // 仅用于兼容旧评分输出和旧 AI 痕迹分数字段，不再作为剧本综合分的 canonical 名称。
  "aiScore",
  "artScore",
  "playScore",
  "scoreComment",
  "dimensions",
  "character",
  "dialogue",
  "structure",
  "emotion",
  "roleExperience",
  "performability",
  "strengths",
  "weaknesses",
  "reason",
  "aiReason",
  "aiAssessment",
  "status",
  "kind",
  "explanation",
  "alternative",
  "verdict",
  "counterEvidence",
  "limitations",
  "summary",
  "aiEvidence",
  "aiSignals",
  "evidence",
  "aiReasons",
  "humanEvidence",
  "humanSignals",
  "nonAiEvidence",
  "sectionShiftEvidence",
  "sectionShiftSignals",
  "overview",
  "dramaticAction",
  "performanceFocus",
  "storyEvidence",
  "characters",
  "name",
  "profile",
  "indices",
  "index",
  "paragraphs",
  "refs",
  "ref",
  "note",
  "quote",
  "excerpt",
  "citation",
  "text",
  "annotations",
  "performance",
  "scene",
  "subtext",
  "voice",
  "phrasing",
  "entry",
  "intensity",
  "distance",
];

function stripMarkdownFence(text: string): string {
  return text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
}

function boundedSlices(text: string): string[] {
  const slices: string[] = [text];
  const objectStart = text.indexOf("{");
  const objectEnd = text.lastIndexOf("}");
  if (objectStart >= 0 && objectEnd > objectStart) slices.push(text.slice(objectStart, objectEnd + 1));
  const arrayStart = text.indexOf("[");
  const arrayEnd = text.lastIndexOf("]");
  if (arrayStart >= 0 && arrayEnd > arrayStart) slices.push(text.slice(arrayStart, arrayEnd + 1));
  return slices;
}

function repairJsonLike(text: string): string[] {
  const withoutTrailingCommas = text.replace(/,\s*([}\]])/g, "$1");
  const keyPattern = KNOWN_KEYS.join("|");
  const withQuotedKnownKeys = withoutTrailingCommas.replace(
    new RegExp(`([{,]\\s*)(${keyPattern})\\s*:`, "g"),
    '$1"$2":',
  );
  return [text, withoutTrailingCommas, withQuotedKnownKeys];
}

export function jsonCandidates(text: string): string[] {
  const trimmed = stripMarkdownFence(text);
  const out: string[] = [];
  for (const slice of boundedSlices(trimmed)) out.push(...repairJsonLike(slice));
  return [...new Set([text, trimmed, ...out])];
}

export function parseJsonValue(text: string): unknown {
  for (const candidate of jsonCandidates(text)) {
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next repair candidate.
    }
  }
  throw new Error("not json");
}

export function parseJsonObject(text: string): Record<string, unknown> {
  const value = parseJsonValue(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not json object");
  return value as Record<string, unknown>;
}
