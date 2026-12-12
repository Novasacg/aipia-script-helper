import type { LlmUsage } from "./llm-types.ts";

export function tokenCount(value: unknown): number {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export function addUsage(total: LlmUsage, usage: LlmUsage): void {
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    total[key] = Math.min(Number.MAX_SAFE_INTEGER, tokenCount(total[key]) + tokenCount(usage[key]));
  }
}
