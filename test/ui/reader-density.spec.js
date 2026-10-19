import { expect, test } from "@playwright/test";

const densityRoles = ["林夏", "周野", "旁白"];
const densityDocs = Object.fromEntries(["alpha", "beta"].map((id) => [id, {
  id,
  title: id === "alpha" ? "雨停之前" : "下一场故事",
  description: "旧友在雨夜的书店重逢。",
  source: "upload",
  roles: densityRoles.map((name, colorIndex) => ({ name, colorIndex, lineCount: 8 })),
  paragraphs: Array.from({ length: 24 }, (_, index) => ({
    id: `${id}-${index}`, index, type: "dialogue", role: densityRoles[index % densityRoles.length],
    text: `第${index + 1}句：雨停了，我们可以把那封信一起读完。`,
  })),
}]));
const densityAnalysis = {
  overview: "旧友重逢，逐渐说出彼此未能表达的心事。".repeat(16),
  characters: densityRoles.map((name) => ({ name, profile: `${name}在回忆和当下之间寻找答案。`.repeat(12) })),
  performanceTips: [],
  overallScore: 82,
  scoreComment: "人物关系清楚，情绪转折自然。",
  aiProbability: 23,
  aiReason: "角色对话保留了各自的语感。",
};

async function openDensityReader(page, { cachedAnalysis = densityAnalysis } = {}) {
  const requests = { analysisPosts: 0, unauthorized: false };
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("density-test")));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/logout") {
      requests.unauthorized = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (requests.unauthorized) return route.fulfill({ status: 401, json: { error: "请先登录" } });
    if (path === "/api/me") {
      return route.fulfill({ json: { name: "阅读测试", used: 0, limit: 10, bookmarkletImportEnabled: false } });
    }
    if (path === "/api/scripts") {
      return route.fulfill({ json: Object.values(densityDocs).map((doc) => ({
        id: doc.id, title: doc.title, source: doc.source, dialogueCount: doc.paragraphs.length,
      })) });
    }
    if (path.startsWith("/api/scripts/")) {
      return route.fulfill({ json: densityDocs[path.split("/").at(-1)] });
    }
    if (path.startsWith("/api/annotations/")) return route.fulfill({ json: { items: {}, complete: false } });
    if (path.startsWith("/api/analysis/")) {
      if (request.method() === "POST") requests.analysisPosts += 1;
      return route.fulfill({ json: cachedAnalysis });
    }
    return route.fulfill({ status: 404, json: { error: `Unexpected request: ${path}` } });
  });
  await page.goto("/#alpha");
  await expect(page.locator("#reader-title")).toHaveText(densityDocs.alpha.title);
  await expect(page.locator("#analysis-body")).not.toContainText("正在加载分析缓存");
  return requests;
}

test("phone reading starts with the script; analysis opens as a sheet without generating again", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests = await openDensityReader(page);
  const trigger = page.locator("#btn-analysis");
  await expect(trigger).toHaveAttribute("aria-controls", "analysis-panel");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#analysis-panel")).not.toBeInViewport();
  await expect(page.locator("#reader .dialogue").first()).toBeInViewport();

  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#analysis-body")).toBeInViewport();
  await expect(page.locator("#analysis-body")).toContainText(densityAnalysis.characters.at(-1).profile);
  await page.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
  expect(requests.analysisPosts).toBe(0);
});

test("resizing between phone and desktop switches between sheet and side column cleanly", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 600 });
  await openDensityReader(page);
  await expect(page.locator("#analysis-panel")).not.toBeInViewport();
  await page.locator("#btn-analysis").click();
  await expect(page.locator("#analysis-panel")).toHaveAttribute("aria-modal", "true");

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator("#analysis-panel")).toBeVisible();
  await expect(page.locator("#analysis-panel")).not.toHaveAttribute("aria-modal", "true");
  await expect(page.locator("#sheet-mask")).toBeHidden();
  expect(await page.locator("#reader-col").evaluate((element) => element.inert)).toBe(false);

  await page.setViewportSize({ width: 640, height: 600 });
  await expect(page.locator("#btn-analysis")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#sheet-mask")).toBeHidden();
  expect(await page.locator("#reader-col").evaluate((element) => element.inert)).toBe(false);
});

test("a new script and an expired session close the phone analysis sheet", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const requests = await openDensityReader(page);
  await page.locator("#btn-analysis").click();
  await expect(page.locator("#analysis-body")).toBeInViewport();
  await page.evaluate(() => { location.hash = "beta"; });
  await expect(page.locator("#reader-title")).toHaveText(densityDocs.beta.title);
  await expect(page.locator("#btn-analysis")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#sheet-mask")).toBeHidden();

  await page.locator("#btn-analysis").click();
  requests.unauthorized = true;
  await page.evaluate(() => { location.hash = "alpha"; });
  await expect(page.locator("#login-gate")).toBeVisible();
  await expect(page.locator("#analysis-panel")).toBeHidden();
  await expect(page.locator("#btn-analysis")).toHaveAttribute("aria-expanded", "false");
});

test("logging out from the shelf after reading clears the reader", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openDensityReader(page);
  await page.locator("#btn-analysis").click();
  await page.keyboard.press("Escape");
  await page.locator("#btn-back").click();
  await expect(page.locator("#library")).toBeVisible();
  page.on("dialog", (dialog) => dialog.accept());
  await page.locator("#account-btn").click();
  await page.locator("#btn-logout").click();
  await expect(page.locator("#login-gate")).toBeVisible();
  await expect(page.locator("#analysis-panel")).toBeHidden();
  await expect(page.locator("#reader-title")).toBeEmpty();
  await expect(page).not.toHaveURL(/#alpha$/);
});

test("analysis remains keyboard operable at a viewport equivalent to 200 percent zoom", async ({ page }) => {
  // A 640 px browser window at 200% zoom provides about 320 CSS pixels.
  await page.setViewportSize({ width: 320, height: 480 });
  await openDensityReader(page, { cachedAnalysis: null });
  const trigger = page.locator("#btn-analysis");
  await trigger.focus();
  await expect(trigger).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(page.locator("#analysis-heading")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#analysis-close")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator(".analysis-generate")).toBeFocused();
  await expect(page.locator(".analysis-generate")).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
});

test("default text size follows available space while a chosen size survives resizing and reload", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await openDensityReader(page);
  for (const [width, height, size] of [[1366, 768, 14], [1920, 1080, 15], [1920, 720, 14], [390, 844, 16]]) {
    await page.setViewportSize({ width, height });
    await expect(page.locator("#font-val")).toHaveText(String(size));
    await expect(page.locator("#reader")).toHaveCSS("font-size", `${size}px`);
  }
  // 字号在「Aa」显示设置里
  await page.locator("#btn-display").click();
  await page.locator("#font-inc").click();
  await expect(page.locator("#font-val")).toHaveText("17");
  await page.setViewportSize({ width: 1366, height: 768 });
  await expect(page.locator("#reader")).toHaveCSS("font-size", "17px");
  await page.reload();
  await expect(page.locator("#reader-title")).toHaveText(densityDocs.alpha.title);
  await expect(page.locator("#font-val")).toHaveText("17");
  await expect(page.locator("#reader")).toHaveCSS("font-size", "17px");
});

test("system printing includes the full analysis even when the phone sheet is closed", async ({ page }) => {
  test.setTimeout(30_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await openDensityReader(page);
  await expect(page.locator("#analysis-panel")).not.toBeInViewport();
  await page.evaluate(() => {
    const originalMatchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => query === "print"
      ? { matches: true, addEventListener() {}, removeEventListener() {} }
      : originalMatchMedia(query);
    window.print = () => { window.__densityPrintReady = true; };
  });
  await page.locator("#btn-more").click();
  await page.locator("#btn-print").click();
  await page.locator('input[data-k="analysis"]').check();
  await page.getByRole("button", { name: "系统打印", exact: true }).click();
  await page.waitForFunction(() => window.__densityPrintReady);
  await page.emulateMedia({ media: "print" });
  const printedPanel = page.locator("#pia-print-host #analysis-panel");
  await expect(printedPanel.locator("#analysis-body")).toBeVisible();
  await expect(printedPanel).toContainText(densityAnalysis.characters.at(-1).profile);
  await expect(printedPanel.locator(".analysis-title")).toBeVisible();
  await expect(printedPanel.locator("#analysis-close")).toBeHidden();
  await page.evaluate(() => dispatchEvent(new Event("afterprint")));
});
