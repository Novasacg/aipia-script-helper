/**
 * 分类标签回填。默认只读演练(不调用模型、不写数据);加 --generate 才付费打标签。
 * 用法(服务器 /opt/pia):sudo -u ubuntu node --env-file=.env src/cli/backfill-tags.ts [--generate] [选项]
 *   --generate            调用模型生成缺失/过期的 AI 标签
 *   --force               即使输入指纹未变也重新生成(人工标签仍不覆盖)
 *   --ids=1,2,3           只处理指定本号
 *   --limit=N             最多扫描 N 本
 *   --max-generate=N      本次最多生成 N 本(每日定时任务用 30),默认不限
 *   --concurrency=1..8    并发,默认 4
 *   --max-tokens=N        累计 token 预算(输入+输出),默认 1000000,达到即停
 *   --max-failures=N      连续失败 N 本即中止(防止密钥失效时空转),默认 5
 *   --no-upstream         不向爱Pia戏补抓上游 tag
 *
 * 先做零成本预检:逐本比对输入指纹,全部是最新时直接退出，不创建模型客户端、不联网。
 * 每本最多调用模型 2 次(generateTags 内部),失败不重试，也不会循环。
 */
import { activeLlmKey, loadConfig, type AppConfig } from "../config.ts";
import { fetchArticleDetail, setAipiaxiAuthKey } from "../core/fetcher.ts";
import { configForTask } from "../core/settings.ts";
import { generateTags, loadTags, saveAiTags, tagInputFingerprint, TAG_PROMPT_VERSION, type TagDoc } from "../core/tags.ts";
import { FsStore } from "../storage/fs-store.ts";
import { getJson, type KVStore } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc } from "../types.ts";

interface Options {
  generate: boolean;
  force: boolean;
  ids: string[];
  limit: number;
  maxGenerate: number;
  concurrency: number;
  maxTokens: number;
  maxFailures: number;
  upstream: boolean;
}

function positive(v: string, name: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} 需要正整数`);
  return n;
}

export function parseBackfillArgs(args: string[]): Options {
  const o: Options = {
    generate: false, force: false, ids: [], limit: Infinity, maxGenerate: Infinity,
    concurrency: 4, maxTokens: 1_000_000, maxFailures: 5, upstream: true,
  };
  for (const a of args) {
    const [k, v = ""] = a.split("=", 2);
    if (k === "--generate") o.generate = true;
    else if (k === "--force") o.force = true;
    else if (k === "--no-upstream") o.upstream = false;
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

interface Pending {
  id: string;
  doc: ScriptDoc;
  prev: TagDoc | null;
  upstreamTags: string[] | null;
  fetchable: boolean;
}

async function main() {
  const opts = parseBackfillArgs(process.argv.slice(2));
  const base = loadConfig(process.env);
  setAipiaxiAuthKey(base.aipiaxiAuthKey);
  const result = await runBackfill(new FsStore(base.dataDir), base, opts);
  if (result.aborted) process.exitCode = 2;
}

/** 可测试的主体:generate 可注入(测试里替换成假模型)。返回统计。 */
export async function runBackfill(
  store: KVStore,
  base: AppConfig,
  opts: Options,
  generate: typeof generateTags = generateTags,
): Promise<{ stats: Record<string, number | boolean>; aborted: boolean; modelCalls: number }> {
  const startedAt = Date.now();
  let modelCalls = 0;

  let ids = opts.ids.length ? opts.ids : (await store.list("script:")).map((k) => k.slice("script:".length));
  ids.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (Number.isFinite(opts.limit)) ids = ids.slice(0, opts.limit);

  const stats = {
    total: ids.length, manual: 0, upToDate: 0, pending: 0, tagged: 0, failed: 0, eraNull: 0,
    upstreamFetched: 0, upstreamFailed: 0, skippedCap: 0, skippedBudget: 0, aborted: false,
  };
  const tokens = { input: 0, output: 0, cacheRead: 0 };
  const failures: string[] = [];

  // ── 阶段 1:零成本预检(只读本地文件、算指纹)──
  const pending: Pending[] = [];
  for (const id of ids) {
    const doc = await getJson<ScriptDoc>(store, `script:${id}`);
    if (!doc) continue;
    const prev = await loadTags(store, id);
    if (prev?.source === "manual") { stats.manual++; continue; }
    const article = await getJson<ArticleRecord>(store, `article:${id}`);
    // 已打过标签的本:当时用的上游 tag 已存进标签(空数组不存);新本优先用入库时保存的上游 tag
    const known = prev ? (prev.upstreamTags ?? []) : (article?.upstreamTags ?? null);
    const fp = await tagInputFingerprint(doc, known ?? []);
    if (!opts.force && prev && prev.tagPromptVersion === TAG_PROMPT_VERSION && prev.inputFingerprint === fp) {
      stats.upToDate++;
      if (prev.era === null) stats.eraNull++;
      continue;
    }
    const fetchable = !known && opts.upstream && (article?.source ?? doc.source) !== "upload" && /^\d+$/.test(id);
    pending.push({ id, doc, prev, upstreamTags: known, fetchable });
  }
  stats.pending = pending.length;

  const report = (extra: Record<string, unknown> = {}) => console.log(JSON.stringify({
    mode: opts.generate ? "generate" : "dry-run", stats, tokens,
    elapsedSec: Math.round((Date.now() - startedAt) / 1000), failures: failures.slice(0, 30),
    pendingIds: opts.generate ? undefined : pending.slice(0, 50).map((p) => p.id), ...extra,
  }));

  if (!pending.length) {
    console.log(`[tags] 全部 ${stats.total} 本标签都是最新(人工 ${stats.manual}),无需调用模型`);
    report();
    return { stats, aborted: false, modelCalls };
  }
  if (!opts.generate) {
    report();
    return { stats, aborted: false, modelCalls };
  }

  // ── 阶段 2:有待处理才创建模型配置 ──
  const config = await configForTask(store, base, "tag");
  if (!activeLlmKey(config)) throw new Error("分类标签任务没有可用的模型密钥");
  const queue = pending.slice(0, Number.isFinite(opts.maxGenerate) ? opts.maxGenerate : pending.length);
  stats.skippedCap = pending.length - queue.length;
  console.log(`[tags] 待处理 ${pending.length} 本,本次生成 ${queue.length} 本(模型 ${config.model})`);

  let cursor = 0;
  let consecutiveFailures = 0;
  async function worker() {
    while (cursor < queue.length && !stats.aborted) {
      const item = queue[cursor++];
      if (tokens.input + tokens.output >= opts.maxTokens) { stats.skippedBudget++; continue; }
      let upstreamTags = item.upstreamTags;
      if (!upstreamTags && item.fetchable) {
        try {
          upstreamTags = (await fetchArticleDetail(item.id)).upstreamTags;
          stats.upstreamFetched++;
        } catch {
          stats.upstreamFailed++;
        }
      }
      try {
        modelCalls++;
        const tags = await generate(item.doc, config, upstreamTags ?? []);
        tokens.input += tags.usage?.inputTokens ?? 0;
        tokens.output += tags.usage?.outputTokens ?? 0;
        tokens.cacheRead += tags.usage?.cacheReadTokens ?? 0;
        consecutiveFailures = 0;
        if (await saveAiTags(store, item.id, tags)) {
          stats.tagged++;
          if (tags.era === null) stats.eraNull++;
          console.log(`[tags] ${item.id} ${item.prev ? "更新" : "新增"} era=${tags.era ?? "null"} genres=${tags.genres.join(",") || "-"}`);
        } else stats.manual++;
      } catch (error) {
        stats.failed++;
        failures.push(`${item.id}: ${error instanceof Error ? error.message : String(error)}`);
        if (++consecutiveFailures >= opts.maxFailures) {
          stats.aborted = true;
          console.error(`[tags] 连续失败 ${consecutiveFailures} 本，中止本次运行`);
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, queue.length) }, worker));
  console.log(`[tags] 完成：生成 ${stats.tagged},失败 ${stats.failed},超出上限留待下次 ${stats.skippedCap + stats.skippedBudget},已是最新 ${stats.upToDate},tokens ${tokens.input}+${tokens.output}`);
  report();
  return { stats, aborted: stats.aborted, modelCalls };
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
