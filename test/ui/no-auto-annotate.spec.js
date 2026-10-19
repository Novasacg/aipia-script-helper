import { expect, test } from "@playwright/test";

// 回归:打开阅读页、做与标注无关的操作时,前端绝不能自己发起 AI 标注(POST /api/annotations/:id)。
// 只有「生成/继续标注」(#btn-annotate)和「重新标注…」(#btn-reannotate)才允许发 POST;
// GET 返回 running 时只能用 GET .../stream 旁观接回。
// 所有 /api/** 都由 page.route 兜住,不会触达真实模型或外网。
const makeDoc = (id) => ({
  id,
  title: `${id} 不自动标注`,
  description: "验证打开阅读页不会自动发起 AI 标注。",
  source: "upload",
  roles: [
    { name: "甲", colorIndex: 0, lineCount: 2 },
    { name: "乙", colorIndex: 1, lineCount: 1 },
  ],
  paragraphs: [0, 1, 2].map((index) => ({
    id: `${id}-l${index}`, index, type: "dialogue", role: index === 1 ? "乙" : "甲", text: `第 ${index} 句台词。`,
  })),
});
const item = (index) => ({ performance: `演${index}`, scene: `景${index}`, subtext: `心${index}` });
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const sseBody = (...frames) => ({ status: 200, contentType: "text/event-stream", body: frames.join("") });

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** 记录页面发出的每个同源请求(含被 page.route 拦下的),形如 "POST /api/annotations/x" */
function recordRequests(page) {
  const requests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    requests.push({ method: request.method(), pathname: url.pathname, headers: request.headers() });
  });
  return requests;
}

const annotationPosts = (requests) =>
  requests.filter(({ method, pathname }) => method === "POST" && pathname.startsWith("/api/annotations"));

async function openReader(page, doc, handler) {
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("ui-test-token")));
  const requests = recordRequests(page);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === "/api/me") return route.fulfill({ json: { name: "UI 测试用户", used: 0, limit: 10 } });
    if (pathname === "/api/scripts") {
      return route.fulfill({ json: [{ id: doc.id, title: doc.title, dialogueCount: doc.paragraphs.length, source: "upload" }] });
    }
    if (pathname === `/api/scripts/${doc.id}`) return route.fulfill({ json: doc });
    if (pathname === `/api/analysis/${doc.id}`) return route.fulfill({ json: null });
    const handled = await handler(route, request, pathname);
    if (handled !== false) return;
    // 任何没预期到的请求(包括误发的 POST 标注)都不会转给服务端
    return route.fulfill({ status: 418, json: { error: `unexpected ${request.method()} ${pathname}` } });
  });
  await page.goto(`/#${doc.id}`);
  await expect(page.locator("#reader-title")).toHaveText(doc.title);
  return requests;
}

const settle = (page, ms = 0) => page.evaluate((delay) => new Promise((resolve) => setTimeout(resolve, delay)), ms);
const nextFrame = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));

/** 「Aa」显示设置面板里的 演/景/心 开关:点 label(input 是透明覆盖层),来回各切一次 */
async function flipAnnotationTypes(page) {
  await page.locator("#btn-display").click();
  await expect(page.locator("#display-panel")).toBeVisible();
  for (const type of ["performance", "scene", "subtext"]) {
    const input = page.locator(`#toggle-${type}`);
    const label = page.locator("#display-panel label").filter({ has: input });
    const initial = await input.isChecked();
    await label.click();
    await expect(input).toBeChecked({ checked: !initial });
    await label.click();
    await expect(input).toBeChecked({ checked: initial });
  }
  await page.locator("#btn-display").click();
  await expect(page.locator("#display-panel")).toBeHidden();
}

/** 「更多 › 导出 PDF…」打开导出弹窗,不导出直接关掉 */
async function openAndCloseExport(page, how) {
  await page.locator("#btn-more").click();
  await page.locator("#btn-print").click();
  const dialog = page.getByRole("dialog", { name: "导出 PDF 设置" });
  await expect(dialog).toBeVisible();
  if (how === "escape") await page.keyboard.press("Escape");
  else if (how === "x") await dialog.locator(".pia-modal-x").click();
  else await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

test("没有标注(404)时只显示「生成标注」,选角色/切演景心/开关导出/改窗口宽度都不会自动发起标注", async ({ page }) => {
  test.setTimeout(30_000);
  const doc = makeDoc("idle");
  const requests = await openReader(page, doc, async (route, request, pathname) => {
    if (pathname === `/api/annotations/${doc.id}` && request.method() === "GET") {
      return route.fulfill({ status: 404, json: { error: "尚未生成标注" } });
    }
    return false;
  });

  const annotateBtn = page.locator("#btn-annotate");
  await expect(annotateBtn).toBeVisible();
  await expect(annotateBtn).toHaveText("生成标注");
  expect(requests).toContainEqual(expect.objectContaining({ method: "GET", pathname: `/api/scripts/${doc.id}` }));
  expect(requests).toContainEqual(expect.objectContaining({ method: "GET", pathname: `/api/annotations/${doc.id}` }));
  expect(requests).toContainEqual(expect.objectContaining({ method: "GET", pathname: `/api/analysis/${doc.id}` }));

  // 选「我演」的角色,再加一个、再取消
  const chips = page.locator("#role-chips .role-chip");
  await expect(chips).toHaveCount(2);
  await chips.nth(0).click();
  await expect(chips.nth(0)).toHaveAttribute("aria-pressed", "true");
  await chips.nth(1).click();
  await expect(chips.nth(1)).toHaveAttribute("aria-pressed", "true");
  await chips.nth(1).click();
  await expect(chips.nth(1)).toHaveAttribute("aria-pressed", "false");

  // 桌面宽度 → 手机宽度 → 桌面宽度,每个宽度都切演景心、开关导出弹窗
  const closeVia = ["cancel", "escape", "x"];
  for (const [step, width] of [1280, 390, 1280].entries()) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await nextFrame(page);
    await flipAnnotationTypes(page);
    await openAndCloseExport(page, closeVia[step]);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await nextFrame(page);

  // 给可能的延迟逻辑(定时器、resize 回调)留一点时间再断言
  await settle(page, 500);
  await expect(annotateBtn).toHaveText("生成标注");
  await expect(page.locator("#reader .dialogue.has-ann")).toHaveCount(0);
  expect(annotationPosts(requests)).toEqual([]);
  // 404 时也不该去旁观接回
  expect(requests.filter(({ pathname }) => pathname === `/api/annotations/${doc.id}/stream`)).toEqual([]);
});

test("GET 标注报告后台任务进行中(running)时只用 GET …/stream 接回,从不 POST 发起生成", async ({ page }) => {
  test.setTimeout(30_000);
  const doc = makeDoc("watch");
  const [l0, l1, l2] = doc.paragraphs.map((p) => p.id);
  const startedAt = new Date().toISOString();
  const release = deferred();
  const streamRequested = deferred();
  const requests = await openReader(page, doc, async (route, request, pathname) => {
    if (pathname === `/api/annotations/${doc.id}` && request.method() === "GET") {
      // 与 src/routes/annotate.ts GET /:id 一致:{ ...annotationView 或空视图, running: runningView(job) }
      return route.fulfill({ json: {
        items: { [l0]: item(0) }, skipped: [], complete: false,
        running: { startedAt, force: false, progress: { done: 1, total: 3 }, canCancel: true },
      } });
    }
    if (pathname === `/api/annotations/${doc.id}/stream` && request.method() === "GET") {
      streamRequested.resolve();
      await release.promise;
      // 与 GET /:id/stream 一致:先 snapshot({ ...job.snapshot(), canCancel }),再转发后续事件直到 done
      return route.fulfill(sseBody(
        frame("snapshot", { startedAt, force: false, progress: { done: 2, total: 3 }, items: { [l0]: item(0), [l1]: item(1) }, canCancel: true }),
        frame("item", { type: "item", id: l2, item: item(2), done: 3, total: 3 }),
        frame("done", { fromCache: false, doc: { items: { [l0]: item(0), [l1]: item(1), [l2]: item(2) }, skipped: [], complete: true } }),
      ));
    }
    return false;
  });

  await streamRequested.promise;
  // 接回中:按钮变成「暂停」(发起人可暂停),而不是重新发起
  await expect(page.locator("#btn-annotate")).toHaveText("暂停");
  await expect(page.locator("#reader .dialogue.has-ann")).toHaveCount(1);

  // 接回进行中也改一下窗口宽度,不应触发生成
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await nextFrame(page);
  }
  expect(annotationPosts(requests)).toEqual([]);

  release.resolve();
  await expect(page.locator("#reader .dialogue.has-ann")).toHaveCount(3, { timeout: 5000 });
  await expect(page.locator("#btn-annotate")).toBeHidden();
  await expect(page.locator("#status")).not.toContainText("标注失败");

  // 有标注后桌面顶栏的 演/景/心 快捷开关出现,切一下也不能触发生成
  const quickPerf = page.locator(".bar-toggles label").filter({ has: page.locator('input[data-ann-type="performance"]') });
  await expect(quickPerf).toBeVisible();
  await quickPerf.click();
  await quickPerf.click();

  await settle(page, 500);
  const streamCalls = requests.filter(({ pathname }) => pathname === `/api/annotations/${doc.id}/stream`);
  expect(streamCalls.length).toBeGreaterThanOrEqual(1);
  for (const call of streamCalls) {
    expect(call.method).toBe("GET");
    expect(call.headers.accept).toBe("text/event-stream");
  }
  expect(annotationPosts(requests)).toEqual([]);
});
