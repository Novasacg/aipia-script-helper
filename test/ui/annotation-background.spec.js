import { expect, test } from "@playwright/test";

// 标注是服务端后台任务:刷新后自动接回进度、只有发起人能暂停、断线后自动重连。
const doc = {
  id: "bg",
  title: "后台标注本",
  description: "",
  source: "upload",
  roles: [{ name: "甲", colorIndex: 0, lineCount: 3 }],
  paragraphs: [0, 1, 2].map((index) => ({ id: `l${index}`, index, type: "dialogue", role: "甲", text: `第 ${index} 句台词。` })),
};
const item = (index) => ({ performance: `演${index}`, scene: `景${index}`, subtext: `心${index}` });
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const sseBody = (...frames) => ({ status: 200, contentType: "text/event-stream", body: frames.join("") });
const allItems = { l0: item(0), l1: item(1), l2: item(2) };
const done = frame("done", { fromCache: false, doc: { items: allItems, skipped: [], complete: true } });

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function openReader(page, handler) {
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("ui-test-token")));
  const calls = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    calls.push(`${request.method()} ${pathname}`);
    if (pathname === "/api/me") return route.fulfill({ json: { name: "UI 测试用户", used: 0, limit: 10 } });
    if (pathname === "/api/scripts") return route.fulfill({ json: [{ id: "bg", title: doc.title, dialogueCount: 3, source: "upload" }] });
    if (pathname === "/api/scripts/bg") return route.fulfill({ json: doc });
    if (pathname === "/api/analysis/bg") return route.fulfill({ json: null });
    const handled = await handler(route, request, pathname);
    if (handled !== false) return;
    return route.fulfill({ status: 418, json: { error: `unexpected ${request.method()} ${pathname}` } });
  });
  await page.goto("/#bg");
  await expect(page.locator("#reader-title")).toHaveText(doc.title);
  return calls;
}

test("刷新后自动接回进行中的后台标注,不重新发起生成", async ({ page }) => {
  const calls = await openReader(page, async (route, request, pathname) => {
    if (pathname === "/api/annotations/bg" && request.method() === "GET") {
      return route.fulfill({ json: {
        items: { l0: item(0) }, skipped: [], complete: false,
        running: { startedAt: new Date().toISOString(), force: false, progress: { done: 1, total: 3 }, canCancel: true },
      } });
    }
    if (pathname === "/api/annotations/bg/stream") {
      return route.fulfill(sseBody(
        frame("snapshot", { items: { l0: item(0), l1: item(1) }, progress: { done: 2, total: 3 }, force: false, canCancel: true }),
        frame("item", { type: "item", id: "l2", item: item(2), done: 3, total: 3 }),
        done,
      ));
    }
    return false;
  });

  await expect(page.locator("#reader .dialogue.has-ann")).toHaveCount(3);
  await expect(page.locator("#btn-annotate")).toBeHidden();
  await expect(page.locator("#btn-reannotate")).toBeEnabled();
  await expect(page.locator("#ann-meter")).toBeHidden();
  expect(calls).toContain("GET /api/annotations/bg/stream");
  expect(calls.filter((call) => call === "POST /api/annotations/bg")).toHaveLength(0);
});

test("点暂停会请服务端停下,已标部分保留并可继续", async ({ page }) => {
  const cancelled = deferred();
  const calls = await openReader(page, async (route, request, pathname) => {
    if (pathname === "/api/annotations/bg" && request.method() === "GET") {
      return route.fulfill({ status: 404, json: { error: "尚未生成标注" } });
    }
    if (pathname === "/api/annotations/bg" && request.method() === "POST") {
      await cancelled.promise;
      return route.fulfill(sseBody(
        frame("item", { type: "item", id: "l0", item: item(0), done: 1, total: 3 }),
        frame("cancelled", { message: "已暂停,可随时继续标注", saved: true, refunded: false }),
      ));
    }
    if (pathname === "/api/annotations/bg/cancel") {
      cancelled.resolve();
      return route.fulfill({ json: { ok: true } });
    }
    return false;
  });

  await page.locator("#btn-annotate").click();
  await expect(page.locator("#btn-annotate")).toHaveText("暂停");
  await expect(page.locator("#ann-meter")).toBeVisible();
  await page.locator("#btn-annotate").click();
  await expect(page.locator("#btn-annotate")).toHaveText("继续标注");
  await expect(page.locator("#ann-progress")).toContainText("已暂停");
  await expect(page.locator("#reader .dialogue.has-ann")).toHaveCount(1);
  expect(calls).toContain("POST /api/annotations/bg/cancel");
});

test("别人发起的标注只能旁观,不能暂停", async ({ page }) => {
  const release = deferred();
  await openReader(page, async (route, request, pathname) => {
    if (pathname === "/api/annotations/bg" && request.method() === "GET") {
      return route.fulfill({ json: {
        items: {}, skipped: [], complete: false,
        running: { startedAt: new Date().toISOString(), force: false, progress: null, canCancel: false },
      } });
    }
    if (pathname === "/api/annotations/bg/stream") {
      await release.promise;
      return route.fulfill(sseBody(frame("snapshot", { items: {}, progress: null, force: false, canCancel: false }), done));
    }
    return false;
  });

  await expect(page.locator("#btn-annotate")).toHaveText("他人标注中");
  await expect(page.locator("#btn-annotate")).toBeDisabled();
  release.resolve();
  await expect(page.locator("#reader .dialogue.has-ann")).toHaveCount(3);
});

test("连接意外断开时自动重新接回,不当成标注失败", async ({ page }) => {
  const calls = await openReader(page, async (route, request, pathname) => {
    if (pathname === "/api/annotations/bg" && request.method() === "GET") {
      return route.fulfill({ status: 404, json: { error: "尚未生成标注" } });
    }
    if (pathname === "/api/annotations/bg" && request.method() === "POST") {
      // 只来了一条就断了(没有 done/error/cancelled)
      return route.fulfill(sseBody(frame("item", { type: "item", id: "l0", item: item(0), done: 1, total: 3 })));
    }
    if (pathname === "/api/annotations/bg/stream") {
      return route.fulfill(sseBody(frame("snapshot", { items: { l0: item(0), l1: item(1) }, progress: { done: 2, total: 3 }, force: false, canCancel: true }), done));
    }
    return false;
  });

  await page.locator("#btn-annotate").click();
  await expect(page.locator("#reader .dialogue.has-ann")).toHaveCount(3, { timeout: 5000 });
  await expect(page.locator("#status")).not.toContainText("标注失败");
  expect(calls).toContain("GET /api/annotations/bg/stream");
  expect(calls.filter((call) => call === "POST /api/annotations/bg")).toHaveLength(1);
});

test.describe("手机顶栏", () => {
  test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });
  test("标注进行中:返回、暂停、分析、显示、更多同一行,进度用顶栏下沿的进度条表示", async ({ page }) => {
    await openReader(page, async (route, request, pathname) => {
      if (pathname === "/api/annotations/bg" && request.method() === "GET") {
        return route.fulfill({ json: {
          items: {}, skipped: [], complete: false,
          running: { startedAt: new Date().toISOString(), force: false, progress: { done: 1, total: 3 }, canCancel: true },
        } });
      }
      if (pathname === "/api/annotations/bg/stream") return; // 挂起,保持进行中
      return false;
    });
    await expect(page.locator("#btn-annotate")).toHaveText("暂停");
    const rows = await page.evaluate(() => {
      const mid = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return Math.round(r.top + r.height / 2); };
      return [mid("#btn-back"), mid("#btn-annotate"), mid("#btn-analysis"), mid("#btn-display"), mid("#btn-more")];
    });
    expect(new Set(rows).size).toBe(1);
    await expect(page.locator("#ann-meter")).toBeVisible();
    const meterRatio = () => page.locator("#ann-meter i").evaluate((el) => el.getBoundingClientRect().width / el.parentElement.getBoundingClientRect().width);
    await expect.poll(meterRatio).toBeGreaterThan(0.3);
    expect(await meterRatio()).toBeLessThan(0.4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
  });
});
