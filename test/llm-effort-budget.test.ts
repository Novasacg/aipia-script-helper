import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { loadConfig, type AppConfig, type OpenAIReasoningEffort } from "../src/config.ts";
import { analysisConfigFingerprint, analyzeScript } from "../src/core/analyzer.ts";
import { annotateScript, annotationConfigFingerprint } from "../src/core/annotator.ts";
import {
  llmReasoningFingerprint,
  reasoningOutputBudget,
  resetReasoningEffortRejections,
  withLightReasoning,
} from "../src/core/llm-compat.ts";
import { probeModel } from "../src/core/llm-probe.ts";
import type { LlmClient, LlmRequest } from "../src/core/llm-types.ts";
import { moderateScript } from "../src/core/moderation.ts";
import { structureToArticleHtml } from "../src/core/script-structure.ts";
import type { ScriptDoc } from "../src/types.ts";

const EFFORTS: OpenAIReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

function doc(lines: number): ScriptDoc {
  return {
    id: "budget", url: "x", title: "预算", description: "", source: "upload",
    fetchedAt: "2026-10-19T00:00:00Z", parserVersion: 1, contentHash: "hash", maybeTruncated: false,
    roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: lines }],
    paragraphs: Array.from({ length: lines }, (_, index) => ({
      id: `p${index}`, index, type: "dialogue" as const, role: "甲", text: `第${index}行`,
    })),
  };
}

function recordingClient(requests: LlmRequest[]): LlmClient {
  return {
    async complete(req) {
      requests.push(req);
      return { text: "[]", truncated: false, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    },
  };
}

test("默认 high 的缓存指纹与上一版一致，部署后已有标注/分析缓存继续命中", () => {
  const anthropic = loadConfig({ ANNOTATE_PROVIDER: "anthropic" });
  assert.equal(anthropic.openaiReasoningEffort, "high");
  assert.equal(llmReasoningFingerprint(anthropic), "adaptive");
  assert.match(annotationConfigFingerprint(anthropic), /\|reasoning:adaptive\|pipeline:/);
  assert.match(analysisConfigFingerprint(anthropic), /\|reasoning:adaptive\|pipeline:/);
  assert.equal(llmReasoningFingerprint({ ...anthropic, openaiReasoningEffort: "max" }), "adaptive:effort-v2:max");

  const chat = loadConfig({
    ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_FORMAT: "chat",
    OPENAI_COMPAT_BASE_URL: "https://api.example.test/v1", ANNOTATE_MODEL: "glm-5.2",
  });
  assert.equal(llmReasoningFingerprint(chat), "high");
  assert.equal(llmReasoningFingerprint({ ...chat, openaiReasoningEffort: "max" }), "effort-v2:max");
});

test("Gemini 原生协议不发送 effort，指纹也不随思考强度变化", () => {
  const gemini = loadConfig({
    ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_FORMAT: "gemini",
    OPENAI_COMPAT_BASE_URL: "https://generativelanguage.googleapis.com/v1beta", ANNOTATE_MODEL: "gemini-model",
  });
  const fingerprints = new Set(EFFORTS.map((effort) => annotationConfigFingerprint({ ...gemini, openaiReasoningEffort: effort })));
  assert.equal(fingerprints.size, 1);
  assert.match([...fingerprints][0]!, /\|reasoning:high\|/, "沿用旧版默认指纹");
});

test("输出预算随思考强度只增不减", () => {
  let previous = 0;
  for (const effort of EFFORTS) {
    const budget = reasoningOutputBudget(8_000, effort);
    assert.ok(budget > 8_000 && budget > previous, `${effort} 应在可见输出外留出 reasoning 余量`);
    previous = budget;
  }
});

test("标注分组的 max_tokens 按思考强度追加余量，高强度不再卡死在 8k", async () => {
  const seen: Record<string, number> = {};
  for (const effort of EFFORTS) {
    const requests: LlmRequest[] = [];
    const config: AppConfig = { ...loadConfig({}), openaiReasoningEffort: effort, annotationStarterChunkSize: 40 };
    try {
      for await (const _ of annotateScript(doc(40), config, { client: recordingClient(requests) })) { /* drain */ }
    } catch { /* 空输出导致缺行失败与本测试无关 */ }
    assert.ok(requests.length > 0);
    seen[effort] = requests[0]!.maxOutputTokens!;
  }
  assert.ok(seen.low! >= 8_000, "不低于原来的可见输出上限");
  assert.ok(seen.high! > 8_000);
  assert.ok(seen.max! > seen.high!);
});

test("完整分析在 high 及以下保持 24k，xhigh/max 追加余量", async () => {
  const budgets: Record<string, number> = {};
  for (const effort of EFFORTS) {
    const requests: LlmRequest[] = [];
    try {
      await analyzeScript(doc(4), { ...loadConfig({}), openaiReasoningEffort: effort }, recordingClient(requests));
    } catch { /* 空输出解析失败与本测试无关 */ }
    budgets[effort] = requests[0]!.maxOutputTokens!;
  }
  assert.equal(budgets.low, 24_000);
  assert.equal(budgets.high, 24_000);
  assert.ok(budgets.xhigh! > 24_000);
  assert.ok(budgets.max! > budgets.xhigh!);
});

function captureEffort(t: TestContext): Array<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response("model not found", { status: 404 });
  });
  return bodies;
}

const maxChat = (): AppConfig => loadConfig({
  ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_FORMAT: "chat", OPENAI_COMPAT_API_KEY: "k",
  OPENAI_COMPAT_BASE_URL: "https://light.example.test/v1", ANNOTATE_MODEL: "glm-5.2",
  OPENAI_REASONING_EFFORT: "max",
});

test("轻任务(审核/结构化/连通性测试)固定 low，不跟随全局 max", async (t) => {
  resetReasoningEffortRejections();
  assert.equal(withLightReasoning(maxChat()).openaiReasoningEffort, "low");
  assert.equal(maxChat().openaiReasoningEffort, "max", "不修改传入配置");

  const bodies = captureEffort(t);
  await moderateScript("甲:你好。\n乙:再见。", maxChat()).catch(() => {});
  await structureToArticleHtml("甲:你好。\n乙:再见。", maxChat()).catch(() => {});
  const probe = await probeModel(maxChat());
  assert.equal(probe.ok, false);
  assert.ok(bodies.length >= 3);
  for (const body of bodies) assert.equal(body.reasoning_effort, "low");
});
