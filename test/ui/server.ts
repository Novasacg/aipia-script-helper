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
process.env.DATA_DIR = directory;
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
process.once("SIGTERM", () => process.exit(0));
const store = new FsStore(directory);
const reader = await createUser(store, {
  name: "测试读者",
  password: "reader-test-only",
  isAdmin: false,
  dailyLimit: null,
});
if ("error" in reader) throw new Error(reader.error);
await completeOnboarding(store, reader.slug);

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

await saveSettings(store, {
  providers: [
    {
      id: "local",
      name: "本地测试",
      provider: "openai",
      baseUrl: await startAnalysisModel(),
      apiKey: "unused-local-fixture",
      openaiFormat: "chat",
    },
    {
      id: "local-ann",
      name: "本地标注测试",
      provider: "openai",
      baseUrl: await startAnnotateModel(),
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
await import("../../apps/server/src/index.ts");
