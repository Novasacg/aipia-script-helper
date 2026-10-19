import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compatibleTemperatureOptions,
  openAIProviderOptions,
  openAIReasoningOptions,
  openAIResponseFormatOptions,
  openAIResponsesOptions,
  selectOpenAIChatOutput,
} from "../src/core/llm-compat.ts";

test("DeepSeek 与 MiMo 的思考开关不负责映射档位", () => {
  for (const model of [
    "deepseek-flash", "DeepSeek-V4-Flash", "deepseek-v4-pro", "deepseek-v4.1-flash",
    "deepseek-v4-flash-vision-exp", "deepseek-chat", "deepseek-reasoner", "deepseek-r1", "mimo-v2.5-pro",
  ]) {
    assert.deepEqual(openAIReasoningOptions(model), { thinking: { type: "enabled" } });
  }
  assert.deepEqual(openAIResponseFormatOptions("mimo-v2.5-pro"), {});
});

test("其他 OpenAI 兼容模型不注入第三方 thinking 开关", () => {
  for (const model of ["gpt-5.5", "glm-5.2", "claude-opus-4-8", "gemini-model", "private-model"]) {
    assert.deepEqual(openAIReasoningOptions(model), {});
  }
});

test("Chat 与 Responses 在所有端点原样发送所选档位，fast 只用于指定网关", () => {
  for (const host of [
    "https://api.deepseek.com/v1", "https://api.openai.com/v1", "https://claude.example.test/v1",
    "https://proxy.example.test/v1", "https://sub2api.piaxi.fun/v1", "https://sub2api.piaxi.fun.evil.test/v1",
  ]) {
    const tier = new URL(host).host === "sub2api.piaxi.fun" ? { service_tier: "fast" } : {};
    for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
      assert.deepEqual(openAIProviderOptions(host, effort), { ...tier, reasoning_effort: effort });
      assert.deepEqual(openAIResponsesOptions(host, effort), { ...tier, reasoning: { effort } });
    }
    assert.deepEqual(openAIProviderOptions(host), { ...tier, reasoning_effort: "high" });
    assert.deepEqual(openAIResponsesOptions(host), { ...tier, reasoning: { effort: "high" } });
  }
});

test("Claude 经 OpenAI 兼容协议时仍不发送 temperature", () => {
  assert.deepEqual(compatibleTemperatureOptions("claude-opus-4-8", 0), {});
  assert.deepEqual(compatibleTemperatureOptions("anthropic/claude-opus-4-8", 0), {});
  assert.deepEqual(compatibleTemperatureOptions("opus-4-8", 0), {});
  assert.deepEqual(compatibleTemperatureOptions("glm-5.2", 0), { temperature: 0 });
  assert.deepEqual(compatibleTemperatureOptions("gpt-5.5"), {});
});

test("普通 content 优先；仅回收被网关错放且可完整解析的 JSON", () => {
  assert.equal(
    selectOpenAIChatOutput('{"ok":"content"}', '{"ok":"reasoning"}'),
    '{"ok":"content"}',
  );
  assert.equal(selectOpenAIChatOutput("", '{"ok":true}'), '{"ok":true}');
  assert.equal(selectOpenAIChatOutput("", '```json\n{"ok":true}\n```'), '{"ok":true}');
  assert.equal(selectOpenAIChatOutput("", '先思考一下。\n{"ok":true}'), "");
  assert.equal(selectOpenAIChatOutput("", '{"ok":true,}'), "");
});
