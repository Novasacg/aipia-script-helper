const KNOWN_KEYS = new Set([
  "ranges", "era", "subEra", "ok",
  "performanceTips", "curve", "turn", "category", "role", "start", "end",
  "aiRate", "aiSummary", "aiCues", "humanCues", "cue", "overall", "plot",
  "playability", "writing", "highlights", "drawbacks", "comment", "genres",
  "arc", "beats", "from", "energy", "tones", "tone", "lines", "cry",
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
]);

function stripMarkdownFence(text: string): string {
  return text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
}

function boundedSlices(text: string): string[] {
  const slices: string[] = [text];
  // 已有外层容器时不把内部 examples 数组或单个对象当作修复后的根值。
  const objectStart = text.indexOf("{");
  const objectEnd = text.lastIndexOf("}");
  const arrayStart = text.indexOf("[");
  const arrayEnd = text.lastIndexOf("]");
  if (objectStart >= 0 && objectEnd > objectStart && (arrayStart < 0 || objectStart < arrayStart || arrayEnd < objectStart)) {
    slices.push(text.slice(objectStart, objectEnd + 1));
  }
  if (arrayStart >= 0 && arrayEnd > arrayStart && (objectStart < 0 || arrayStart < objectStart)) {
    slices.push(text.slice(arrayStart, arrayEnd + 1));
  }
  return slices;
}

/** 只修复字符串外的分隔符。已转义的引号和反斜线必须原样保留。 */
function repairJsonLike(text: string): string {
  let inString = false;
  let escaped = false;
  let start = 0;
  const parts: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    if (ch !== "," && ch !== "{") continue;
    let next = i + 1;
    while (next < text.length && /\s/u.test(text[next]!)) next++;
    if (ch === "," && (text[next] === "}" || text[next] === "]")) {
      parts.push(text.slice(start, i));
      start = next;
    } else {
      let end = next;
      while (end < text.length && /[a-zA-Z]/.test(text[end]!)) end++;
      const key = text.slice(next, end);
      let colon = end;
      while (colon < text.length && /\s/u.test(text[colon]!)) colon++;
      if (text[colon] === ":" && KNOWN_KEYS.has(key)) {
        parts.push(text.slice(start, next), '"', key, '"');
        start = end;
        i = colon;
      }
    }
  }
  parts.push(text.slice(start));
  return parts.join("");
}

export function jsonCandidates(text: string): string[] {
  const slices = boundedSlices(stripMarkdownFence(text));
  return [...new Set([text, ...slices, ...slices.map(repairJsonLike)])];
}

export function parseJsonValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // 合法 JSON 永远不走修复路径。优先尝试完整结构，避免先读到内嵌的合法子数组。
  }
  for (const candidate of new Set(boundedSlices(stripMarkdownFence(text)))) {
    if (candidate !== text) {
      try { return JSON.parse(candidate); } catch { /* 再尝试有限修复 */ }
    }
    const repaired = repairJsonLike(candidate);
    if (repaired !== candidate) {
      try { return JSON.parse(repaired); } catch { /* 下一候选 */ }
    }
  }
  throw new Error("not json");
}

export function parseJsonObject(text: string): Record<string, unknown> {
  const value = parseJsonValue(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not json object");
  return value as Record<string, unknown>;
}
