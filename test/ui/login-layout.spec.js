import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

// 访客登录页:宽屏介绍在左、登录卡在右;手机单栏，登录表单在最上面;介绍里的标注预览只是装饰
async function open(page, theme = "light", path = "/") {
  await page.addInitScript((t) => localStorage.setItem("pia.theme", t), theme);
  await page.route("**/api/**", (route) => route.fulfill({ status: 401, json: { error: "未登录" } }));
  await page.goto(path);
  await expect(page.locator("#login-gate")).toBeVisible();
  await expect(page.locator("#login-username")).toBeVisible();
}
const rect = (loc) => loc.evaluate((e) => e.getBoundingClientRect().toJSON());

async function commonChecks(page) {
  // 登录门里能聚焦的只有两个输入框和登录按钮，装饰预览对读屏隐藏
  const focusables = await page.locator("#login-gate").evaluate((gate) =>
    [...gate.querySelectorAll("a[href], button, input, select, textarea, [tabindex]")].map((e) => e.id));
  expect(focusables).toEqual(["login-username", "login-password", "login-submit"]);
  await expect(page.locator(".login-preview")).toHaveAttribute("aria-hidden", "true");
  // 示例卡片和「我的角色」卡片同款柔影:多层阴影，没有内高光
  for (const sel of [".login-preview", ".lp-mine"]) {
    const shadow = await page.locator(sel).evaluate((e) => getComputedStyle(e).boxShadow);
    expect(shadow).not.toMatch(/inset/);
    expect(shadow.split(/,(?![^(]*\))/).length).toBeGreaterThanOrEqual(3);
  }
  for (const id of ["#login-username", "#login-password", "#login-submit"]) {
    const box = await page.locator(id).boundingBox();
    const r = parseFloat(await page.locator(id).evaluate((e) => getComputedStyle(e).borderTopLeftRadius));
    expect(r).toBeGreaterThanOrEqual(box.height / 2); // 胶囊形
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const axe = await new AxeBuilder({ page }).include("#login-gate").analyze();
  expect(axe.violations).toEqual([]);
}

for (const theme of ["light", "dark"]) {
  test(`desktop login page: intro left, login card right (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, theme);
    const card = await rect(page.locator(".login-card"));
    const intro = await rect(page.locator(".login-intro"));
    expect(intro.right).toBeLessThanOrEqual(card.left);
    expect(card.top).toBeGreaterThanOrEqual(0);
    expect(card.bottom).toBeLessThanOrEqual(800);
    await expect(page.locator(".login-features li")).toHaveCount(4);
    await commonChecks(page);
  });
}

test.describe("touch phones", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("mobile login page: form first and within the first screen, intro below", async ({ page }) => {
    await open(page);
    const card = await rect(page.locator(".login-card"));
    const intro = await rect(page.locator(".login-intro"));
    expect(card.bottom).toBeLessThanOrEqual(intro.top);
    await expect(page.locator("#login-submit")).toBeInViewport({ ratio: 1 });
    for (const id of ["#login-username", "#login-password", "#login-submit"]) {
      expect((await page.locator(id).boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    await commonChecks(page);
  });
});

test("admin login keeps its plain card (no visitor intro) with the same pill inputs", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, "light", "/admin.html");
  await expect(page.locator("#login-gate .login-intro")).toHaveCount(0);
  const box = await page.locator("#login-username").boundingBox();
  const r = parseFloat(await page.locator("#login-username").evaluate((e) => getComputedStyle(e).borderTopLeftRadius));
  expect(r).toBeGreaterThanOrEqual(box.height / 2);
});
