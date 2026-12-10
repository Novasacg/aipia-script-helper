import assert from "node:assert/strict";
import { test } from "node:test";
import { AiProbOut, ScoreOut, resolveBand } from "../src/core/analyzer.ts";

const validAiProb = {
  score: 55,
  reason: "多轮对话呈论文式对称推进,但人物关系仍有真实摩擦。",
  aiEvidence: [{ indices: [12, 18], note: "甲乙逐轮设问—确认,像问诊。" }],
  humanEvidence: [{ indices: [20, 24], note: "人物用打断和旧事回击维持摩擦。" }],
};

test("评分 / AI 痕迹 v33 结构合规通过校验", () => {
  assert.equal(
    ScoreOut.safeParse({ aiScore: 70, artScore: 72, playScore: 68, scoreComment: "节奏稳" }).success,
    true,
  );
  assert.equal(AiProbOut.safeParse(validAiProb).success, true);
  // 两类 evidence 都可以为空数组(没有明显证据)
  assert.equal(
    AiProbOut.safeParse({ score: 10, reason: "语感鲜活", aiEvidence: [], humanEvidence: [] }).success,
    true,
  );
});

test("越界 / 缺字段 / 旧 v14 结构一律被拒", () => {
  assert.equal(
    ScoreOut.safeParse({ aiScore: 150, artScore: 70, playScore: 70, scoreComment: "x" }).success,
    false,
  );
  assert.equal(AiProbOut.safeParse({ ...validAiProb, score: 101 }).success, false, "分数越界应拒");
  assert.equal(AiProbOut.safeParse({ ...validAiProb, score: 55.5 }).success, false, "非整数应拒");
  assert.equal(AiProbOut.safeParse({ score: 55, reason: "x", aiEvidence: [] }).success, false, "缺反向证据应拒");
  assert.equal(
    AiProbOut.safeParse({ segments: [], productionNote: "x" }).success,
    false,
    "v14 分段顶层结构应失效",
  );
});

test("v33 两类证据各自最多 4 条、单条最多 3 个编号", () => {
  assert.equal(
    AiProbOut.safeParse({
      ...validAiProb,
      aiEvidence: [{ indices: [1, 2, 3, 4], note: "x" }],
    }).success,
    false,
    "单条 indices 超过 3 个应拒",
  );
  const fiveItems = Array.from({ length: 5 }, () => ({ indices: [1], note: "x" }));
  assert.equal(
    AiProbOut.safeParse({ ...validAiProb, humanEvidence: fiveItems }).success,
    false,
    "任一类超过 4 条证据应拒",
  );
});

test("AI 痕迹分档语义不暗示作者身份", () => {
  assert.equal(resolveBand(5).label, "未见明显痕迹");
  assert.equal(resolveBand(35).label, "痕迹较弱");
  assert.equal(resolveBand(53).label, "两可");
  assert.equal(resolveBand(77).label, "AI痕迹明显");
  assert.equal(resolveBand(95).label, "AI痕迹很强");
});

test("AI 痕迹分档滞回:重新生成时合法小抖动吸附回旧档,大跳变照常切档", () => {
  // 旧档「两可」(41–60),新分 62 仅越界 2 → 吸附回「两可」
  assert.equal(resolveBand(62, "两可").label, "两可");
  // 同分连续重算不会第二次跳档
  const first = resolveBand(62, "两可");
  assert.equal(resolveBand(62, first.label).label, "两可");
  // 越界超过缓冲(>3)正常切档
  assert.equal(resolveBand(65, "两可").label, "AI痕迹明显");
  // 跨两档的大变化不迟滞
  assert.equal(resolveBand(85, "两可").label, "AI痕迹很强");
});
