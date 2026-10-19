/**
 * 分类标签回填。默认只读演练(不调用模型、不写数据);加 --generate 才付费打标签。
 * 用法(服务器 /opt/pia):sudo -u ubuntu node --env-file=.env src/cli/backfill-tags.ts [--generate] [选项]
 *   --generate            调用模型生成缺失/过期的 AI 标签
 *   --force               即使输入指纹未变也重新生成(人工标签仍不覆盖)
 *   --ids=1,2,3           只处理指定本号
 *   --limit=N             最多处理 N 本
 *   --concurrency=1..8    并发,默认 4
 *   --max-tokens=N        累计 token 预算(输入+输出),默认 1000000,超出即停
 *   --no-upstream         不向爱Pia戏补抓上游 tag
 */
import { activeLlmKey, loadConfig } from "../config.ts";
import { fetchArticleDetail, setAipiaxiAuthKey } from "../core/fetcher.ts";
import { configForTask } from "../core/settings.ts";
import { generateTags, loadTags, saveAiTags, tagInputFingerprint, TAG_PROMPT_VERSION } from "../core/tags.ts";
import { FsStore } from "../storage/fs-store.ts";
import { getJson } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc } from "../types.ts";

interface Options {
  generate: boolean;
  force: boolean;
  ids: string[];
  limit: number;
  concurrency: number;
  maxTokens: number;
  upstream: boolean;
}

function parse(args: string[]): Options {
  const o: Options = { generate: false, force: false, ids: [], limit: Infinity, concurrency: 4, maxTokens: 1_000_000, upstream: true };
  for (const a of args) {
    const [k, v = ""] = a.split("=", 2);
    if (k === "--generate") o.generate = true;
    else if (k === "--force") o.force = true;
    else if (k === "--no-upstream") o.upstream = false;
    else if (k === "--ids") o.ids = v.split(",").map((s) => s.trim()).filter(Boolean);
    else if (k === "--limit") o.limit = Math.max(1, Number(v) || 1);
    else if (k === "--concurrency") o.concurrency = Math.min(8, Math.max(1, Number(v) || 1));
    else if (k === "--max-tokens") o.maxTokens = Math.max(1, Number(v) || 1);
    else throw new Error(`未知参数:${a}`);
  }
  return o;
}

async function main() {
  const opts = parse(process.argv.slice(2));
  const base = loadConfig(process.env);
  setAipiaxiAuthKey(base.aipiaxiAuthKey);
  const store = new FsStore(base.dataDir);
  const config = await configForTask(store, base, "tag");
  if (opts.generate && !activeLlmKey(config)) throw new Error("分类标签任务没有可用的模型密钥");

  let ids = opts.ids.length ? opts.ids : (await store.list("script:")).map((k) => k.slice("script:".length));
  ids.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  if (Number.isFinite(opts.limit)) ids = ids.slice(0, opts.limit);

  const stats = { total: ids.length, manual: 0, upToDate: 0, pending: 0, tagged: 0, failed: 0, eraNull: 0, upstreamFetched: 0, upstreamFailed: 0, skippedBudget: 0 };
  const tokens = { input: 0, output: 0, cacheRead: 0 };
  const failures: string[] = [];
  let cursor = 0;

  async function worker() {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      const doc = await getJson<ScriptDoc>(store, `script:${id}`);
      if (!doc) continue;
      const prev = await loadTags(store, id);
      if (prev?.source === "manual") { stats.manual++; continue; }
      const article = await getJson<ArticleRecord>(store, `article:${id}`);
      let upstreamTags = prev?.upstreamTags ?? article?.upstreamTags ?? null;
      const isPublic = (article?.source ?? doc.source) !== "upload" && /^\d+$/.test(id);
      if (!upstreamTags && opts.upstream && isPublic && opts.generate) {
        try {
          upstreamTags = (await fetchArticleDetail(id)).upstreamTags;
          stats.upstreamFetched++;
        } catch {
          stats.upstreamFailed++;
        }
      }
      upstreamTags ??= [];
      const fp = await tagInputFingerprint(doc, upstreamTags);
      if (!opts.force && prev && prev.tagPromptVersion === TAG_PROMPT_VERSION && prev.inputFingerprint === fp) {
        stats.upToDate++;
        if (prev.era === null) stats.eraNull++;
        continue;
      }
      stats.pending++;
      if (!opts.generate) continue;
      if (tokens.input + tokens.output >= opts.maxTokens) { stats.skippedBudget++; continue; }
      try {
        const tags = await generateTags(doc, config, upstreamTags);
        tokens.input += tags.usage?.inputTokens ?? 0;
        tokens.output += tags.usage?.outputTokens ?? 0;
        tokens.cacheRead += tags.usage?.cacheReadTokens ?? 0;
        if (await saveAiTags(store, id, tags)) {
          stats.tagged++;
          if (tags.era === null) stats.eraNull++;
        } else stats.manual++;
      } catch (error) {
        stats.failed++;
        failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const done = stats.tagged + stats.failed;
      if (done && done % 25 === 0) console.error(`… 已生成 ${stats.tagged},失败 ${stats.failed},tokens ${tokens.input}+${tokens.output}`);
    }
  }
  await Promise.all(Array.from({ length: opts.concurrency }, worker));

  console.log(JSON.stringify({ mode: opts.generate ? "generate" : "dry-run", model: config.model, stats, tokens, failures: failures.slice(0, 30) }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
