import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { completeOnboarding } from "../../apps/server/src/core/onboarding.ts";
import { saveSettings } from "../../apps/server/src/core/settings.ts";
import { createUser } from "../../apps/server/src/core/users.ts";
import { FsStore } from "../../apps/server/src/storage/fs-store.ts";
import { startAnalysisModel } from "./analysis-model.ts";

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
  ],
  presets: [{ id: "stream", name: "流式分析", providerId: "local", model: "analysis-fixture" }],
  assignments: { analysis: "stream" },
});
await import("../../apps/server/src/index.ts");
