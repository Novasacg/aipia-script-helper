import type { AppConfig } from "../config.ts";
import { createAnthropicClient } from "./llm-anthropic.ts";
import { openAIUsesResponsesApi } from "./llm-compat.ts";
import { createGeminiCompatClient } from "./llm-gemini.ts";
import { governLlmClient } from "./llm-governor.ts";
import { createOpenAIChatClient } from "./llm-openai-chat.ts";
import { createOpenAIResponsesClient } from "./llm-openai-responses.ts";
import type { LlmClient } from "./llm-types.ts";

export function createLlmClient(config: AppConfig): LlmClient {
  let client: LlmClient;
  if (config.provider === "openai") {
    if (config.openaiCompatFormat === "gemini") client = createGeminiCompatClient(config);
    else if (openAIUsesResponsesApi(config.openaiCompatBaseUrl, config.openaiCompatFormat)) {
      client = createOpenAIResponsesClient(config);
    } else client = createOpenAIChatClient(config);
  } else {
    client = createAnthropicClient(config);
  }
  return governLlmClient(client, config.llmMaxConcurrency);
}
