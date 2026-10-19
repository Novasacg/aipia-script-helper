import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { loadConfig } from "../src/config.ts";
import { AiReviewOut, assessAiTraces } from "../src/core/ai-assessment.ts";
import { analysisConfigFingerprint } from "../src/core/analyzer.ts";
import { sha256Hex } from "../src/core/hash.ts";
import {
  analysisCacheIdentity, persistAnalysisCache, versionedAnalysisCacheIdentity, versionedAnalysisCacheKey,
} from "../src/core/analysis-cache.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import { putJson } from "../src/storage/types.ts";
import type { AnalysisDoc, ScriptDoc } from "../src/types.ts";

const cli = fileURLToPath(new URL("../scripts/eval-ai-prob.ts", import.meta.url));
const spaced = (value: string) => [...value].join(" ".repeat(12));
const firstQuote = "钥匙被锁在桌上抽屉里谁都没有拿走。";
const counterQuote = "门外脚步声让屋里的两个人同时停下了说话。";

async function fixture(t: TestContext, truncated = true) {
  const root = await mkdtemp(join(tmpdir(), "pia-eval-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const env = {
    ...process.env, DATA_DIR: dataDir, ANNOTATE_PROVIDER: "openai", ANNOTATE_MODEL: "test-no-network",
    OPENAI_COMPAT_BASE_URL: "https://example.invalid/v1", OPENAI_COMPAT_FORMAT: "chat",
    OPENAI_COMPAT_API_KEY: "test-only", OPENAI_REASONING_EFFORT: "high",
  };
  const config = loadConfig(env);
  const fingerprint = analysisConfigFingerprint(config);
  const doc: ScriptDoc = {
    id: "eval-fixture", title: "缓存复核", url: "", description: "", source: "upload", fetchedAt: "2026-10-17",
    parserVersion: 1, contentHash: "fixture-content-hash", maybeTruncated: truncated,
    roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: 20 }],
    paragraphs: Array.from({ length: 20 }, (_, index) => ({
      id: `p${index}`, index, type: "dialogue", role: "甲",
      text: index === 0 ? spaced(firstQuote) : index === 2 ? spaced(counterQuote)
        : index === 1 ? "现在钥匙却突然出现在来客的手里。" : `第${index}段，两人继续核对昨日交接的信件。`,
    })),
  };
  const review = AiReviewOut.parse({
    status: "assessed",
    evidence: [{ kind: "context_break", explanation: "钥匙持有状态没有交代。", alternative: "可能省略了幕后交接。",
      verdict: "unexplained", refs: [{ index: 0, quote: firstQuote }, { index: 1, quote: doc.paragraphs[1].text }] }],
    counterEvidence: [{ kind: "interaction_loop", claim: "人物只是反复表态，没有回应新的声音。",
      explanation: "脚步声触发人物共同反应。", limitation: "这一处反应不能排除其他段落的重复表态。", refs: [{ index: 2, quote: counterQuote }] }],
    limitations: ["来源未经核实。", "只评价可见正文。", "幕外动作可能省略。", "不推断作者身份。"],
  });
  const result = assessAiTraces(doc, review);
  assert.ok(result.aiAssessment.evidence[0].refs[0].quote.length > 120);
  assert.ok(result.aiAssessment.counterEvidence[0].refs[0].quote.length > 120);
  const store = new FsStore(dataDir);
  await putJson(store, `script:${doc.id}`, doc);
  const identity = await analysisCacheIdentity(doc, fingerprint);
  const analysis: AnalysisDoc = {
    scriptId: doc.id, contentHash: doc.contentHash, promptVersion: identity.promptVersion,
    configFingerprint: fingerprint, model: config.model, generatedAt: "2026-10-17T00:00:00Z", truncated,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    overview: "缓存测试。", characters: [], performanceTips: [], overallScore: 60, scoreComment: "测试。", ...result,
  };
  const persisted = await persistAnalysisCache(store, identity, analysis);
  const guard = join(root, "no-network.mjs");
  const attemptsFile = join(root, "network-attempts.txt");
  await writeFile(guard, `import { writeFileSync } from 'node:fs';
let attempts = 0;
globalThis.fetch = async () => { attempts += 1; throw new Error('NETWORK_FORBIDDEN'); };
process.on('exit', () => writeFileSync(${JSON.stringify(attemptsFile)}, String(attempts)));
`);
  return { root, dataDir, env, store, doc, fingerprint, identity, persisted, review, guard, attemptsFile };
}

async function snapshot(dataDir: string) {
  const files: Record<string, { text: string; mtime: number }> = {};
  for (const path of (await readdir(dataDir, { recursive: true })).sort()) {
    const file = join(dataDir, path);
    const info = await stat(file);
    if (info.isFile()) files[path] = { text: await readFile(file, "utf8"), mtime: info.mtimeMs };
  }
  return files;
}

interface CliReport {
  config: { fingerprint: string };
  coverage: { availableRuns: number; missingRuns: number; failedRuns: number; generationAttempts: number; generatedRuns: number };
  scripts: Array<{ contentHash: string | null; inputFingerprint: string | null;
    runs: Array<{ outcome: string; source: string | null; cacheKey: string | null; score: number | null; band: string | null;
      status: string | null; validEvidenceCount: number | null; validCounterEvidenceCount: number | null;
      error?: string; assessment?: AnalysisDoc["aiAssessment"] }>;
    stability: { numericRuns: number; bands: string[] } }>;
}

async function runReadOnly(f: Awaited<ReturnType<typeof fixture>>, args: string[] = []) {
  const before = await snapshot(f.dataDir);
  const child = spawnSync(process.execPath, ["--import", f.guard, cli, "--format=json", ...args], {
    cwd: f.root, env: f.env, encoding: "utf8", timeout: 20_000,
  });
  assert.ifError(child.error);
  assert.equal(await readFile(f.attemptsFile, "utf8"), "0", "read-only CLI must never attempt a model request");
  assert.deepEqual(await snapshot(f.dataDir), before, "read-only CLI must preserve every runtime file and mtime");
  assert.equal(child.stderr, "");
  const report = JSON.parse(child.stdout) as CliReport;
  assert.equal(report.coverage.generationAttempts, 0);
  assert.equal(report.coverage.generatedRuns, 0);
  assert.equal(report.config.fingerprint, await sha256Hex(f.fingerprint));
  assert.ok(!child.stdout.includes(f.env.OPENAI_COMPAT_BASE_URL), "the raw config fingerprint must not expose an endpoint");
  assert.ok(!child.stdout.includes(f.env.OPENAI_COMPAT_API_KEY), "the report must not expose a credential");
  return { status: child.status, report };
}

test("eval CLI accepts grounded persisted quotes and the server-added fifth limitation without network or writes", async (t) => {
  const f = await fixture(t);
  assert.equal(f.persisted.aiAssessment!.limitations.length, 5);
  const evalIdentity = await versionedAnalysisCacheIdentity("eval-an", f.doc, f.fingerprint);
  const key = await versionedAnalysisCacheKey("eval-an", `${f.doc.id}:run-2`, f.doc.contentHash,
    evalIdentity.promptVersion, f.fingerprint, evalIdentity.inputFingerprint);
  await persistAnalysisCache(f.store, { ...evalIdentity, key, legacyKey: key }, f.persisted);

  const { status, report } = await runReadOnly(f, ["--runs=3"]);
  assert.equal(status, 0);
  assert.equal(report.coverage.availableRuns, 2);
  assert.equal(report.coverage.missingRuns, 1, "a canonical cache must not be reused to fake a third run");
  assert.equal(report.coverage.failedRuns, 0);
  assert.deepEqual(report.scripts[0].runs.map((run) => run.source), ["canonical", "eval", null]);
  assert.deepEqual(report.scripts[0].runs.map((run) => run.cacheKey), [f.identity.key, key, null]);
  assert.equal(report.scripts[0].contentHash, f.doc.contentHash);
  assert.equal(report.scripts[0].inputFingerprint, f.identity.inputFingerprint);
  for (const run of report.scripts[0].runs.slice(0, 2)) {
    assert.equal(run.assessment?.version, 2);
    assert.equal(run.score, f.persisted.aiProbability);
    assert.deepEqual(run.assessment, f.persisted.aiAssessment);
  }
});

test("eval CLI validates v2 audio and progression observations with a scoped counterclaim", async (t) => {
  const f = await fixture(t, false);
  const review = AiReviewOut.parse({ ...f.review,
    evidence: [
      { ...f.review.evidence[0], kind: "audio_medium_mismatch" },
      { ...f.review.evidence[0], kind: "formulaic_progression", refs: [4, 5, 6].map((index) => ({ index, quote: f.doc.paragraphs[index].text })) },
    ],
    counterEvidence: [{ ...f.review.counterEvidence[0], kind: "audio_medium_mismatch",
      claim: "这处事件只能通过视觉获知。", limitation: "有一处声音线索不代表所有视觉信息都可被听见。" }],
  });
  const assessed = assessAiTraces(f.doc, review);
  await putJson(f.store, f.identity.key, { ...f.persisted, ...assessed });
  const { status, report } = await runReadOnly(f, [f.doc.id]);
  assert.equal(status, 0);
  const result = report.scripts[0].runs[0];
  assert.equal(result.assessment?.version, 2);
  assert.deepEqual(result.assessment?.evidence.map((item) => item.kind), ["audio_medium_mismatch", "formulaic_progression"]);
  assert.equal(result.assessment?.counterEvidence[0].kind, "audio_medium_mismatch");
  assert.equal(result.assessment?.counterEvidence[0].claim, review.counterEvidence[0].claim);
  assert.equal(result.assessment?.counterEvidence[0].limitation, review.counterEvidence[0].limitation);
});

test("eval CLI distinguishes no detected evidence, unresolved observations and an old-rule result", async (t) => {
  const f = await fixture(t, false);
  for (const [evidence, expectedBand] of [
    [[], "本次未检出"],
    [[{ ...f.review.evidence[0], verdict: "ambiguous" }], "疑点待复核"],
  ] as const) {
    const review = AiReviewOut.parse({ ...f.review, evidence });
    await putJson(f.store, f.identity.key, { ...f.persisted, ...assessAiTraces(f.doc, review) });
    const { status, report } = await runReadOnly(f, [f.doc.id]);
    assert.equal(status, 0);
    assert.equal(report.scripts[0].runs[0].band, expectedBand);
  }

  const oldAssessment = { ...f.persisted.aiAssessment!, version: 1,
    counterEvidence: f.persisted.aiAssessment!.counterEvidence.map(({ explanation, refs }) => ({ explanation, refs })) };
  await putJson(f.store, f.identity.key, { ...f.persisted, aiProbability: 85, aiAssessment: oldAssessment });
  const { status, report } = await runReadOnly(f, [f.doc.id]);
  assert.equal(status, 0);
  const result = report.scripts[0].runs[0];
  assert.equal(result.score, 85);
  assert.equal(result.status, "legacy");
  assert.equal(result.band, "旧版规则（不作档位比较）");
  assert.equal(result.validEvidenceCount, null);
  assert.equal(result.validCounterEvidenceCount, null);
  assert.equal(report.scripts[0].stability.numericRuns, 0);
  assert.deepEqual(report.scripts[0].stability.bands, []);
});

test("eval CLI reports the actual legacy cache key while keeping migration disabled", async (t) => {
  const f = await fixture(t);
  const { inputFingerprint, ...legacy } = f.persisted;
  await f.store.delete(f.identity.key);
  await putJson(f.store, f.identity.legacyKey, legacy);
  const { status, report } = await runReadOnly(f, [f.doc.id]);
  assert.equal(status, 0);
  assert.equal(report.scripts[0].runs[0].cacheKey, f.identity.legacyKey);
  assert.equal(report.scripts[0].inputFingerprint, inputFingerprint);
  assert.equal(await f.store.get(f.identity.key), null);
});

test("eval CLI reports its generated run key and preserves the canonical result", async (t) => {
  const f = await fixture(t);
  const canonicalBefore = await f.store.get(f.identity.key);
  const output = { overview: "缓存测试。", characters: [], performanceTips: ["按事件调整动作。"],
    overallScore: 60, scoreComment: "测试。", aiAssessment: f.review };
  const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(output) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
  // 完整走 CLI 的显式生成分支；所有 fetch 在子进程里返回内存 SSE，不访问真实服务。
  await writeFile(f.guard, `globalThis.fetch = async () => new Response(${JSON.stringify(sse)}, { headers: { 'content-type': 'text/event-stream' } });`);
  const child = spawnSync(process.execPath, ["--import", f.guard, cli, f.doc.id, "--generate", "--format=json"], {
    cwd: f.root, env: f.env, encoding: "utf8", timeout: 20_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const report = JSON.parse(child.stdout) as CliReport;
  const expected = await versionedAnalysisCacheKey("eval-an", `${f.doc.id}:run-1`, f.doc.contentHash,
    f.identity.promptVersion, f.fingerprint, f.identity.inputFingerprint);
  assert.equal(report.coverage.generatedRuns, 1);
  assert.equal(report.scripts[0].runs[0].source, "generated");
  assert.equal(report.scripts[0].runs[0].cacheKey, expected);
  assert.notEqual(await f.store.get(expected), null);
  assert.equal(await f.store.get(f.identity.key), canonicalBefore);
});

test("eval CLI still rejects tampered cache evidence, result semantics and unsupported extra limitations", async (t) => {
  const f = await fixture(t, false);
  const mutations: Array<[string, (value: AnalysisDoc) => void, RegExp]> = [
    ["quote", (value) => { value.aiAssessment!.evidence[0].refs[0].quote = "这一句从未出现在任何原文段落里面。"; }, /quote_mismatch/],
    ["paragraph identity", (value) => { value.aiAssessment!.counterEvidence[0].refs[0].paragraphId = "another-paragraph"; }, /段落身份/],
    ["score", (value) => { value.aiProbability = 95; }, /指数、状态或覆盖范围/],
    ["status", (value) => { value.aiAssessment!.status = "insufficient"; }, /指数、状态或覆盖范围/],
    ["scope", (value) => { value.aiAssessment!.scope = "distributed"; }, /指数、状态或覆盖范围/],
    ["missing counterclaim", (value) => { delete value.aiAssessment!.counterEvidence[0].claim; }, /invalid_type/],
    ["missing counter kind", (value) => { delete value.aiAssessment!.counterEvidence[0].kind; }, /invalid_value/],
    ["missing counter limitation", (value) => { delete value.aiAssessment!.counterEvidence[0].limitation; }, /invalid_type/],
    ["unknown assessment version", (value) => { Object.assign(value.aiAssessment!, { version: 99 }); }, /版本不受支持/],
    ["fifth model limitation", (value) => { value.aiAssessment!.limitations.push("第五条不是服务器截断说明。"); }, /第五条局限/],
    ["too many limitations", (value) => { value.aiAssessment!.limitations.push("第五条。", "第六条。"); }, /too_big/],
  ];
  for (const [name, mutate, error] of mutations) {
    await t.test(name, async () => {
      const changed = structuredClone(f.persisted);
      mutate(changed);
      await putJson(f.store, f.identity.key, changed);
      const { status, report } = await runReadOnly(f, [f.doc.id]);
      assert.equal(status, 1);
      assert.equal(report.coverage.failedRuns, 1);
      assert.equal(report.scripts[0].runs[0].cacheKey, f.identity.key);
      assert.match(report.scripts[0].runs[0].error!, error);
    });
  }
});
