/**
 * 制作信息识别回填。默认只读演练(不调用模型、不写数据);加 --generate 才付费识别。
 * 用法(服务器 /opt/pia):sudo -u ubuntu node --env-file=.env src/cli/backfill-clutter.ts [--generate] [选项]
 *   --generate            调用模型识别缺失/过期的剧本
 *   --force               即使输入指纹未变也重新识别
 *   --ids=1,2,3           只处理指定本号
 *   --limit=N             最多扫描 N 本
 *   --max-generate=N      本次最多识别 N 本(每日定时任务用 30),默认不限
 *   --concurrency=1..8    并发,默认 4
 *   --max-tokens=N        累计 token 预算(输入+输出),默认 1000000,达到即停
 *   --max-failures=N      连续失败 N 本即中止，默认 5
 *
 * 先做零成本预检:逐本比对输入指纹，全部是最新时直接退出，不创建模型客户端。
 * 每本最多调用模型 2 次(generateClutter 内部),失败不重试。
 */
import { activeLlmKey, loadConfig, type AppConfig } from "../config.ts";
import { clutterIsCurrent, generateClutter, saveClutter } from "../core/clutter.ts";
import { configForTask } from "../core/settings.ts";
import { FsStore } from "../storage/fs-store.ts";
import { getJson, type KVStore } from "../storage/types.ts";
import type { ScriptDoc } from "../types.ts";

export interface ClutterBackfillOptions {
  generate: boolean;
  force: boolean;
  ids: string[];
  limit: number;
  maxGenerate: number;
  concurrency: number;
  maxTokens: number;
  maxFailures: number;
}

function positive(v: string, name: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} 需要正整数`);
  return n;
}

export function parseClutterArgs(args: string[]): ClutterBackfillOptions {
  const o: ClutterBackfillOptions = {
    generate: false, force: false, ids: [], limit: Infinity, maxGenerate: Infinity,
    concurrency: 4, maxTokens: 1_000_000, maxFailures: 5,
  };
  for (const a of args) {
    const [k, v = ""] = a.split("=", 2);
    if (k === "--generate") o.generate = true;
    else if (k === "--force") o.force = true;
    else if (k === "--ids") o.ids = v.split(",").map((s) => s.trim()).filter(Boolean);
    else if (k === "--limit") o.limit = positive(v, k);
    else if (k === "--max-generate") o.maxGenerate = positive(v, k);
    else if (k === "--concurrency") o.concurrency = Math.min(8, positive(v, k));
    else if (k === "--max-tokens") o.maxTokens = positive(v, k);
    else if (k === "--max-failures") o.maxFailures = positive(v, k);
    else throw new Error(`未知参数:${a}`);
  }
  return o;
}

export async function runClutterBackfill(
  store: KVStore,
  base: AppConfig,
  opts: ClutterBackfillOptions,
  generate: typeof generateClutter = generateClutter,
): Promise<{ stats: Record<string, number | boolean>; aborted: boolean; modelCalls: number }> {
  const startedAt = Date.now();
  let modelCalls = 0;
  let ids = opts.ids.length ? opts.ids : (await store.list("script:")).map((k) => k.slice("script:".length));
  ids.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (Number.isFinite(opts.limit)) ids = ids.slice(0, opts.limit);
  const stats = { total: ids.length, upToDate: 0, pending: 0, done: 0, withRanges: 0, foldedParagraphs: 0, failed: 0, missing: 0, skippedCap: 0, skippedBudget: 0, aborted: false };
  const tokens = { input: 0, output: 0, cacheRead: 0 };
  const failures: string[] = [];

  // ── 阶段 1:零成本预检 ──
  const pending: ScriptDoc[] = [];
  for (const id of ids) {
    const doc = await getJson<ScriptDoc>(store, `script:${id}`);
    if (!doc) continue;
    if (!opts.force && (await clutterIsCurrent(store, doc))) { stats.upToDate++; continue; }
    pending.push(doc);
  }
  stats.pending = pending.length;
  const report = () => console.log(JSON.stringify({
    mode: opts.generate ? "generate" : "dry-run", stats, tokens,
    elapsedSec: Math.round((Date.now() - startedAt) / 1000), failures: failures.slice(0, 30),
    pendingIds: opts.generate ? undefined : pending.slice(0, 50).map((d) => d.id),
  }));
  if (!pending.length) {
    console.log(`[clutter] 全部 ${stats.total} 本的制作信息识别都是最新，无需调用模型`);
    report();
    return { stats, aborted: false, modelCalls };
  }
  if (!opts.generate) { report(); return { stats, aborted: false, modelCalls }; }

  // ── 阶段 2:有待处理才创建模型配置 ──
  const config = await configForTask(store, base, "clutter");
  if (!activeLlmKey(config)) throw new Error("制作信息识别任务没有可用的模型密钥");
  const queue = pending.slice(0, Number.isFinite(opts.maxGenerate) ? opts.maxGenerate : pending.length);
  stats.skippedCap = pending.length - queue.length;
  console.log(`[clutter] 待处理 ${pending.length} 本，本次识别 ${queue.length} 本(模型 ${config.model})`);
  let cursor = 0;
  let consecutiveFailures = 0;
  async function worker() {
    while (cursor < queue.length && !stats.aborted) {
      const doc = queue[cursor++];
      if (tokens.input + tokens.output >= opts.maxTokens) { stats.skippedBudget++; continue; }
      try {
        modelCalls++;
        const result = await generate(doc, config);
        tokens.input += result.usage?.inputTokens ?? 0;
        tokens.output += result.usage?.outputTokens ?? 0;
        tokens.cacheRead += result.usage?.cacheReadTokens ?? 0;
        consecutiveFailures = 0;
        if (!(await saveClutter(store, doc.id, result))) {
          stats.missing++; // 生成期间剧本被彻底删除
          continue;
        }
        stats.done++;
        if (result.ranges.length) stats.withRanges++;
        for (const r of result.ranges) stats.foldedParagraphs += doc.paragraphs.filter((p) => p.index >= r.start && p.index <= r.end).length;
        console.log(`[clutter] ${doc.id} 区间=${result.ranges.map((r) => `${r.start}-${r.end}`).join(",") || "无"}`);
      } catch (error) {
        stats.failed++;
        failures.push(`${doc.id}: ${error instanceof Error ? error.message : String(error)}`);
        if (++consecutiveFailures >= opts.maxFailures) {
          stats.aborted = true;
          console.error(`[clutter] 连续失败 ${consecutiveFailures} 本，中止本次运行`);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, queue.length) }, worker));
  console.log(`[clutter] 完成：识别 ${stats.done}(有制作信息 ${stats.withRanges}),失败 ${stats.failed},超出上限留待下次 ${stats.skippedCap + stats.skippedBudget},已是最新 ${stats.upToDate},tokens ${tokens.input}+${tokens.output}`);
  report();
  return { stats, aborted: stats.aborted, modelCalls };
}

async function main() {
  const opts = parseClutterArgs(process.argv.slice(2));
  const base = loadConfig(process.env);
  const result = await runClutterBackfill(new FsStore(base.dataDir), base, opts);
  if (result.aborted) process.exitCode = 2;
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
