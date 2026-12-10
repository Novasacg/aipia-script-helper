import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { openAIReasoningOptions } from "../src/core/llm-compat.ts";

test("DeepSeek 系列使用模型专属思考开关", () => {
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
});

test("其他 OpenAI 兼容模型不注入第三方推理参数", () => {
  assert.deepEqual(openAIReasoningOptions("gpt-5.5"), {});
  assert.deepEqual(openAIReasoningOptions("glm-5.2"), {});
  assert.deepEqual(openAIReasoningOptions("claude-opus-4-8"), {});
});
