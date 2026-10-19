import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, extname, resolve, sep } from "node:path";
import { z } from "zod";
import { loadConfig } from "../src/config.ts";
import { analyzeScript, analysisConfigFingerprint } from "../src/core/analyzer.ts";
import {
  analysisCacheIdentity, loadAnalysisCache, persistAnalysisCache,
  versionedAnalysisCacheIdentity, versionedAnalysisCacheKey,
  type AnalysisCacheIdentity,
} from "../src/core/analysis-cache.ts";
import { AiReviewOut, assessAiTraces } from "../src/core/ai-assessment.ts";
import { sha256Hex } from "../src/core/hash.ts";
import { ANALYSIS_PROMPT_VERSION } from "../src/core/prompt.ts";
import { configForTask, getSettings, presetToConfig, resolvePreset } from "../src/core/settings.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import { getJson, type KVStore } from "../src/storage/types.ts";
import type { AiAssessment, AnalysisDoc, ScriptDoc } from "../src/types.ts";

const EVAL_NAMESPACE = "eval-an";
const TRUNCATION_LIMITATION = "当前文本可能是截断或付费预览，缺失部分不能用来证明情节断裂，也无法评价整本。";
// 持久化引用已恢复原文空白，长度可能超过模型输出的 120 字限制。
// 其余观察结构仍沿用模型契约，原文和 paragraphId 在 summarizeResult 中重新核对。
const CachedRef = AiReviewOut.shape.evidence.element.shape.refs.element.extend({
  quote: z.string().trim().min(2),
});
const CachedReview = AiReviewOut.extend({
  evidence: AiReviewOut.shape.evidence.element.extend({ refs: z.array(CachedRef).min(1).max(4) }).array().max(6),
  counterEvidence: AiReviewOut.shape.counterEvidence.element.extend({ refs: z.array(CachedRef).min(1).max(4) }).array().max(3),
  // 仅允许在模型最多四条局限之外增加服务器的截断说明，下方继续校验其来源。
  limitations: AiReviewOut.shape.limitations.element.array().max(5),
});
const SOURCE_NOTE = "这些剧本的创作来源未经独立核实。指数仅描述文本痕迹，不是 AI 生成概率；复测一致也不等于判断准确。";
const HELP = `用法：npm run eval:aiprob -- [本号 ...] [选项]

默认只读全部本地剧本；不调用模型、不迁移或修改运行数据。
  --all                 明确选择全部本地剧本（不能与本号并用）
  --generate            允许付费生成缺失的评估缓存，须同时指定本号或 --all
  --runs=1|2|3          每本独立评估次数，默认 1；已有 run 缓存会复用
  --preset=ID           使用已有模型预设，默认使用 analysis 任务配置
  --concurrency=1..4    同时处理的剧本数，默认 2；同一本按 run 顺序执行
  --format=json|markdown  报告格式，默认 Markdown；输出 .json 路径时自动选 JSON
  --output=PATH         写报告到明确路径，省略时输出到 stdout；禁止写入运行数据目录
  --help                显示帮助

生成仅写 eval-an，绝不覆盖正式 an。--runs=2/3 不会重复读取同一正式结果凑样本。
${SOURCE_NOTE}`;

interface Options {
  ids: string[];
  all: boolean;
  generate: boolean;
  runs: number;
  concurrency: number;
  preset?: string;
  output?: string;
  format: "json" | "markdown";
}

function parseOptions(args: string[]): Options {
  const options: Options = { ids: [], all: false, generate: false, runs: 1, concurrency: 2, format: "markdown" };
  let explicitFormat = false;
  const seen = new Set<string>();
  for (const arg of args) {
    if (!arg.startsWith("--")) {
      if (!arg.trim()) throw new Error("本号不能为空");
      options.ids.push(arg);
      continue;
    }
    const equal = arg.indexOf("=");
    const key = equal < 0 ? arg : arg.slice(0, equal);
    const value = equal < 0 ? undefined : arg.slice(equal + 1);
    if (seen.has(key)) throw new Error(`重复选项：${key}`);
    seen.add(key);
    if (key === "--all" && value === undefined) options.all = true;
    else if (key === "--generate" && value === undefined) options.generate = true;
    else if (key === "--runs" && value && /^[123]$/.test(value)) options.runs = Number(value);
    else if (key === "--concurrency" && value && /^[1-4]$/.test(value)) options.concurrency = Number(value);
    else if (key === "--preset" && value?.trim()) options.preset = value.trim();
    else if (key === "--output" && value?.trim()) options.output = resolve(value);
    else if (key === "--format" && (value === "json" || value === "markdown")) {
      options.format = value;
      explicitFormat = true;
    } else throw new Error(`未知选项或参数无效：${arg}\n${HELP}`);
  }
  options.ids = [...new Set(options.ids)];
  if (options.all && options.ids.length) throw new Error("--all 不能与指定本号并用");
  if (options.generate && !options.all && options.ids.length === 0) {
    throw new Error("付费生成须明确指定本号或 --all；未发起任何模型请求。");
  }
  if (!explicitFormat && options.output && extname(options.output).toLowerCase() === ".json") options.format = "json";
  return options;
}

type ResultSource = "eval" | "canonical" | "generated";
interface RunReport {
  run: number;
  outcome: "available" | "missing" | "failed";
  source: ResultSource | null;
  cacheKey: string | null;
  score: number | null;
  band: string | null;
  status: AiAssessment["status"] | "legacy" | null;
  scope: AiAssessment["scope"] | null;
  validEvidenceCount: number | null;
  unexplainedEvidenceCount: number | null;
  validCounterEvidenceCount: number | null;
  generatedAt?: string;
  reason?: string;
  assessment?: AiAssessment;
  error?: string;
}
interface ScriptReport {
  id: string;
  title: string;
  sourceKnowledge: "unknown";
  contentHash: string | null;
  inputFingerprint: string | null;
  paragraphCount: number;
  textChars: number;
  truncated: boolean;
  loadError?: string;
  runs: RunReport[];
  stability: {
    availableRuns: number;
    numericRuns: number;
    scoreRange: [number, number] | null;
    scoreSpread: number | null;
    bands: string[];
    bandChanged: boolean | null;
    statuses: string[];
  };
}

function band(score: number | null): string {
  if (score === null) return "证据不足";
  if (score >= 80) return "多重疑点";
  if (score >= 60) return "多处疑点";
  if (score >= 40) return "有待复核";
  if (score >= 20) return "少量疑点";
  return score > 0 ? "疑点待复核" : "本次未检出";
}

function summarizeResult(doc: ScriptDoc, result: AnalysisDoc, run: number, source: ResultSource, cacheKey: string): RunReport {
  const score = result.aiProbability;
  if (score !== null && (!Number.isInteger(score) || score < 0 || score > 100)) throw new Error("缓存指数不是有效整数或 null");
  let assessment = result.aiAssessment;
  if (assessment && assessment.version !== 2) {
    if (assessment.version !== 1) throw new Error("缓存评估版本不受支持");
    // v1 数字仅用于回看，旧观察不以 v2 契约重验，也不参加新版档位或证据计数。
    assessment = undefined;
  }
  if (assessment) {
    // 复用生产证据校验，先验证原文，再计数；不能仅把缓存数组长度叫作有效证据数。
    const review = CachedReview.parse(assessment);
    if (review.limitations.length > 4 && (!doc.maybeTruncated || !review.limitations.includes(TRUNCATION_LIMITATION))) {
      throw new Error("缓存第五条局限必须来自服务器对截断文本的说明");
    }
    const validated = assessAiTraces(doc, review);
    const byIndex = new Map(doc.paragraphs.map((paragraph) => [paragraph.index, paragraph]));
    for (const entry of [...assessment.evidence, ...assessment.counterEvidence]) {
      for (const ref of entry.refs) {
        if (byIndex.get(ref.index)?.id !== ref.paragraphId) throw new Error("缓存证据的段落身份与当前正文不符");
      }
    }
    if (validated.aiProbability !== score || validated.aiAssessment.scope !== assessment.scope || validated.aiAssessment.status !== assessment.status) {
      throw new Error("缓存指数、状态或覆盖范围与当前规则不符");
    }
    assessment = validated.aiAssessment;
  }
  return {
    run, outcome: "available", source, cacheKey, score,
    band: assessment ? band(score) : score === null ? "证据不足（旧版）" : "旧版规则（不作档位比较）",
    status: assessment?.status ?? "legacy", scope: assessment?.scope ?? null,
    validEvidenceCount: assessment?.evidence.length ?? null,
    unexplainedEvidenceCount: assessment?.evidence.filter((item) => item.verdict === "unexplained").length ?? null,
    validCounterEvidenceCount: assessment?.counterEvidence.length ?? null,
    generatedAt: result.generatedAt, reason: result.aiReason,
    ...(assessment ? { assessment } : {}),
  };
}

function emptyRun(run: number, outcome: "missing" | "failed", error: string, cacheKey: string | null = null): RunReport {
  return { run, outcome, source: null, cacheKey, score: null, band: null, status: null, scope: null,
    validEvidenceCount: null, unexplainedEvidenceCount: null, validCounterEvidenceCount: null, error };
}

async function loadReportCache(store: KVStore, identity: AnalysisCacheIdentity): Promise<{ result: AnalysisDoc; cacheKey: string } | null> {
  let cacheKey: string | null = null;
  // 在生产读取边界内记录实际读到的键，兼容 v1 回退；不能把期望的 v2 键误报为命中键。
  const result = await loadAnalysisCache({
    get: async (key) => {
      const value = await store.get(key);
      if (value !== null && (key === identity.key || key === identity.legacyKey)) cacheKey = key;
      return value;
    },
    list: (prefix) => store.list(prefix), put: (key, value) => store.put(key, value), delete: (key) => store.delete(key),
  }, identity, { migrate: false });
  if (!result) return null;
  if (cacheKey === null) throw new Error("缓存结果缺少实际读取键");
  return { result, cacheKey };
}

function stability(runs: RunReport[]): ScriptReport["stability"] {
  const available = runs.filter((result) => result.outcome === "available");
  const values = available.flatMap((result) => result.status === "legacy" || result.score === null ? [] : [result.score]);
  const bands = [...new Set(available.flatMap((result) => result.status === "legacy" || result.band === null ? [] : [result.band]))];
  const comparable = available.filter((result) => result.status !== "legacy");
  return {
    availableRuns: available.length, numericRuns: values.length,
    scoreRange: values.length ? [Math.min(...values), Math.max(...values)] : null,
    scoreSpread: values.length >= 2 ? Math.max(...values) - Math.min(...values) : null,
    bands, bandChanged: comparable.length >= 2 ? bands.length > 1 : null,
    statuses: [...new Set(available.flatMap((result) => result.status ? [result.status] : []))],
  };
}

function markdown(report: Awaited<ReturnType<typeof evaluate>>): string {
  const cell = (value: unknown): string => String(value ?? "—").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
  const lines = ["# 剧本文本痕迹复核", "", SOURCE_NOTE, "",
    `模式：${report.config.mode}；提示词 v${report.config.promptVersion}；模型 ${report.config.model}；预设 ${report.config.preset}。`,
    `配置身份 SHA-256：${report.config.fingerprint}。`,
    `覆盖：本地 ${report.coverage.localScripts} 本，选择 ${report.coverage.selectedScripts} 本，成功读取 ${report.coverage.loadedScripts} 本。`,
    `独立 run 槽：${report.coverage.requestedRuns}；已有结果 ${report.coverage.availableRuns}；缺失 ${report.coverage.missingRuns}；失败 ${report.coverage.failedRuns}。`,
    `本次模型生成调用：${report.coverage.generationAttempts}（分析函数可能为无效输出或断流补请求）；新生成 ${report.coverage.generatedRuns}。`,
    "", "| 本号 | 剧本 | Run | 读取/生成 | 指数 | 状态 | 范围 | 有效依据/反证 | 档位或错误 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"];
  for (const script of report.scripts) {
    for (const run of script.runs) {
      lines.push(`| ${cell(script.id)} | ${cell(script.title)} | ${run.run} | ${cell(run.source ?? run.outcome)} | ${cell(run.score)} | ${cell(run.status)} | ${cell(run.scope)} | ${cell(run.validEvidenceCount)}/${cell(run.validCounterEvidenceCount)} | ${cell(run.error ?? run.band)} |`);
    }
  }
  lines.push("", "## 复现身份", "", "| 本号 | 正文 contentHash | 完整输入 inputFingerprint | Run / 实际缓存键 |",
    "| --- | --- | --- | --- |");
  for (const script of report.scripts) {
    lines.push(`| ${cell(script.id)} | ${cell(script.contentHash)} | ${cell(script.inputFingerprint)} | ${cell(script.runs.map((run) => `${run.run}: ${run.cacheKey ?? "—"}`).join("；"))} |`);
  }
  if (report.config.runs > 1) {
    lines.push("", "## 复测变化", "", "仅比较独立 run 槽；缓存复用不算新生成。没有来源真值，不报告准确率。", "",
      "| 本号 | 可用/请求 | 数值范围 | 跨度 | 档位变化 | 状态 |", "| --- | --- | --- | --- | --- | --- |");
    for (const script of report.scripts) {
      const s = script.stability;
      lines.push(`| ${cell(script.id)} | ${s.availableRuns}/${report.config.runs} | ${s.scoreRange?.join("–") ?? "—"} | ${cell(s.scoreSpread)} | ${s.bandChanged === null ? "样本不足" : s.bandChanged ? "有变化" : "未变化"} | ${cell(s.statuses.join("、"))} |`);
    }
  }
  lines.push("", "缺失缓存不等于低痕迹；可用结果包含‘证据不足’。旧版结果不用于新规则档位比较。", "");
  return lines.join("\n");
}

async function evaluate(options: Options) {
  if (options.output) {
    try {
      await stat(options.output);
      throw new Error("报告路径已存在，请指定新路径；未发起模型请求。");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  try { process.loadEnvFile?.(".env"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const base = loadConfig(process.env);
  // 报告是显式产物，运行缓存只能走 KVStore，禁止 --output 绕过该边界覆盖运行数据。
  if (options.output) {
    const dataRoot = resolve(base.dataDir);
    if (options.output === dataRoot || options.output.startsWith(dataRoot + sep)) throw new Error("报告路径不能位于运行数据目录内");
  }
  const writableStore = new FsStore(base.dataDir);
  const store: KVStore = options.generate ? writableStore : {
    get: (key) => writableStore.get(key), list: (prefix) => writableStore.list(prefix),
    put: async () => { throw new Error("只读评估禁止写入运行数据"); },
    delete: async () => { throw new Error("只读评估禁止删除运行数据"); },
  };
  const routed = await configForTask(store, base, "analysis");
  let config = routed;
  if (options.preset) {
    const settings = await getSettings(store);
    if (!settings.presets.some((preset) => preset.id === options.preset)) throw new Error(`未知模型预设：${options.preset}`);
    const preset = resolvePreset({ ...settings, assignments: { ...settings.assignments, analysis: options.preset } }, "analysis");
    if (!preset) throw new Error(`模型预设不可用：${options.preset}`);
    config = presetToConfig(routed, preset);
  }
  const fingerprint = analysisConfigFingerprint(config);
  const fingerprintHash = await sha256Hex(fingerprint);
  const localKeys = await store.list("script:");
  const ids = options.ids.length ? options.ids : localKeys.map((key) => key.slice("script:".length));
  let generationAttempts = 0;
  let completed = 0;
  const reports: ScriptReport[] = new Array(ids.length);

  async function evaluateScript(id: string): Promise<ScriptReport> {
    let doc: ScriptDoc | null = null;
    let inputFingerprint: string | null = null;
    try {
      doc = await getJson<ScriptDoc>(store, `script:${id}`);
      if (!doc || doc.id !== id || !Array.isArray(doc.paragraphs) || typeof doc.contentHash !== "string") throw new Error("剧本缓存不存在或格式无效");
      const oldEval = await versionedAnalysisCacheIdentity(EVAL_NAMESPACE, doc, fingerprint);
      inputFingerprint = oldEval.inputFingerprint;
      const canonical = await analysisCacheIdentity(doc, fingerprint);
      const runs: RunReport[] = [];
      for (let run = 1; run <= options.runs; run++) {
        // 只改变评估键的 run 标识，保留真正的全文 inputFingerprint 和模型指纹。
        const key = await versionedAnalysisCacheKey(EVAL_NAMESPACE, `${doc.id}:run-${run}`,
          doc.contentHash, oldEval.promptVersion, fingerprint, oldEval.inputFingerprint);
        const identity: AnalysisCacheIdentity = { ...oldEval, key, legacyKey: key };
        let cacheKey: string | null = null;
        try {
          let cached = await loadReportCache(store, identity);
          let source: ResultSource = "eval";
          if (!cached && run === 1) cached = await loadReportCache(store, oldEval);
          if (!cached && options.generate) {
            generationAttempts += 1;
            cached = { result: await persistAnalysisCache(store, identity, await analyzeScript(doc, config)), cacheKey: key };
            source = "generated";
          }
          // 正式结果只可充当第一个观察，不能重复用它伪造稳定性。
          if (!cached && !options.generate && run === 1) {
            cached = await loadReportCache(store, canonical);
            source = "canonical";
          }
          cacheKey = cached?.cacheKey ?? null;
          runs.push(cached ? summarizeResult(doc, cached.result, run, source, cached.cacheKey) : emptyRun(run, "missing", `当前规则与模型下的 run ${run} 缓存缺失（未调用模型）`));
        } catch (error) {
          runs.push(emptyRun(run, "failed", error instanceof Error ? error.message : String(error), cacheKey));
        }
      }
      return { id, title: doc.title, sourceKnowledge: "unknown", contentHash: doc.contentHash, inputFingerprint, paragraphCount: doc.paragraphs.length,
        textChars: doc.paragraphs.reduce((sum, paragraph) => sum + paragraph.text.length, 0),
        truncated: doc.maybeTruncated, runs, stability: stability(runs) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const runs = Array.from({ length: options.runs }, (_, run) => emptyRun(run + 1, "failed", message));
      return { id, title: doc?.title ?? "未知剧本", sourceKnowledge: "unknown", contentHash: typeof doc?.contentHash === "string" ? doc.contentHash : null,
        inputFingerprint, paragraphCount: 0, textChars: 0,
        truncated: Boolean(doc?.maybeTruncated), loadError: message, runs, stability: stability(runs) };
    }
  }
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(options.concurrency, ids.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= ids.length) return;
      reports[index] = await evaluateScript(ids[index]);
      completed += 1;
      if (options.generate) console.error(`[eval] ${completed}/${ids.length} ${ids[index]}`);
    }
  }));
  const allRuns = reports.flatMap((report) => report.runs);
  return {
    reportVersion: 1, generatedAt: new Date().toISOString(), sourceKnowledge: "unknown" as const, sourceNote: SOURCE_NOTE,
    config: { mode: options.generate ? "generate-missing-eval" : "read-only", promptVersion: ANALYSIS_PROMPT_VERSION,
      provider: config.provider, model: config.model, fingerprint: fingerprintHash,
      preset: options.preset ?? "task-route", runs: options.runs, concurrency: options.concurrency },
    coverage: { localScripts: localKeys.length, selectedScripts: ids.length, loadedScripts: reports.filter((report) => !report.loadError).length,
      requestedRuns: allRuns.length, availableRuns: allRuns.filter((run) => run.outcome === "available").length,
      missingRuns: allRuns.filter((run) => run.outcome === "missing").length, failedRuns: allRuns.filter((run) => run.outcome === "failed").length,
      generatedRuns: allRuns.filter((run) => run.source === "generated").length, generationAttempts },
    scripts: reports,
  };
}

try {
  if (process.argv.slice(2).includes("--help")) console.log(HELP);
  else {
    const options = parseOptions(process.argv.slice(2));
    const report = await evaluate(options);
    const rendered = options.format === "json" ? JSON.stringify(report, null, 2) + "\n" : markdown(report);
    if (options.output) {
      await mkdir(dirname(options.output), { recursive: true });
      // 报告也不静默覆盖；换路径即可保留多次审计。
      await writeFile(options.output, rendered, { flag: "wx" });
      console.error(`报告已保存：${options.output}`);
    } else process.stdout.write(rendered);
    if (report.coverage.failedRuns > 0) process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
