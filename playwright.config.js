import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

const port = 4187;

export default defineConfig({
  testDir: "./test/ui",
  testMatch: "**/*.spec.js",
  outputDir: join(tmpdir(), "aipia-playwright-results"),
  fullyParallel: false,
  workers: 1,
  timeout: 10_000,
  expect: { timeout: 3_000 },
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm start",
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: join(tmpdir(), "aipia-playwright-data"),
      ACCESS_TOKEN: "ui-test-access-token",
      ANTHROPIC_API_KEY: "",
      OPENAI_COMPAT_API_KEY: "",
    },
  },
});
