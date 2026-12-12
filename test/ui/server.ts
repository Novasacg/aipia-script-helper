import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeCover } from "../../apps/server/src/core/covers.ts";
import { addToLibrary } from "../../apps/server/src/core/library.ts";
import { completeOnboarding } from "../../apps/server/src/core/onboarding.ts";
import { ingestPage } from "../../apps/server/src/core/script-service.ts";
import { saveSettings } from "../../apps/server/src/core/settings.ts";
import { createUser } from "../../apps/server/src/core/users.ts";
import { FsStore } from "../../apps/server/src/storage/fs-store.ts";
import { startAnalysisModel } from "./analysis-model.ts";
import { startAnnotateModel } from "./annotate-model.ts";

const directory = mkdtempSync(join(tmpdir(), "aipia-browser-"));
// 独立的 UI 子进程只使用临时目录、本地模拟模型和固定额度。
for (const key of [
  "OPENAI_API_KEY",
  "OPENAI_COMPAT_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "TTS_API_KEY",
  "BREEZE_API_KEY",
  "ACCESS_TOKEN",
  "OPENAI_API_BASE",
  "OPENAI_BASE_URL",
  "OPENAI_COMPAT_BASE_URL",
  "ANTHROPIC_BASE_URL",
  "GEMINI_BASE_URL",
  "GOOGLE_GEMINI_BASE_URL",
  "BREEZE_API_BASE",
  "TTS_BASE_URL",
  "BREEZE_BASE_URL",
  "BREEZE_TTS_BASE_URL",
  "BREEZE_TTS_VOICE_ID",
  "BREEZE_TTS_MODEL",
  "FONT_ASSET_BASE",
  "TRUST_PROXY",
  "ONBOARDING_DEMO_SCRIPT_ID",
])
  delete process.env[key];
Object.assign(process.env, {
  DATA_DIR: directory,
  LISTEN_HOST: "127.0.0.1",
  GEO_IP_ENABLED: "false",
  DAILY_ANNOTATE_LIMIT: "50",
  DAILY_ANALYSIS_LIMIT: "50",
  DAILY_UPLOAD_LIMIT: "50",
  DAILY_TTS_LIMIT: "50",
  TTS_DIRECTOR: "off",
  ANNOTATE_PROVIDER: "anthropic",
  CHUNK_SIZE: "40",
  ANNOTATION_STARTER_CHUNK_SIZE: "10",
  ANNOTATION_FOLLOWUP_CHUNK_SIZE: "20",
  ANNOTATION_PREFETCH_CONCURRENCY: "3",
  LLM_MAX_CONCURRENCY: "6",
});
// 未分配模型的自动标签和制作信息识别没有默认密钥。即便误配置了默认模型，
// 也只允许这两个本地模拟服务，禁止重定向和宿主上的其他代理。
const modelOrigins = new Set<string>();
const localFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!modelOrigins.has(url.origin)) {
    throw new Error("UI 测试禁止外部请求");
  }
  return localFetch(input, { ...init, redirect: "error" });
};
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
process.once("SIGTERM", () => process.exit(0));
const store = new FsStore(directory);
for (const name of ["收官管理员甲", "收官管理员乙", "制作台管理员"]) {
  const admin = await createUser(store, {
    name,
    password: "admin-wave6-only",
    isAdmin: true,
    dailyLimit: null,
  });
  if ("error" in admin) throw new Error(admin.error);
}
const reader = await createUser(store, {
  name: "测试读者",
  password: "reader-test-only",
  isAdmin: false,
  dailyLimit: null,
});
if ("error" in reader) throw new Error(reader.error);
await completeOnboarding(store, reader.slug);

// 独立的回归账号避免与并行的标注、分析、登录用例共享书架及同账号并发登录限额。
const regressionReader = await createUser(store, {
  name: "回归读者",
  password: "regression-test-only",
  isAdmin: false,
  dailyLimit: null,
});
if ("error" in regressionReader) throw new Error(regressionReader.error);
await completeOnboarding(store, regressionReader.slug);

const shelfReader = await createUser(store, {
  name: "书架读者",
  password: "shelf-test-only",
  isAdmin: false,
  dailyLimit: null,
});
if ("error" in shelfReader) throw new Error(shelfReader.error);
await completeOnboarding(store, shelfReader.slug);
for (let idx = 0; idx < 45; idx++) {
  const id = String(810001 + idx);
  await ingestPage(store, {
    id,
    source: "public-fetch",
    fullHtml: `<title>首页压测本 ${idx + 1}</title><div class="xj-article"><p class="xj-paragraph" type="conversation" label="林夏">林夏：第 ${idx + 1} 本开场台词。</p></div>`,
  });
  await writeCover(store, id, `https://static.aipiaxi.com/test/cover-${idx + 1}.jpg`);
  await addToLibrary(store, shelfReader.slug, id);
}

const analysisBase = await startAnalysisModel();
const annotateBase = await startAnnotateModel();
for (const base of [analysisBase, annotateBase]) {
  const url = new URL(base);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1")
    throw new Error("只支持本机模拟模型");
  modelOrigins.add(url.origin);
}
await saveSettings(store, {
  defaultPreset: null,
  providers: [
    {
      id: "local",
      name: "本地测试",
      provider: "openai",
      baseUrl: analysisBase,
      apiKey: "unused-local-fixture",
      openaiFormat: "chat",
    },
    {
      id: "local-ann",
      name: "本地标注测试",
      provider: "openai",
      baseUrl: annotateBase,
      apiKey: "unused-local-fixture",
      openaiFormat: "chat",
    },
  ],
  presets: [
    { id: "stream", name: "流式分析", providerId: "local", model: "analysis-fixture" },
    { id: "ann-stream", name: "流式标注", providerId: "local-ann", model: "annotate-fixture" },
  ],
  assignments: { analysis: "stream", annotate: "ann-stream" },
});
if (process.env.PIA_TEST_BUILD === "1") {
  const entry = "../../apps/server/dist/index.mjs";
  await import(entry);
} else {
  await import("../../apps/server/src/index.ts");
}
