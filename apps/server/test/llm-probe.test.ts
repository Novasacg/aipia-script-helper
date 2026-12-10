import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { loadConfig } from "../src/config.ts";
import { modelsEndpoint } from "../src/core/llm-probe.ts";
import { openAIProviderOptions, openAIResponsesOptions, openAIUsesResponsesApi } from "../src/core/llm-compat.ts";

test("openai 兼容:baseUrl 已含 /v1,直接拼 /models", () => {
  assert.equal(modelsEndpoint("openai", "https://api.deepseek.com/v1"), "https://api.deepseek.com/v1/models");
  // 容错末尾斜杠
  assert.equal(modelsEndpoint("openai", "https://api.moonshot.cn/v1/"), "https://api.moonshot.cn/v1/models");
  // 不替用户填的 /v1 之外的路径(如智谱 /api/paas/v4)
  assert.equal(
    modelsEndpoint("openai", "https://open.bigmodel.cn/api/paas/v4"),
    "https://open.bigmodel.cn/api/paas/v4/models",
  );
});

test("anthropic:根地址补 /v1/models(带 limit),空地址回落官方", () => {
  assert.equal(modelsEndpoint("anthropic", "https://api.ailjf.cc"), "https://api.ailjf.cc/v1/models?limit=1000");
  assert.equal(modelsEndpoint("anthropic", ""), "https://api.anthropic.com/v1/models?limit=1000");
  // 用户多填了 /v1 时不重复
  assert.equal(modelsEndpoint("anthropic", "https://api.ailjf.cc/v1"), "https://api.ailjf.cc/v1/models?limit=1000");
  assert.equal(modelsEndpoint("anthropic", "https://api.ailjf.cc/v1/"), "https://api.ailjf.cc/v1/models?limit=1000");
});

test("sub2api 中转:使用 Responses API,启用 fast 服务档位和默认高强度思考", () => {
  assert.equal(openAIUsesResponsesApi("https://sub2api.piaxi.fun/v1"), true);
  assert.equal(openAIUsesResponsesApi("https://api.deepseek.com/v1"), false);
  assert.equal(openAIUsesResponsesApi("https://api.deepseek.com/v1", "responses"), true);
  assert.equal(openAIUsesResponsesApi("https://sub2api.piaxi.fun/v1", "chat"), false);
  assert.deepEqual(openAIResponsesOptions("https://sub2api.piaxi.fun/v1"), {
    service_tier: "fast",
    reasoning: { effort: "high" },
  });
  assert.deepEqual(openAIResponsesOptions("https://api.deepseek.com/v1", "low"), { reasoning: { effort: "low" } });

  // 若将来临时退回 chat completions,仍保持同一档位语义。
  assert.deepEqual(openAIProviderOptions("https://sub2api.piaxi.fun/v1"), {
    service_tier: "fast",
    reasoning_effort: "high",
  });
  assert.deepEqual(openAIProviderOptions("https://api.deepseek.com/v1", "low"), { reasoning_effort: "low" });
});

test("openai 格式:环境变量可指定,未指定时 sub2api 自动推断 responses", () => {
  assert.equal(
    loadConfig({ ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_BASE_URL: "https://sub2api.piaxi.fun/v1" })
      .openaiCompatFormat,
    "responses",
  );
  assert.equal(
    loadConfig({
      ANNOTATE_PROVIDER: "openai",
      OPENAI_COMPAT_BASE_URL: "https://sub2api.piaxi.fun/v1",
      OPENAI_COMPAT_FORMAT: "chat",
    }).openaiCompatFormat,
    "chat",
  );
  assert.equal(
    loadConfig({ ANNOTATE_PROVIDER: "openai", OPENAI_COMPAT_BASE_URL: "https://api.deepseek.com/v1" })
      .openaiCompatFormat,
    "chat",
  );
});
