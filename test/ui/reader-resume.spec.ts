/// <reference lib="dom" />

import { expect, test, type Page } from "@playwright/test";

const id = "965001";
const saved = { i: 180, p: 50 };

async function openWithPendingAnnotations(page: Page, entry: "direct" | "shelf" = "direct") {
  const paragraphs = Array.from({ length: 360 }, (_, index) => ({
    id: "p" + index,
    index,
    type: "dialogue",
    role: "甲",
    text: `第 ${index} 句，路灯还亮着。`,
  }));
  const doc = {
    id,
    title: "等待标注",
    source: "upload",
    readPos: saved,
    roles: [{ name: "甲", colorIndex: 0, lineCount: paragraphs.length }],
    paragraphs,
  };
  const writes: { i: number; p: number }[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("test-reader")));
  await page.route("**/api/me", (route) => route.fulfill({ json: { name: "甲", slug: "test" } }));
  await page.route("**/api/tags/vocabulary", (route) =>
    route.fulfill({ json: { eras: [], genres: [] } }),
  );
  await page.route("**/api/scripts", (route) =>
    route.fulfill({ json: [{ id, title: doc.title, source: doc.source, readPos: saved }] }),
  );
  await page.route(`**/api/scripts/${id}`, (route) => route.fulfill({ json: doc }));
  await page.route(`**/api/scripts/${id}/progress`, (route) => {
    const { i, p } = route.request().postDataJSON();
    writes.push({ i, p });
    return route.fulfill({ json: { ok: true, readPos: { i, p } } });
  });
  await page.route(`**/api/annotations/${id}`, async (route) => {
    await held;
    const items = Object.fromEntries(
      paragraphs.map((p) => [
        p.id,
        { performance: "轻声 · 拉长最后一个字", scene: "夜晚", subtext: "你别走" },
      ]),
    );
    await route.fulfill({ json: { items, complete: true } });
  });
  await page.route(`**/api/analysis/${id}`, async (route) => {
    await held;
    await route.fulfill({ status: 404, json: {} });
  });
  if (entry === "shelf") {
    await page.goto("/");
    await page.locator("#script-list a.grow").first().click();
  } else {
    await page.goto(`/#${id}`);
  }
  await expect(page.locator("#reader .dialogue")).toHaveCount(paragraphs.length);
  return { writes, release };
}

async function expectAligned(page: Page) {
  await expect
    .poll(() =>
      page
        .locator(`#reader [data-paragraph-index="${saved.i}"]`)
        .evaluate((el) =>
          Math.abs(
            el.getBoundingClientRect().top - parseFloat(getComputedStyle(el).scrollMarginTop),
          ),
        ),
    )
    .toBeLessThan(4);
}

test("直达剧本不等标注和分析就续读，迟到的标注不会改变阅读段落或写回进度", async ({ page }) => {
  const { writes, release } = await openWithPendingAnnotations(page);
  try {
    await expect(page.locator("#status-text")).toContainText("接着上次");
    await expectAligned(page);
    await expect(page.locator("#reader .ann-bar")).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.locator("#reader .ann-bar")).toHaveCount(360);
  // 等过布局校正和 500ms 的进度保存防抖，检查最终位置和多余写请求。
  await page.waitForTimeout(900);
  await expectAligned(page);
  expect(writes).toEqual([]);
});

test("浏览器缺少 AbortSignal.any 时仍能加载剧本标注", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(AbortSignal, "any", { value: undefined });
  });
  const { release } = await openWithPendingAnnotations(page, "shelf");
  release();
  await expect(page.locator("#reader .ann-bar")).toHaveCount(360);
});

test("用户已从头读时，迟到的标注不会再次跳回原段落", async ({ page }) => {
  const { writes, release } = await openWithPendingAnnotations(page);
  try {
    await page.getByRole("button", { name: "从头读" }).click({ timeout: 4000 });
    await expect.poll(() => writes).toEqual([{ i: 0, p: 0 }]);
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  } finally {
    release();
  }
  await expect(page.locator("#reader .ann-bar")).toHaveCount(360);
  await page.waitForTimeout(900);
  expect(await page.evaluate(() => scrollY)).toBe(0);
  expect(writes).toEqual([{ i: 0, p: 0 }]);
});

test("上次保存失败后重进并在续读前立即返回，只补发原未确认进度而不覆盖为第 0 段", async ({
  page,
}) => {
  const paragraphs = Array.from({ length: 360 }, (_, index) => ({
    id: "p" + index,
    index,
    type: "dialogue",
    role: "甲",
    text: `第 ${index} 句，夜色沉沉。`,
  }));
  const doc = {
    id: "965002",
    title: "断网补发",
    source: "upload",
    roles: [{ name: "甲", colorIndex: 0, lineCount: paragraphs.length }],
    paragraphs,
  };
  const writes: { i: number; p: number; clientSeq: number }[] = [];
  let failProgress = true;
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("test-reader")));
  await page.route("**/api/me", (route) => route.fulfill({ json: { name: "甲", slug: "test" } }));
  await page.route("**/api/tags/vocabulary", (route) =>
    route.fulfill({ json: { eras: [], genres: [] } }),
  );
  await page.route("**/api/scripts", (route) =>
    route.fulfill({ json: [{ id: doc.id, title: doc.title, source: doc.source }] }),
  );
  await page.route(`**/api/scripts/${doc.id}`, (route) => route.fulfill({ json: doc }));
  await page.route(`**/api/annotations/${doc.id}`, (route) =>
    route.fulfill({ json: { items: {}, complete: false } }),
  );
  await page.route(`**/api/analysis/${doc.id}`, (route) =>
    route.fulfill({ status: 404, json: {} }),
  );
  await page.route(`**/api/scripts/${doc.id}/progress`, (route) => {
    const body = route.request().postDataJSON();
    writes.push(body);
    if (failProgress) return route.abort("internetdisconnected");
    return route.fulfill({ json: { ok: true, readPos: { i: body.i, p: body.p } } });
  });

  await page.goto("/");
  await page.locator(`#script-list li[data-id="${doc.id}"] a.grow`).click();
  await expect(page.locator("#reader .dialogue")).toHaveCount(paragraphs.length);

  // 滚动到第 180 句，让首笔进度保存和返回书架时的 keepalive 均断网失败
  const firstFail = page.waitForEvent("requestfailed", (req) =>
    req.url().endsWith(`/api/scripts/${doc.id}/progress`),
  );
  await page
    .locator('#reader [data-paragraph-index="180"]')
    .evaluate((el) => el.scrollIntoView({ block: "start" }));
  await firstFail;
  expect(writes[0]!.i).toBeGreaterThan(150);

  const leaveFail = page.waitForEvent("requestfailed", (req) =>
    req.url().endsWith(`/api/scripts/${doc.id}/progress`),
  );
  await page.locator("#btn-back").click();
  await leaveFail;
  await expect(page.locator(`#script-list li[data-id="${doc.id}"]`)).toBeVisible();
  const lastFailed = writes.at(-1)!;
  expect(lastFailed.i).toBeGreaterThan(150);

  // 恢复网络，再次进入剧本后立刻点返回（不滚动，不等续读稳定）
  failProgress = false;
  const retrySaved = page.waitForResponse(
    (res) => res.url().endsWith(`/api/scripts/${doc.id}/progress`) && res.ok(),
  );
  await page.locator(`#script-list li[data-id="${doc.id}"] a.grow`).click();
  await expect(page.locator("#reader .dialogue")).toHaveCount(paragraphs.length);
  await page.locator("#btn-back").click();
  const savedRes = await (await retrySaved).json();

  expect(savedRes.readPos.i).toBe(lastFailed.i);
  expect(savedRes.readPos.p).toBe(lastFailed.p);
  expect(writes.at(-1)!.clientSeq).toBe(lastFailed.clientSeq);
  expect(writes.every((w) => w.i > 150)).toBe(true);
});
