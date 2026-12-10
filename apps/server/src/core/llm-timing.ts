import type { LlmResult } from "./llm-types.ts";

export function createTimingTracker(onDelta?: (text: string) => void): {
  onDelta(text: string): void;
  finish(result: LlmResult): LlmResult;
} {
  const startedAt = Date.now();
  let firstDeltaMs: number | null = null;
  return {
    onDelta(text) {
      if (text && firstDeltaMs === null) firstDeltaMs = Date.now() - startedAt;
      onDelta?.(text);
    },
    finish(result) {
      return {
        ...result,
        timing: {
          firstDeltaMs,
          totalMs: Date.now() - startedAt,
        },
      };
    },
  };
}
