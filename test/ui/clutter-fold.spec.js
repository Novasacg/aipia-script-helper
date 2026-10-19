import { expect, test } from "@playwright/test";

// 制作信息(编剧/CV 名单、版权、招募群)收进一行安静的「制作信息 · N 段」,点开看原文;导出默认不带

const credits = ["原著：某某", "编剧：甲", "后期：丙", "CV：小A、小B"];
const paragraphs = [
  { id: "t", index: 0, type: "prelude", text: "《长夜》" },
  ...credits.map((text, i) => ({ id: `c${i}`, index: i + 1, type: "narration", text })),
  { id: "b", index: 5, type: "boundary", text: "" },
  { id: "cr", index: 6, type: "emphasis", text: "未经授权禁止转载" },
  { id: "tip", index: 7, type: "narration", text: "演绎提示：回忆部分加混响" },
  { id: "l0", index: 8, type: "dialogue", role: "林", text: "你来了。" },
  { id: "l1", index: 9, type: "dialogue", role: "沈", text: "嗯，来了。" },
  { id: "q", index: 10, type: "announce", text: "QQ群号：123456789" },
];
const doc = { id: "6757", title: "长夜", description: "", source: "upload",
  roles: [{ name: "林", colorIndex: 0, lineCount: 1 }, { name: "沈", colorIndex: 1, lineCount: 1 }], paragraphs,
  clutter: { source: "ai", ranges: [{ start: 1, end: 6 }, { start: 10, end: 10 }] } };

async function setup(page) {
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("clutter")));
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/me") return route.fulfill({ json: { name: "测试", used: 0, limit: 10 } });
    if (pathname === "/api/scripts") return route.fulfill({ json: [{ id: "6757", title: doc.title, source: "upload", dialogueCount: 2 }] });
    if (pathname === "/api/scripts/6757") return route.fulfill({ json: doc });
    if (pathname === "/api/annotations/6757") return route.fulfill({ json: { items: {}, skipped: [], complete: true } });
    if (pathname.startsWith("/api/analysis/")) return route.fulfill({ json: null });
    if (pathname === "/api/tags/vocabulary") return route.fulfill({ json: { eras: [], subEras: [], genres: [], maxGenres: 3 } });
    return route.fulfill({ status: 418, json: { error: pathname } });
  });
  await page.goto("/#6757");
  await expect(page.locator("#reader-title")).toHaveText(doc.title);
}

test("制作信息默认折叠成一行，点开显示原文，无悬停反馈", async ({ page }) => {
  await setup(page);
  const folds = page.locator("#reader > details.clutter-fold");
  await expect(folds).toHaveCount(2);
  const summary = folds.first().locator("summary");
  await expect(summary).toHaveText("制作信息 · 5 段");
  await expect(folds.nth(1).locator("summary")).toHaveText("制作信息 · 1 段");
  await expect(page.getByText("编剧：甲")).toBeHidden();
  // 标题、演绎提示和台词不折叠
  await expect(page.locator("#reader > .prelude")).toBeVisible();
  await expect(page.getByText("演绎提示：回忆部分加混响")).toBeVisible();
  await expect(page.locator('#reader > .line-block [data-pid="l0"]')).toBeVisible();
  const before = await summary.evaluate((e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.color, s.cursor, s.boxShadow]; });
  await summary.hover();
  const after = await summary.evaluate((e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.color, s.cursor, s.boxShadow]; });
  expect(after).toEqual(before);
  expect(await summary.evaluate((e) => getComputedStyle(e, "::marker").content)).not.toMatch(/▶|▸|disclosure/);
  await summary.click();
  await expect(page.getByText("编剧：甲")).toBeVisible();
  // 段落编号原样保留，证据跳转仍能找到
  await expect(page.locator('#reader [data-paragraph-index="2"]')).toHaveText("编剧：甲");
  await summary.press("Enter");
  await expect(page.getByText("编剧：甲")).toBeHidden();
});

test("系统打印默认不带制作信息(勾选框只在有折叠时出现)", async ({ page }) => {
  await setup(page);
  await page.evaluate(() => {
    const matchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => query === "print" ? { matches: true, addEventListener() {}, removeEventListener() {} } : matchMedia(query);
    window.print = () => { window.__printRequested = true; };
  });
  await page.locator("#btn-more").click();
  await page.locator("#btn-print").click();
  const box = page.locator('input[data-k="credits"]');
  await expect(box).toBeVisible();
  await expect(box).not.toBeChecked();
  await page.getByRole("button", { name: /^系统打印/ }).click();
  await page.waitForFunction(() => window.__printRequested);
  const host = page.locator("#pia-print-host #reader");
  await expect(host).toContainText("你来了");
  await expect(host).not.toContainText("编剧：甲");
  await expect(host).not.toContainText("QQ群号");
  await expect(host.locator(".clutter-fold")).toHaveCount(0);
});
