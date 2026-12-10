import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { parseAnalysisOutput } from "../src/core/analyzer.ts";
import { parseScriptReviewOutput } from "../src/core/script-review.ts";

const analysis = {
  overview: "一对朋友在门前重逢。",
  characters: [{ name: "甲", profile: "想留下朋友，却说不出口。" }],
  performanceTips: ["在挽留前留半拍。"],
};

const review = {
  aiRate: 55,
  aiSummary: "问答对称，但有自然的打断。",
  aiCues: [{ cue: "反复设问", quote: "你真的要走吗" }],
  humanCues: [],
  score: {
    overall: 72,
    dimensions: { plot: 7, characters: 8, playability: 8, writing: 6 },
    highlights: ["角色动机明确"],
    drawbacks: ["转折仓促"],
    comment: "适合双人对手戏。",
  },
};

test("剧本分析读取简介、人物小传和演绎建议", () => {
  assert.deepEqual(parseAnalysisOutput(JSON.stringify(analysis)), analysis);
  assert.throws(() => parseAnalysisOutput(JSON.stringify({ ...analysis, performanceTips: [] })));
  assert.throws(() => parseAnalysisOutput(JSON.stringify({ ...analysis, characters: [{ name: "甲" }] })));
});

test("剧本评审同时读取 AI 痕迹和四维评分，允许没有反向证据", () => {
  assert.deepEqual(parseScriptReviewOutput(JSON.stringify(review)), review);
});

test("评审拒绝非整数、越界分数、缺失维度和旧版评分结构", () => {
  for (const aiRate of [-1, 101, 55.5]) {
    assert.throws(() => parseScriptReviewOutput(JSON.stringify({ ...review, aiRate })));
  }
  for (const score of [
    { ...review.score, overall: 101 },
    { ...review.score, dimensions: { ...review.score.dimensions, plot: 11 } },
    { ...review.score, dimensions: { plot: 7 } },
    { aiScore: 70, artScore: 72, playScore: 68 },
  ]) {
    assert.throws(() => parseScriptReviewOutput(JSON.stringify({ ...review, score })));
  }
});

test("AI 与真人两类证据各自最多四条", () => {
  const four = Array.from({ length: 4 }, (_, i) => ({ cue: `线索 ${i + 1}`, quote: "" }));
  const atLimit = { ...review, aiCues: four, humanCues: four };
  assert.deepEqual(parseScriptReviewOutput(JSON.stringify(atLimit)), atLimit);
  for (const field of ["aiCues", "humanCues"]) {
    assert.throws(() => parseScriptReviewOutput(JSON.stringify({ ...atLimit, [field]: [...four, four[0]] })));
  }
});
