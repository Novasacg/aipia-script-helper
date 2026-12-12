import { defineConfig } from "@playwright/test";

const baseURL = `http://127.0.0.1:${process.env.PIA_TEST_PORT ?? "4179"}`;

export default defineConfig({
  testDir: "./test/ui",
  use: {
    baseURL,
    // 封面、BGM 等外站请求只允许在用例里模拟，包括页面声明的预连接。
    launchOptions: { args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] },
  },
  webServer: {
    command: "node test/ui/server.ts",
    env: { PORT: new URL(baseURL).port, LISTEN_HOST: "127.0.0.1" },
    url: `${baseURL}/api/health`,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
