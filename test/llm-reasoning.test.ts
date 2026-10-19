import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compatibleTemperatureOptions,
  openAIReasoningOptions,
  openAIResponseFormatOptions,
  selectOpenAIChatOutput,
} from "../src/core/llm-compat.ts";

test("DeepSeek 系列启用思考但不设置推理强度", () => {
  assert.deepEqual(openAIReasoningOptions("deepseek-v4-pro"), {
    thinking: { type: "enabled" },
  });
  assert.deepEqual(openAIReasoningOptions("DeepSeek-V4-Flash"), {
    thinking: { type: "enabled" },
  });
});

test("MiMo 系列启用深度思考", () => {
  assert.deepEqual(openAIReasoningOptions("mimo-v2.5-pro"), {
    thinking: { type: "enabled" },
  });
  assert.deepEqual(openAIResponseFormatOptions("mimo-v2.5-pro"), {});
});

test("其他 OpenAI 兼容模型不注入第三方推理参数", () => {
  assert.deepEqual(openAIReasoningOptions("gpt-5.5"), {});
  assert.deepEqual(openAIReasoningOptions("glm-5.2"), {});
  assert.deepEqual(openAIReasoningOptions("claude-opus-4-8"), {});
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
