import Anthropic from "@anthropic-ai/sdk";
import type { AppConfig } from "../config.ts";
import { credentialScope, isReasoningEffortCompatibilityError, reasoningEffortRejectionKey, startWithReasoningEffortFallback } from "./llm-compat.ts";
import { ANTHROPIC_BASE_URL } from "./provider-url.ts";
import { LLM_RESPONSE_LIMIT, LlmResponseLimitError } from "./llm-stream.ts";
import { tokenCount } from "./llm-usage.ts";
import { abortableDelay, createLlmDeadlineSignal, limitResponseBody, redactSecrets, retryDelayMs } from "./llm-transport.ts";
import { createTimingTracker } from "./llm-timing.ts";
import type { LlmClient, LlmUsage } from "./llm-types.ts";

/**
 * Anthropic 路线:json_schema 结构化输出 + adaptive thinking + 显式 prompt cache 断点。
 * ⚠️ Opus 4.8 约束:thinking adaptive 时不传采样参数或 budget_tokens(否则 400)。
 */
export function createAnthropicClient(config: AppConfig): LlmClient {
  return {
    async complete(req, onDelta) {
      const signal = createLlmDeadlineSignal(req.signal);
      signal.throwIfAborted();
      const client = new Anthropic({
        apiKey: config.anthropicApiKey,
        baseURL: config.anthropicBaseUrl || ANTHROPIC_BASE_URL,
        authToken: config.anthropicApiKey ? null : undefined,
        logLevel: "off",
        fetch: async (url, init) => {
          const res = await fetch(url, { ...init, redirect: "error" });
          const limit = Math.min(LLM_RESPONSE_LIMIT, config.llmResponseByteLimit ?? LLM_RESPONSE_LIMIT);
          return limitResponseBody(res, res.ok ? limit : 16 * 1024, signal, res.ok);
        },
        maxRetries: 0,
      });
      const timing = createTimingTracker(onDelta);
      const effortKey = reasoningEffortRejectionKey(
        "anthropic",
        config.anthropicBaseUrl,
        config.model,
        config.openaiReasoningEffort,
        await credentialScope(config.anthropicApiKey),
      );
      let sawDelta = false;
      const attempt = async (sendEffort: boolean) => {
        signal.throwIfAborted();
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
          { signal },
        );
        stream.on("text", (delta) => {
          if (signal.aborted) return;
          sawDelta = true;
          timing.onDelta(delta);
        });
        // 即便网关或 fetch 实现未响应取消，也要让等待者和并发槽立即收尾。
        const aborted = Promise.withResolvers<never>();
        const stop = () => {
          stream.abort();
          aborted.reject(signal.reason);
        };
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
        const msg = await Promise.race([stream.finalMessage(), aborted.promise])
          .finally(() => signal.removeEventListener("abort", stop));
        signal.throwIfAborted();
        const usage: LlmUsage = {
          inputTokens: tokenCount(msg.usage.input_tokens),
          outputTokens: tokenCount(msg.usage.output_tokens),
          cacheReadTokens: tokenCount(msg.usage.cache_read_input_tokens),
          cacheWriteTokens: tokenCount(msg.usage.cache_creation_input_tokens),
        };
        const truncated = msg.stop_reason === "max_tokens";
        if (!truncated && msg.stop_reason !== "end_turn" && msg.stop_reason !== "stop_sequence") {
          throw new Error("大模型 Anthropic 非正常结束");
        }
        const text = msg.content
          .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
          .map((block) => block.text)
          .join("");
        return timing.finish({ text: truncated ? null : text, truncated, usage });
      };
      try {
        return await startWithReasoningEffortFallback(effortKey, async (sendEffort) => {
          const delays = [500, 1000, 2000];
          for (let i = 0; ; i++) {
            try {
              return await attempt(sendEffort);
            } catch (error) {
              signal.throwIfAborted();
              if (error instanceof Error && error.cause instanceof LlmResponseLimitError) throw error.cause;
              if (sawDelta || i >= delays.length || !(error instanceof Anthropic.APIError)) throw error;
              const status = error.status;
              if (!(error instanceof Anthropic.APIConnectionError || status === 408 || status === 409 ||
                status === 429 || (status !== undefined && status >= 500))) throw error;
              await abortableDelay(retryDelayMs(delays[i]!, error.headers?.get("retry-after")), signal);
            }
          }
        }, (error) => !sawDelta && isReasoningEffortCompatibilityError(error));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof LlmResponseLimitError) throw error;
        const detail = redactSecrets(error instanceof Error ? error.message : String(error), config.anthropicApiKey);
        throw new Error("LLM Anthropic " + detail.slice(0, 300));
      }
    },
  };
}
