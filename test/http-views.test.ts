import assert from "node:assert/strict";
import test from "node:test";
import { analysisView, annotationView, scriptView } from "../src/http/views.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import type { AnalysisDoc, AnnotationDoc, ScriptDoc } from "../src/types.ts";

test("HTTP views:只暴露前端契约字段", () => {
  const script = {
    id: "s1",
    url: "https://internal.example/s1",
    title: "测试本",
    description: "简介",
    source: "upload",
    fetchedAt: "2026-08-16T00:00:00.000Z",
    parserVersion: PARSER_VERSION,
    contentHash: "secret-cache-identity",
    maybeTruncated: false,
    roles: [{ name: "甲", roleId: "internal-role", colorIndex: 0, lineCount: 1 }],
    paragraphs: [{ id: "p1", index: 0, type: "dialogue", role: "甲", text: "台词" }],
  } satisfies ScriptDoc;
  const annotation = {
    scriptId: "s1",
    contentHash: script.contentHash,
    promptVersion: 7,
    model: "internal-model",
    configFingerprint: "internal-fingerprint",
    generatedAt: "2026-08-16T00:00:00.000Z",
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    items: { p1: { performance: "演", scene: "景", subtext: "心" } },
    skipped: [],
  } satisfies AnnotationDoc;
  const analysis = {
    scriptId: "s1",
    contentHash: script.contentHash,
    promptVersion: 1,
    model: "internal-model",
    configFingerprint: "internal-fingerprint",
    generatedAt: "2026-08-16T00:00:00.000Z",
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    overview: "简介",
    characters: [{ name: "甲", profile: "人物" }],
    performanceTips: ["建议"],
    overallScore: 80,
    scoreComment: "评价",
    aiProbability: 10,
    aiReason: "理由",
  } satisfies AnalysisDoc;

  assert.deepEqual(Object.keys(scriptView(script)).sort(), [
    "description",
    "id",
    "maybeTruncated",
    "paragraphs",
    "roles",
    "source",
    "title",
  ]);
  assert.equal("roleId" in scriptView(script).roles[0], false);
  assert.deepEqual(Object.keys(annotationView(annotation)).sort(), ["complete", "items", "skipped"]);
  assert.deepEqual(Object.keys(analysisView(analysis)).sort(), [
    "aiProbability",
    "aiReason",
    "characters",
    "overallScore",
    "overview",
    "performanceTips",
    "scoreComment",
  ]);
});

test("AI评估DTO保留证据与null，不泄露嵌套内部字段", () => {
  const assessment = {
    version: 2 as const,
    status: "insufficient" as const,
    scope: "undetermined" as const,
    model: "PRIVATE_MODEL",
    evidence: [{ kind: "context_break" as const, explanation: "解释", alternative: "其他可能", verdict: "ambiguous" as const,
      internal: "PRIVATE_FIELD", refs: [{ index: 2, paragraphId: "p2", quote: "可核对原文", raw: "PRIVATE_RAW" }] }],
    counterEvidence: [{ kind: "formulaic_progression" as const, claim: "没有设置母题", limitation: "不排除推进模板化", internal: "PRIVATE_FIELD", explanation: "反向依据", refs: [{ index: 3, paragraphId: "p3", quote: "另一段原文", raw: "PRIVATE_RAW" }] }],
    limitations: ["节选文本"],
  };
  const doc = {
    scriptId: "s", contentHash: "h", promptVersion: 2, model: "PRIVATE_MODEL", configFingerprint: "PRIVATE_CONFIG",
    generatedAt: "x", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    overview: "简介", characters: [], performanceTips: ["建议"], overallScore: 80, scoreComment: "评价",
    aiProbability: null, aiReason: "证据不足", aiAssessment: assessment,
  } satisfies AnalysisDoc;
  const view = analysisView(doc);
  assert.equal(view.aiProbability, null);
  assert.deepEqual(view.aiAssessment?.evidence[0].refs, [{ index: 2, paragraphId: "p2", quote: "可核对原文" }]);
  assert.equal(view.aiAssessment?.status, "insufficient");
  assert.equal(view.aiAssessment?.counterEvidence[0].claim, "没有设置母题");
  assert.equal(view.aiAssessment?.counterEvidence[0].limitation, "不排除推进模板化");
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE_/);
});
