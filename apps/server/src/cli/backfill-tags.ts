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
 *
 * 上游 tag 只用入库时浏览器一并取回、存在 article 里的;服务器不连爱Pia戏(新服务器 IP 被它的高防拦了)。
 * 先做零成本预检:逐本比对输入指纹,全部是最新时直接退出，不创建模型客户端、不联网。
 * 每本最多调用模型 2 次(generateTags 内部),失败不重试，也不会循环。
 */
import { loadConfig, type AppConfig } from "../config.ts";
import { FsStore } from "../storage/fs-store.ts";
import type { KVStore } from "../storage/types.ts";
import { parseBackfillOptions, runBackfillJobs, type BackfillOptions } from "./backfill-common.ts";
import {
  buildTagContext, generateTags, loadTags, loadUpstreamTags, saveAiTags, tagInputFingerprint,
  TAG_PROMPT_VERSION, TAG_SYSTEM_PROMPT, type TagDoc,
} from "../core/tags.ts";

export const parseBackfillArgs = parseBackfillOptions;

export function runBackfill(
  store: KVStore, base: AppConfig, opts: BackfillOptions, generate: typeof generateTags = generateTags,
) {
  const counters = { manual: 0, upToDate: 0, tagged: 0, eraNull: 0, missing: 0 };
  return runBackfillJobs<TagDoc>(store, base, opts, "tag", counters, generate !== generateTags, async doc => {
    const prev = await loadTags(store, doc.id);
    if (prev?.source === "manual") { counters.manual++; return null; }
    const upstream = await loadUpstreamTags(store, doc.id, prev);
    if (!opts.force && prev?.tagPromptVersion === TAG_PROMPT_VERSION &&
        prev.inputFingerprint === await tagInputFingerprint(doc, upstream)) {
      counters.upToDate++;
      if (prev.era === null) counters.eraNull++;
      return null;
    }
    return {
      get input() { return TAG_SYSTEM_PROMPT + buildTagContext(doc, upstream); },
      generate: (config, client) => generate(doc, config, upstream, client),
      async save(tags) {
        const saved = await saveAiTags(store, doc.id, tags);
        if (saved === "saved") {
          counters.tagged++;
          if (tags.era === null) counters.eraNull++;
        } else counters[saved]++;
      },
    };
  });
}

async function main() {
  const opts = parseBackfillArgs(process.argv.slice(2));
  const base = loadConfig(process.env);
  const result = await runBackfill(new FsStore(base.dataDir), base, opts);
  if (result.aborted) process.exitCode = 2;
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
