import { readFile } from "node:fs/promises";
import { loadConfig } from "../src/config.ts";
import { analyzeAiProb, analysisConfigFingerprint } from "../src/core/analyzer.ts";
import { AIPROB_PROMPT_VERSION } from "../src/core/prompt.ts";
import { configForTask } from "../src/core/settings.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import { getJson, putJson } from "../src/storage/types.ts";
import type { AiProbDoc, ScriptDoc } from "../src/types.ts";

interface CalibrationCase {
  id: string;
  title: string;
  label: "known-ai" | "known-mixed" | "verified-human" | "likely-human";
  expectedMin?: number;
  expectedMax?: number;
  expectedSegmentLabel?: string;
  expectedSegmentMin?: number;
  note: string;
}

process.loadEnvFile?.(".env");
const shouldGenerate = process.argv.includes("--generate");
const cases = JSON.parse(
  await readFile(new URL("../test/fixtures/ai-provenance-cases.json", import.meta.url), "utf8"),
) as CalibrationCase[];
const base = loadConfig(process.env);
const store = new FsStore(base.dataDir);
const config = await configForTask(store, base, "aiProb");
const fingerprint = analysisConfigFingerprint(config);

let failed = 0;
for (const item of cases) {
  const doc = await getJson<ScriptDoc>(store, `script:${item.id}`);
  if (!doc) {
    console.error(`MISS\t${item.id}\t${item.title}\t剧本缓存不存在`);
    failed++;
    continue;
  }
  const key = `an-aiprob:${doc.id}:${doc.contentHash.slice(0, 8)}`;
  let result = await getJson<AiProbDoc>(store, key);
  const valid =
    result?.promptVersion === AIPROB_PROMPT_VERSION && result.configFingerprint === fingerprint;
  if (shouldGenerate || !valid) {
    if (!shouldGenerate) {
      console.error(`MISS\t${item.id}\t${item.title}\t当前 v${AIPROB_PROMPT_VERSION} 缓存不存在`);
      failed++;
      continue;
    }
    result = await analyzeAiProb(doc, config);
    await putJson(store, key, result);
  }
  const targetSegment = item.expectedSegmentLabel
    ? result.segments?.find((segment) => segment.label.includes(item.expectedSegmentLabel as string))
    : undefined;
  const pass =
    (item.expectedMin === undefined || result.aiProbability >= item.expectedMin) &&
    (item.expectedMax === undefined || result.aiProbability <= item.expectedMax) &&
    (item.expectedSegmentLabel === undefined || !!targetSegment) &&
    (item.expectedSegmentMin === undefined || !!targetSegment && targetSegment.aiProbability >= item.expectedSegmentMin);
  const expected = [
    item.expectedMin === undefined ? "" : `最低${item.expectedMin}`,
    item.expectedMax === undefined ? "" : `最高${item.expectedMax}`,
    item.expectedSegmentLabel === undefined
      ? ""
      : `${item.expectedSegmentLabel}最低${item.expectedSegmentMin ?? 0}`,
  ]
    .filter(Boolean)
    .join("、");
  console.log(
    `${pass ? "PASS" : "FAIL"}\t${item.id}\t${item.title}\t${result.aiProbability}` +
      `${targetSegment ? `(局部${targetSegment.aiProbability})` : ""}\t${expected}\t${item.note}`,
  );
  if (!pass) failed++;
}

if (failed) process.exitCode = 1;
