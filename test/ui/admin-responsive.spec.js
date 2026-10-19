import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "@playwright/test";
import { createApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { createSession, createUser } from "../../src/core/users.ts";
import { getSettings, saveSettings } from "../../src/core/settings.ts";

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function installAdminSession(page) {
  await page.addInitScript(() => localStorage.setItem("pia.adminSession", "ui-admin-token"));
}

async function mockAdminApi(page, {
  failOncePath = "",
  authFailurePath = "",
  authFailureCall = 1,
  abortPath = "",
} = {}) {
  const overview = {
    scriptCount: 1,
    annotationCount: 0,
    analysisCount: 0,
    userCount: 1,
    providerCount: 0,
    presetCount: 0,
    models: [],
    todayUsage: [],
  };
  const settings = {
    providers: [],
    presets: [],
    tasks: [],
    assignments: {},
    defaultPreset: null,
    moderateUploads: true,
    bookmarkletImportEnabled: true,
    envDefaults: {
      dailyLimit: 10,
      chunkSize: 40,
      openaiReasoningEffort: "high",
      annotationStarterChunkSize: 10,
      annotationFollowupChunkSize: 20,
      annotationPrefetchConcurrency: 3,
      uploadLimit: 5,
      analysisLimit: 10,
    },
  };
  const users = [{
    slug: "ui-admin",
    name: "UI 管理员",
    isAdmin: true,
    enabled: true,
    usedToday: 0,
    effectiveLimit: 10,
    usedAnalysisToday: 0,
    effectiveAnalysisLimit: 10,
    usedUploadToday: 0,
    effectiveUploadLimit: 5,
  }];
  const scripts = [{
    id: "alpha",
    title: "后台响应式测试剧本",
    dialogueCount: 12,
    source: "upload",
    fetchedAt: "2026-07-14T00:00:00.000Z",
    hasAnnotations: false,
    maybeTruncated: false,
  }];

  const calls = new Map();
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    calls.set(pathname, (calls.get(pathname) ?? 0) + 1);
    if (pathname === abortPath) return route.abort("failed");
    if (pathname === authFailurePath && calls.get(pathname) === authFailureCall) {
      return json(route, { error: "模拟管理员会话已失效" }, 401);
    }
    if (request.method() !== "GET") {
      return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
    }
    if (pathname === failOncePath && calls.get(pathname) === 1) {
      return json(route, { error: "模拟面板存储暂时不可用" }, 500);
    }
    if (pathname === "/api/me") return json(route, { name: "UI 管理员", isAdmin: true });
    if (pathname === "/api/admin/overview") return json(route, overview);
    if (pathname === "/api/admin/settings") return json(route, settings);
    if (pathname === "/api/admin/users") return json(route, users);
    if (pathname === "/api/admin/scripts") return json(route, scripts);
    if (pathname === "/api/admin/security" || pathname === "/api/admin/audit") return json(route, []);
    return json(route, { error: `unexpected mocked API request: GET ${pathname}` }, 418);
  });
  return { calls };
}

class SnapshotDelayedStore {
  data = new Map();

  async get(key) {
    const snapshot = this.data.get(key) ?? null;
    if (key === "config:settings") await delay(8);
    return snapshot;
  }

  async put(key, value) {
    if (key === "config:settings") await delay(8);
    this.data.set(key, value);
  }

  async delete(key) {
    this.data.delete(key);
  }

  async list(prefix) {
    return [...this.data.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}

test("concurrent settings patches preserve independent fields", async () => {
  const store = new SnapshotDelayedStore();

  await Promise.all([
    saveSettings(store, { chunkSize: 24 }),
    saveSettings(store, { analysisLimit: 7 }),
  ]);

  const saved = await getSettings(store);
  expect(saved.chunkSize).toBe(24);
  expect(saved.analysisLimit).toBe(7);
});

test("concurrent assignment routes preserve every task update", async () => {
  const store = new SnapshotDelayedStore();
  await saveSettings(store, {
    providers: [{
      id: "provider",
      name: "测试供应商",
      provider: "openai",
      baseUrl: "https://example.test/v1",
      apiKey: "test-key",
      openaiFormat: "chat",
    }],
    presets: [
      { id: "model-a", name: "模型 A", providerId: "provider", model: "model-a" },
      { id: "model-b", name: "模型 B", providerId: "provider", model: "model-b" },
    ],
  });
  const user = await createUser(store, {
    name: "并发测试管理员",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: true,
  });
  if ("error" in user) throw new Error(user.error);
  const session = await createSession(store, user.slug);
  const app = createApp({ store, config: loadConfig({ DATA_DIR: "memory" }) });
  const update = (body) => app.request("/api/admin/assignments", {
    method: "PUT",
    headers: {
      authorization: `Bearer ${session}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const [annotateResponse, analysisResponse] = await Promise.all([
    update({ annotate: "model-a" }),
    update({ analysis: "model-b" }),
  ]);

  expect(annotateResponse.status).toBe(200);
  expect(analysisResponse.status).toBe(200);
  const saved = await getSettings(store);
  expect(saved.assignments.annotate).toBe("model-a");
  expect(saved.assignments.analysis).toBe("model-b");

  const clearResponse = await update({ annotate: null });
  expect(clearResponse.status).toBe(200);
  const cleared = await getSettings(store);
  expect(cleared.assignments.annotate).toBeNull();
  expect(cleared.assignments.analysis).toBe("model-b");
});

test.describe("mobile admin layout", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("keeps global tools reachable and contains wide tables", async ({ page }) => {
    await installAdminSession(page);
    await mockAdminApi(page);
    await page.goto("/admin.html");
    await expect(page.locator("#panels")).toBeVisible();

    const tools = page.locator(".nav-foot");
    await expect(tools).toBeVisible();
    await expect(page.locator("#theme-toggle")).toBeVisible();
    await expect(page.locator("#admin-section-select")).toBeVisible();
    await expect(page.getByRole("link", { name: /返回阅读器/ })).toBeVisible();
    await expect(page.getByRole("link", { name: "退出登录" })).toBeVisible();
    expect(await tools.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);

    for (const selector of ["#theme-toggle", ".nav-foot a[href='/']", "#btn-admin-logout"]) {
      const box = await page.locator(selector).boundingBox();
      expect(box?.height, selector).toBeGreaterThanOrEqual(44);
    }

    await page.locator("#admin-section-select").selectOption("users");
    await expect(page.locator('.tab-panel[data-tab="users"]')).toBeVisible();
    await page.locator("#btn-new-user").click();
    expect(await page.locator("#new-user-name").evaluate(
      (element) => parseFloat(getComputedStyle(element).fontSize),
    )).toBeGreaterThanOrEqual(16);
    await page.keyboard.press("Escape");
    await expect(page.locator("#user-dialog")).toBeHidden();

    const wrap = page.locator("#user-table").locator("xpath=..");
    const metrics = await wrap.evaluate((element) => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
      overflowX: getComputedStyle(element).overflowX,
    }));
    expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
    expect(["auto", "scroll"]).toContain(metrics.overflowX);
    expect(await wrap.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
      return element.scrollLeft;
    })).toBeGreaterThan(0);

    for (const button of await page.locator("#user-table tbody td:last-child button").all()) {
      expect(await button.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe("nowrap");
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
  });
});

test("a failed panel stays inside the authenticated admin shell and can retry", async ({ page }) => {
  await installAdminSession(page);
  const api = await mockAdminApi(page, { failOncePath: "/api/admin/scripts" });
  await page.goto("/admin.html");

  await expect(page.locator("#panels")).toBeVisible();
  expect(await page.locator("#login-gate").evaluate((element) => element.open)).toBe(false);
  await expect(page.locator("#login-gate")).toHaveAttribute("hidden", "");
  expect(await page.evaluate(() => localStorage.getItem("pia.adminSession"))).toBe("ui-admin-token");
  await expect(page.locator("#overview")).toContainText("已标注剧本");

  await page.locator('.nav-item[data-tab="scripts"]').click();
  const panel = page.locator('.tab-panel[data-tab="scripts"]');
  const alert = panel.locator('[data-panel-error="scripts"]');
  await expect(alert).toContainText("模拟面板存储暂时不可用");
  await expect(alert.getByRole("button", { name: "重试" })).toBeVisible();

  await alert.getByRole("button", { name: "重试" }).click();

  await expect(alert).toHaveCount(0);
  await expect(panel).toContainText("后台响应式测试剧本");
  expect(api.calls.get("/api/admin/scripts")).toBe(2);
  await expect(page.locator("#panels")).toBeVisible();
  expect(await page.locator("#login-gate").evaluate((element) => element.open)).toBe(false);
});

test("an expired session from /api/me clears local state before showing login", async ({ page }) => {
  await installAdminSession(page);
  const api = await mockAdminApi(page, { authFailurePath: "/api/me" });
  await page.goto("/admin.html");

  await expect(page.locator("#login-error")).toContainText("会话已失效");
  await expect(page.locator("#panels")).toBeHidden();
  expect(await page.locator("#login-gate").evaluate((element) => element.matches(":modal"))).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem("pia.adminSession"))).toBeNull();
  await expect(page.locator("#login-username")).toBeFocused();
  expect([...api.calls.keys()].filter((path) => path.startsWith("/api/admin/"))).toEqual([]);
});

test("an expired session from a panel is not rendered as a local panel error", async ({ page }) => {
  await installAdminSession(page);
  await mockAdminApi(page, { authFailurePath: "/api/admin/scripts" });
  await page.goto("/admin.html");

  await expect(page.locator("#login-error")).toContainText("会话已失效");
  await expect(page.locator("#panels")).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem("pia.adminSession"))).toBeNull();
  await expect(page.locator('[data-panel-error="scripts"]')).toHaveCount(0);
});

test("a network error from /api/me keeps the admin shell and session available", async ({ page }) => {
  await installAdminSession(page);
  await mockAdminApi(page, { abortPath: "/api/me" });
  await page.goto("/admin.html");

  await expect(page.locator("#panels")).toBeVisible();
  expect(await page.locator("#login-gate").evaluate((element) => element.open)).toBe(false);
  await expect(page.locator("#admin-who")).toHaveText("管理员身份信息暂不可用");
  await expect(page.locator("#admin-status")).toContainText("无法连接服务器");
  expect(await page.evaluate(() => localStorage.getItem("pia.adminSession"))).toBe("ui-admin-token");
});

test("a later admin request that expires the session returns to login", async ({ page }) => {
  await installAdminSession(page);
  const api = await mockAdminApi(page, {
    authFailurePath: "/api/admin/scripts",
    authFailureCall: 2,
  });
  await page.goto("/admin.html");
  await expect(page.locator("#panels")).toBeVisible();

  await page.locator('.nav-item[data-tab="scripts"]').click();
  await page.getByRole("button", { name: "刷新剧本列表" }).click();

  await expect(page.locator("#login-error")).toContainText("会话已失效");
  await expect(page.locator("#panels")).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem("pia.adminSession"))).toBeNull();
  expect(api.calls.get("/api/admin/scripts")).toBe(2);
});
