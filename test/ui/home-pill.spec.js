import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

// 书架首页的输入条和「添加」按钮都是胶囊形;按钮嵌在条内，上下右间距一致(两条圆弧同心)
async function mock(page, theme) {
  await page.addInitScript((t) => {
    localStorage.setItem("pia.token", JSON.stringify("pill-test"));
    localStorage.setItem("pia.theme", t);
  }, theme);
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/me") return route.fulfill({ json: { name: "胶囊测试", used: 0, limit: 10 } });
    if (pathname === "/api/scripts") return route.fulfill({ json: [] });
    if (pathname === "/api/tags/vocabulary") return route.fulfill({ json: { eras: [], subEras: [], genres: [], maxGenres: 3 } });
    return route.fulfill({ status: 404, json: { error: pathname } });
  });
  await page.goto("/");
  await expect(page.locator(".omni")).toBeVisible();
}

async function geometry(page) {
  return page.evaluate(() => {
    const bar = document.querySelector(".omni");
    const btn = document.getElementById("btn-fetch");
    const b = bar.getBoundingClientRect();
    const k = btn.getBoundingClientRect();
    const border = parseFloat(getComputedStyle(bar).borderTopWidth);
    return {
      barH: b.height, barR: parseFloat(getComputedStyle(bar).borderTopLeftRadius),
      btnH: k.height, btnR: parseFloat(getComputedStyle(btn).borderTopLeftRadius),
      top: k.top - b.top - border, bottom: b.bottom - k.bottom - border, right: b.right - k.right - border,
      iconLeft: document.querySelector(".omni-icon").getBoundingClientRect().left - b.left,
      // 透明点按区:按钮可见边缘外 4px 仍然点得到按钮
      hitAbove: document.elementFromPoint(k.left + k.width / 2, k.top - 4) === btn,
      hitBelow: document.elementFromPoint(k.left + k.width / 2, k.bottom + 4) === btn,
    };
  });
}

function expectConcentric(g, barH, { inset, btnH }) {
  expect(g.barH).toBe(barH); // 高度不变，不引起版面位移
  expect(g.barR).toBeGreaterThanOrEqual(g.barH / 2);
  expect(g.btnR).toBeGreaterThanOrEqual(g.btnH / 2);
  expect(Math.abs(g.top - g.bottom)).toBeLessThanOrEqual(1);
  expect(Math.abs(g.right - g.top)).toBeLessThanOrEqual(1);
  expect(g.iconLeft).toBeGreaterThanOrEqual(18); // 图标不贴着左侧圆弧
  expect(g.btnH).toBe(btnH);
  expect(g.top).toBeCloseTo(inset, 0);
}

for (const theme of ["light", "dark"]) {
  test(`desktop omni bar and 添加 button are concentric pills (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await mock(page, theme);
    expectConcentric(await geometry(page), 56, { inset: 8, btnH: 38 });
    await page.locator("#script-url").focus();
    await expect(page.locator(".omni")).toHaveCSS("box-shadow", /0px 0px 0px 4px/); // 聚焦光圈跟着胶囊走
    const axe = await new AxeBuilder({ page }).include(".omni").analyze();
    expect(axe.violations).toEqual([]);
  });
}

test.describe("touch phones", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("mobile omni bar keeps 52px height with a small 36px pill and a ≥44px invisible hit area", async ({ page }) => {
    await mock(page, "light");
    const g = await geometry(page);
    expectConcentric(g, 52, { inset: 7, btnH: 36 });
    expect(g.hitAbove).toBe(true);
    expect(g.hitBelow).toBe(true);
    await page.locator("#btn-fetch").evaluate((e) => {
      const r = e.getBoundingClientRect();
      window.__hit = [r.top - 4.5, r.bottom + 4.5].map((y) => document.elementFromPoint(r.left + r.width / 2, y) === e);
    });
    expect(await page.evaluate(() => window.__hit)).toEqual([true, true]); // 可见 36px,触控区上下各外扩到约 46px
  });
});
