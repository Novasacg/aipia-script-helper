import { expect, test } from "@playwright/test";

async function openAdmin(page) {
  const tasks = [
    { key: "annotate", label: "台词标注" }, { key: "analysis", label: "剧本分析" },
    { key: "moderate", label: "上传审核" }, { key: "structure", label: "上传结构化" },
  ];
  const users = Array.from({ length: 12 }, (_, index) => ({
    slug: `reader-${index}`, name: `剧社成员 ${index + 1}`, enabled: true,
    isAdmin: index === 0, dailyLimit: 10, analysisLimit: 5, uploadLimit: 5,
    usedToday: 1, usedAnalysisToday: 1, usedUploadToday: 0,
    effectiveLimit: 10, effectiveAnalysisLimit: 5, effectiveUploadLimit: 5,
  }));
  const settings = {
    providers: [], presets: [], tasks, assignments: {}, defaultPreset: null,
    moderateUploads: true, bookmarkletImportEnabled: true,
    envDefaults: {
      dailyLimit: 10, chunkSize: 40, openaiReasoningEffort: "high",
      annotationStarterChunkSize: 10, annotationFollowupChunkSize: 20,
      annotationPrefetchConcurrency: 3, uploadLimit: 5, analysisLimit: 5,
    },
  };
  const responses = {
    "/api/me": { name: "密度检查管理员", isAdmin: true },
    "/api/admin/settings": settings,
    "/api/admin/users": users,
    "/api/admin/overview": {
      scriptCount: 128, annotationCount: 96, analysisCount: 72,
      userCount: users.length, providerCount: 2, presetCount: 4,
      models: tasks.map((task) => ({
        ...task, preset: "日常模型", model: "gpt-5.5", provider: "openai",
        openaiFormat: "responses", configured: true,
      })),
      todayUsage: users.map((user) => ({
        ...user, annotate: { used: 1, limit: 10 }, analyze: { used: 1, limit: 5 },
        upload: { used: 0, limit: 5 },
      })),
    },
    "/api/admin/scripts": [], "/api/admin/security": [], "/api/admin/audit": [],
  };
  await page.addInitScript(() => localStorage.setItem("pia.adminSession", "density-fixture"));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const body = responses[new URL(request.url()).pathname];
    await route.fulfill({
      status: request.method() === "GET" && body !== undefined ? 200 : 418,
      contentType: "application/json", body: JSON.stringify(body ?? { error: "Unexpected request" }),
    });
  });
  await page.goto("/admin.html");
  await expect(page.locator("#overview-models tbody tr")).toHaveCount(4);
}

async function expectNoPageOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 1366, height: 768 },
  { width: 1920, height: 1080 },
]) {
  test(`desktop ${viewport.width}×${viewport.height} shows overview and working rows without scrolling`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openAdmin(page);

    // The overview should show all task assignments and the start of today's usage in one screen.
    await expect(page.locator("#overview .stat")).toHaveCount(5);
    await expect(page.locator("#overview-models tbody tr").last()).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#usage-table tbody tr").first()).toBeInViewport({ ratio: 1 });
    await expect(page.locator("#btn-admin-logout")).toBeInViewport({ ratio: 1 });
    await expectNoPageOverflow(page);

    await page.locator('.nav-item[data-tab="users"]').click();
    await expect(page.locator("#user-table tbody tr")).toHaveCount(12);
    // A useful slice of the roster remains visible while account creation stays out of the list.
    // The wide roster scrolls horizontally; measure its vertical reading budget separately.
    const sixthRow = await page.locator("#user-table tbody tr").nth(5).boundingBox();
    expect(sixthRow.y).toBeGreaterThanOrEqual(0);
    expect(sixthRow.y + sixthRow.height).toBeLessThanOrEqual(viewport.height);
    await expect(page.locator("#btn-new-user")).toBeInViewport({ ratio: 1 });
    await page.locator("#btn-new-user").click();
    await expect(page.locator("#user-dialog")).toBeVisible();
    await page.locator("#new-user-name").fill("密度检查");
    await expect(page.locator("#new-user-name")).toHaveValue("密度检查");
    await expectNoPageOverflow(page);
  });
}

test("short desktop windows keep the whole navigation reachable without covering content", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  await openAdmin(page);
  const nav = page.locator("#admin-nav");
  expect(await nav.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);

  // Scrolling the navigation must reach the bottom tools without also moving the document.
  await page.locator("#btn-admin-logout").scrollIntoViewIfNeeded();
  await expect(page.locator("#btn-admin-logout")).toBeInViewport({ ratio: 1 });
  expect(await nav.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(() => scrollY)).toBe(0);
  await page.locator("#theme-toggle").click({ trial: true });

  await page.locator('.nav-item[data-tab="users"]').click();
  await expect(page.locator('.tab-panel[data-tab="users"]')).toBeVisible();
  await page.locator('.nav-item[data-tab="overview"]').click();
  await expect(page.locator('.tab-panel[data-tab="overview"]')).toBeVisible();
  await expectNoPageOverflow(page);
});

test.describe("mobile density", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("compact top tools leave reading space while keeping controls touchable", async ({ page }) => {
    await openAdmin(page);
    const navBox = await page.locator("#admin-nav").boundingBox();
    // The persistent navigation should leave at least 88% of a phone screen for the page.
    expect(navBox.height).toBeLessThanOrEqual(844 * 0.12);
    for (const selector of ["#admin-section-select", "#theme-toggle", ".nav-foot a[href='/']", "#btn-admin-logout"]) {
      const control = page.locator(selector);
      await expect(control).toBeInViewport({ ratio: 1 });
      expect((await control.boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    await expect(page.locator("#overview .stat").last()).toBeInViewport({ ratio: 1 });
    await expectNoPageOverflow(page);

    await page.locator("#admin-section-select").selectOption("users");
    await page.locator("#btn-new-user").click();
    for (const selector of ["#new-user-name", "#new-user-pass", "#new-user-limit"]) {
      const input = page.locator(selector);
      expect((await input.boundingBox()).height).toBeGreaterThanOrEqual(44);
      expect(await input.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    }
    await page.locator("#btn-add-user").click({ trial: true });
    expect((await page.locator("#btn-add-user").boundingBox()).height).toBeGreaterThanOrEqual(44);
    await expectNoPageOverflow(page);
    await page.keyboard.press("Escape");
    await expect(page.locator("#btn-new-user")).toBeFocused();

    // Wide data remains confined to its scrollable table instead of widening the entire page.
    const tableWrap = page.locator("#user-table").locator("..");
    expect(await tableWrap.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
      return element.scrollLeft;
    })).toBeGreaterThan(0);
    await expect(page.locator("#admin-section-select")).toBeInViewport({ ratio: 1 });
  });
});
