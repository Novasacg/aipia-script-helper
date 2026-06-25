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
  note: string;
}

process.loadEnvFile?.(".env");
const shouldGenerate = process.argv.includes("--generate");
const cases = JSON.parse(
  await readFile(new URL("../test/fixtures/ai-provenance-cases.json", import.meta.url), "utf8"),
) as CalibrationCase[];
const requestedIds = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const selectedCases = requestedIds.length > 0 ? cases.filter((item) => requestedIds.includes(item.id)) : cases;
const missingIds = requestedIds.filter((id) => !selectedCases.some((item) => item.id === id));
if (missingIds.length > 0) throw new Error(`未知校准样本:${missingIds.join("、")}`);
const base = loadConfig(process.env);
const store = new FsStore(base.dataDir);
const config = await configForTask(store, base, "aiProb");
const fingerprint = analysisConfigFingerprint(config);

async function evaluateCase(item: CalibrationCase): Promise<{ line: string; failed: boolean }> {
  const doc = await getJson<ScriptDoc>(store, `script:${item.id}`);
  if (!doc) {
    return { line: `MISS\t${item.id}\t${item.title}\t剧本缓存不存在`, failed: true };
  }
  const key = `an-aiprob:${doc.id}:${doc.contentHash.slice(0, 8)}`;
  let result = await getJson<AiProbDoc>(store, key);
  const valid =
    result?.promptVersion === AIPROB_PROMPT_VERSION && result.configFingerprint === fingerprint;
  if (shouldGenerate || !valid) {
    if (!shouldGenerate) {
      return {
        line: `MISS\t${item.id}\t${item.title}\t当前 v${AIPROB_PROMPT_VERSION} 缓存不存在`,
        failed: true,
      };
    }
    result = await analyzeAiProb(doc, config);
    await putJson(store, key, result);
  }
  const pass =
    (item.expectedMin === undefined || result.aiProbability >= item.expectedMin) &&
    (item.expectedMax === undefined || result.aiProbability <= item.expectedMax);
  const expected = [
    item.expectedMin === undefined ? "" : `最低${item.expectedMin}`,
    item.expectedMax === undefined ? "" : `最高${item.expectedMax}`,
  ]
    .filter(Boolean)
    .join("、");
  return {
    line: `${pass ? "PASS" : "FAIL"}\t${item.id}\t${item.title}\t${result.aiProbability}\t${expected}\t${item.note}`,
    failed: !pass,
  };
}

const results = await Promise.all(selectedCases.map(evaluateCase));
for (const result of results) console.log(result.line);
if (results.some((result) => result.failed)) process.exitCode = 1;
