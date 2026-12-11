import Anthropic from "@anthropic-ai/sdk";
import type { AppConfig } from "../config.ts";
import { reasoningEffortRejectionKey, startWithReasoningEffortFallback } from "./llm-compat.ts";
import { createTimingTracker } from "./llm-timing.ts";
import type { LlmClient, LlmUsage } from "./llm-types.ts";

/**
 * Anthropic 路线:json_schema 结构化输出 + adaptive thinking + 显式 prompt cache 断点。
 * ⚠️ Opus 4.8 约束:thinking adaptive 时不传采样参数或 budget_tokens(否则 400)。
 */
export function createAnthropicClient(config: AppConfig): LlmClient {
  const client = new Anthropic({
    apiKey: config.anthropicApiKey,
    baseURL: config.anthropicBaseUrl || undefined,
    maxRetries: 3,
    timeout: 280_000,
  });
  return {
    async complete(req, onDelta) {
      const timing = createTimingTracker(onDelta);
      const effortKey = reasoningEffortRejectionKey(
        "anthropic",
        config.anthropicBaseUrl,
        config.model,
        config.openaiReasoningEffort,
      );
      // 部分中转/旧模型不认 output_config.effort:被明确拒绝(400 点名 effort)时去掉它重发一次。
      // 拒绝发生在出任何文本之前,重发不会重复上屏。
      return startWithReasoningEffortFallback(effortKey, async (sendEffort) => {
        const stream = client.messages.stream(
          {
            model: config.model,
            max_tokens: req.maxOutputTokens ?? 32_000,
            thinking: { type: "adaptive" },
            output_config: {
              ...(sendEffort ? { effort: config.openaiReasoningEffort } : {}),
              format: { type: "json_schema", schema: req.schema },
            },
            system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: req.context, cache_control: { type: "ephemeral" } },
                  { type: "text", text: req.instruction },
                ],
              },
            ],
          },
          req.signal ? { signal: req.signal } : undefined,
        );
        stream.on("text", (delta) => timing.onDelta(delta));
        const msg = await stream.finalMessage();
        const usage: LlmUsage = {
          inputTokens: msg.usage.input_tokens,
          outputTokens: msg.usage.output_tokens,
          cacheReadTokens: msg.usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: msg.usage.cache_creation_input_tokens ?? 0,
        };
        const truncated = msg.stop_reason === "max_tokens";
        if (!truncated && msg.stop_reason !== "end_turn" && msg.stop_reason !== "stop_sequence") {
          throw new Error(`大模型 Anthropic 非正常结束:${msg.stop_reason ?? "missing"}`);
        }
        const text = msg.content
          .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
          .map((block) => block.text)
          .join("");
        return timing.finish({ text: truncated ? null : text, truncated, usage });
      });
    },
  };
}
