import { readFile } from "node:fs/promises";
import { loadConfig } from "../apps/server/src/config.ts";
import { isReviewCacheValid, reviewCacheIdentity, reviewConfigFingerprint, reviewScript } from "../apps/server/src/core/script-review.ts";
import { sha256Hex } from "../apps/server/src/core/hash.ts";
import { existsSync } from "node:fs";
import { configForTask } from "../apps/server/src/core/settings.ts";
import { FsStore } from "../apps/server/src/storage/fs-store.ts";
import { getJson, putJson } from "../apps/server/src/storage/types.ts";
import type { ScriptReviewDoc, ScriptDoc } from "../apps/server/src/types.ts";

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

if (existsSync(".env")) process.loadEnvFile(".env");
const shouldGenerate = process.argv.includes("--generate");
const cases = JSON.parse(
  await readFile(new URL("../apps/server/test/fixtures/ai-provenance-cases.json", import.meta.url), "utf8"),
) as CalibrationCase[];
const base = loadConfig(process.env);
const store = new FsStore(base.dataDir);
const config = await configForTask(store, base, "review");
const fingerprint = reviewConfigFingerprint(config);

let failed = 0;
for (const item of cases) {
  const doc = await getJson<ScriptDoc>(store, `script:${item.id}`);
  if (!doc) {
    console.error(`MISS\t${item.id}\t${item.title}\t剧本缓存不存在`);
    failed++;
    continue;
  }
  if (item.expectedSegmentLabel !== undefined || item.expectedSegmentMin !== undefined) {
    console.error(`FAIL\t${item.id}\t当前评审只输出整本 AI 痕迹评分，无法校准分段阈值`);
    failed++;
    continue;
  }
  const identity = await reviewCacheIdentity(doc);
  const key = `eval-${identity.key}:${await sha256Hex(fingerprint)}`;
  let result = await getJson<ScriptReviewDoc>(store, key);
  if (shouldGenerate) {
    result = { ...await reviewScript(doc, config), inputFingerprint: identity.inputFingerprint };
    await putJson(store, key, result);
  } else if (!isReviewCacheValid(result, identity) || result.configFingerprint !== fingerprint) {
    const shared = await getJson<ScriptReviewDoc>(store, identity.key);
    if (!isReviewCacheValid(shared, identity) || shared.configFingerprint !== fingerprint) {
      console.error(`MISS\t${item.id}\t${item.title}\t缺少当前配置的评审缓存`);
      failed++;
      continue;
    }
    result = shared;
  }
  const pass =
    (item.expectedMin === undefined || result.aiRate >= item.expectedMin) &&
    (item.expectedMax === undefined || result.aiRate <= item.expectedMax);
  const expected = [item.expectedMin ?? 0, item.expectedMax ?? 100].join("–");
  console.log(`${pass ? "PASS" : "FAIL"}\t${item.id}\t${item.title}\t${result.aiRate}\t${expected}\t${item.note}`);
  if (!pass) failed++;
}

if (failed) process.exitCode = 1;
