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
import { loadConfig, type AppConfig } from "../config.ts";
import { FsStore } from "../storage/fs-store.ts";
import type { KVStore } from "../storage/types.ts";
import { parseBackfillOptions, runBackfillJobs, type BackfillOptions } from "./backfill-common.ts";
import {
  buildClutterInput, clutterIsCurrent, CLUTTER_SYSTEM_PROMPT, generateClutter, saveClutter, type ClutterDoc,
} from "../core/clutter.ts";

export type ClutterBackfillOptions = BackfillOptions;
export const parseClutterArgs = parseBackfillOptions;

export function runClutterBackfill(
  store: KVStore, base: AppConfig, opts: ClutterBackfillOptions, generate: typeof generateClutter = generateClutter,
) {
  const counters = { upToDate: 0, done: 0, withRanges: 0, foldedParagraphs: 0, missing: 0 };
  return runBackfillJobs<ClutterDoc>(store, base, opts, "clutter", counters, generate !== generateClutter, async doc => {
    if (!opts.force && await clutterIsCurrent(store, doc)) { counters.upToDate++; return null; }
    return {
      get input() { return CLUTTER_SYSTEM_PROMPT + buildClutterInput(doc); },
      generate: (config, client) => generate(doc, config, client),
      async save(result) {
        if (!(await saveClutter(store, doc.id, result))) { counters.missing++; return; }
        counters.done++;
        if (result.ranges.length) counters.withRanges++;
        for (const r of result.ranges) counters.foldedParagraphs += r.end - r.start + 1;
      },
    };
  });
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
