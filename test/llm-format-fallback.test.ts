import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isGeminiFormatCompatibilityError,
  isOpenAIChatFormatCompatibilityError,
  isResponsesFormatCompatibilityError,
} from "../src/core/llm-compat.ts";

const err = (msg: string) => new Error(msg);

test("格式回退分类:网关点名结构化输出参数才判为可回退", () => {
  // Responses 路线:text.format / json_schema / json_object / response_format
  assert.equal(
    isResponsesFormatCompatibilityError(err(`LLM HTTP 400: {"error":{"message":"Unknown parameter: 'text.format'"}}`)),
    true,
  );
  assert.equal(
    isResponsesFormatCompatibilityError(err("LLM HTTP 422: json_schema is not supported with this model")),
    true,
  );
  // Chat 路线:response_format / json_object / json mode
  assert.equal(
    isOpenAIChatFormatCompatibilityError(err("LLM HTTP 400: response_format is not supported for this model")),
    true,
  );
  assert.equal(
    isOpenAIChatFormatCompatibilityError(err("LLM HTTP 400: json_object is not a valid value")),
    true,
  );
  // Gemini 路线:responseSchema / responseMimeType / generationConfig
  assert.equal(
    isGeminiFormatCompatibilityError(
      err('LLM HTTP 400: Invalid JSON payload received. Unknown name "responseSchema": Cannot find field.'),
    ),
    true,
  );
  assert.equal(isGeminiFormatCompatibilityError(err("LLM HTTP 400: response_mime_type not supported")), true);
});

test("格式回退分类:永久性 400 不误判回退(防永久错误白烧三次全量 context)", () => {
  // 模型名错误/上下文超限/通用 400:只含裸 format/text/schema 字样,不回退
  assert.equal(isResponsesFormatCompatibilityError(err("LLM HTTP 400: The model `gpt-x` does not exist")), false);
  assert.equal(isResponsesFormatCompatibilityError(err("LLM HTTP 400: Invalid request format")), false);
  assert.equal(isResponsesFormatCompatibilityError(err("LLM HTTP 400: bad request body")), false);
  assert.equal(isOpenAIChatFormatCompatibilityError(err("LLM HTTP 400: The model `gpt-x` does not exist")), false);
  assert.equal(isOpenAIChatFormatCompatibilityError(err("LLM HTTP 400: bad schema version")), false);
  assert.equal(isGeminiFormatCompatibilityError(err("LLM HTTP 400: model not found")), false);
  // 非 400/422 一律不回退(429/5xx 由 startWithRetry 的退避处理)
  assert.equal(isResponsesFormatCompatibilityError(err("LLM HTTP 429: json_schema rate limited")), false);
  assert.equal(isOpenAIChatFormatCompatibilityError(err("LLM HTTP 500: response_format upstream error")), false);
  assert.equal(isGeminiFormatCompatibilityError(err("LLM HTTP 503: responseSchema upstream down")), false);
});
