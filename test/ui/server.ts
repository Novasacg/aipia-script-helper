import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { completeOnboarding } from "../../apps/server/src/core/onboarding.ts";
import { createUser } from "../../apps/server/src/core/users.ts";
import { FsStore } from "../../apps/server/src/storage/fs-store.ts";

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
await import("../../apps/server/src/index.ts");
