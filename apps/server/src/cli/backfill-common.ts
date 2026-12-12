import { activeLlmKey, type AppConfig } from "../config.ts";
import { SCRIPT_ID_RE } from "../core/fetcher.ts";
import { createLlmClient } from "../core/llm.ts";
import { withLightReasoning } from "../core/llm-compat.ts";
import type { LlmClient, LlmUsage } from "../core/llm-types.ts";
import { configForTask } from "../core/settings.ts";
import { getJson, type KVStore } from "../storage/types.ts";
import type { ScriptDoc } from "../types.ts";

export interface BackfillOptions {
  generate: boolean;
  force: boolean;
  ids: string[];
  limit: number;
  maxGenerate: number;
  concurrency: number;
  maxTokens: number;
  maxFailures: number;
}

const numericOptions = new Map<string, "limit" | "maxGenerate" | "concurrency" | "maxTokens" | "maxFailures">([
  ["--limit", "limit"], ["--max-generate", "maxGenerate"], ["--concurrency", "concurrency"],
  ["--max-tokens", "maxTokens"], ["--max-failures", "maxFailures"],
] as const);

export function parseBackfillOptions(args: string[]): BackfillOptions {
  const opts: BackfillOptions = {
    generate: false, force: false, ids: [], limit: Infinity, maxGenerate: Infinity,
    concurrency: 4, maxTokens: 1_000_000, maxFailures: 5,
  };
  for (const arg of args) {
    const eq = arg.indexOf("=");
    const key = eq < 0 ? arg : arg.slice(0, eq);
    const value = eq < 0 ? undefined : arg.slice(eq + 1);
    if (key === "--generate" || key === "--force") {
      if (value !== undefined && value !== "true" && value !== "false") throw new Error(key + " 只接受 true 或 false");
      opts[key === "--generate" ? "generate" : "force"] = value !== "false";
    } else if (key === "--ids") {
      const ids = (value ?? "").split(",").map(s => s.trim()).filter(Boolean);
      if (!ids.length || ids.some(id => !SCRIPT_ID_RE.test(id))) throw new Error("--ids 需要有效的剧本编号");
      opts.ids = [...new Set(ids)];
    } else {
      const field = numericOptions.get(key);
      if (!field) throw new Error("未知参数:" + arg);
      const n = Number(value);
      if (!/^\d+$/.test(value ?? "") || !Number.isSafeInteger(n) || n < 1) throw new Error(key + " 需要正整数");
      if (field === "concurrency" && n > 8) throw new Error("--concurrency 只接受 1 到 8");
      opts[field] = n;
    }
  }
  return opts;
}

class BudgetUnavailable extends Error {}

/** 每次 complete 单独预占和结算。等待中的 worker 只等已派发请求，不能互相持有额度。 */
export class TokenBudget {
  readonly tokens = { input: 0, output: 0, cacheRead: 0, unknownReserved: 0, attempts: 0 };
  private reserved = 0;
  private changed = Promise.withResolvers<void>();
  readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  async run<T extends { usage?: LlmUsage }>(
    estimate: number, aborted: () => boolean, dispatch: () => Promise<T>,
  ): Promise<T> {
    const totals = this.tokens;
    for (;;) {
      const remaining = this.limit - totals.input - totals.output - totals.unknownReserved;
      if (aborted() || estimate > remaining) throw new BudgetUnavailable();
      if (estimate + this.reserved <= remaining) break;
      await this.changed.promise;
    }
    this.reserved += estimate;
    totals.attempts++;
    let usage: LlmUsage | undefined;
    try {
      const result = await dispatch();
      usage = result.usage;
      return result;
    } catch (error) {
      usage = (error as { usage?: LlmUsage } | null)?.usage;
      throw error;
    } finally {
      if (usage && Number.isSafeInteger(usage.inputTokens) && usage.inputTokens >= 0 &&
          Number.isSafeInteger(usage.outputTokens) && usage.outputTokens >= 0 &&
          usage.inputTokens + usage.outputTokens > 0) {
        totals.input += usage.inputTokens;
        totals.output += usage.outputTokens;
        totals.cacheRead += usage.cacheReadTokens ?? 0;
      } else {
        // 未报告用量时保守扣住本次预算，避免把失败当成零成本。
        totals.unknownReserved += estimate;
      }
      this.reserved -= estimate;
      this.changed.resolve();
      this.changed = Promise.withResolvers<void>();
    }
  }
}

interface Job<T> {
  input: string;
  generate: (config: AppConfig, client?: LlmClient) => Promise<T>;
  save: (result: T) => Promise<void>;
}

export async function runBackfillJobs<T extends { usage?: LlmUsage }>(
  store: KVStore, base: AppConfig, opts: BackfillOptions, task: "tag" | "clutter",
  counters: Record<string, number>, injected: boolean,
  prepare: (doc: ScriptDoc) => Promise<Job<T> | null>,
) {
  const startedAt = Date.now();
  const ids = (opts.ids.length ? [...new Set(opts.ids)] : (await store.list("script:")).map(k => k.slice("script:".length)))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true })).slice(0, opts.limit);
  const stats = { total: ids.length, pending: 0, failed: 0, skippedCap: 0, skippedBudget: 0, aborted: false };
  const budget = new TokenBudget(opts.maxTokens);
  const failures: string[] = [];
  let modelCalls = 0;

  // 预检不经解析缓存，生成前再读一次。队列里只有本号，演练只留前 50 个。
  const queue: string[] = [];
  async function load(id: string) {
    const doc = await getJson<ScriptDoc>(store, "script:" + id);
    if (!doc || doc.id !== id) { counters.missing++; return null; }
    return prepare(doc);
  }
  for (const id of ids) {
    if (!(await load(id))) continue;
    stats.pending++;
    if (queue.length < (opts.generate ? opts.maxGenerate : 50)) queue.push(id);
  }

  if (opts.generate && queue.length) {
    stats.skippedCap = stats.pending - queue.length;
    const config = await configForTask(store, base, task);
    if (!activeLlmKey(config)) throw new Error(task + " 任务没有可用的模型密钥");
    const client = injected ? null : createLlmClient(withLightReasoning(config));
    let cursor = 0;
    let consecutiveFailures = 0;
    const aborted = () => stats.aborted;
    async function worker() {
      while (cursor < queue.length && !stats.aborted) {
        const id = queue[cursor++];
        try {
          const job = await load(id);
          if (stats.aborted) return;
          if (job) {
            let started = false;
            const start = () => { if (!started) modelCalls++; started = true; };
            // 中文按每码元约一个 token 估计，另留消息包装余量。测试注入的整本生成器按一次请求结算。
            const result = client
              ? await job.generate(config, {
                  complete: (req, delta) => {
                    const input = req.system.length + req.context.length + req.instruction.length +
                      req.jsonNote.length + JSON.stringify(req.schema).length + 128;
                    return budget.run(input + (req.maxOutputTokens ?? 4000), aborted, () => {
                      start();
                      return client.complete(req, delta);
                    });
                  },
                })
              : await budget.run(job.input.length + 512 + 4000, aborted, () => {
                  start();
                  return job.generate(config);
                });
            await job.save(result);
          }
          consecutiveFailures = 0;
        } catch (error) {
          if (error instanceof BudgetUnavailable) {
            if (!stats.aborted) stats.skippedBudget++;
            continue;
          }
          stats.failed++;
          if (failures.length < 30) failures.push(id + ": " + (error instanceof Error ? error.message : String(error)));
          if (++consecutiveFailures >= opts.maxFailures) stats.aborted = true;
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(opts.concurrency, queue.length) }, worker));
    if (stats.aborted) console.error("[" + task + "] 连续失败达到上限，中止本次运行");
  }
  const summary: Record<string, number | boolean> = { ...stats, ...counters };
  console.log(JSON.stringify({
    mode: opts.generate ? "generate" : "dry-run", stats: summary, tokens: budget.tokens, modelCalls,
    elapsedSec: Math.round((Date.now() - startedAt) / 1000), failures, pendingIds: opts.generate ? undefined : queue,
  }));
  return { stats: summary, aborted: stats.aborted, modelCalls, tokens: budget.tokens };
}
