import { expect, test } from "@playwright/test";

// 书架是首页:搜索/添加同一个输入框,最近读过的在前,移出可撤销,再打开接着上次读到的位置。
const roles = ["林夏", "周野"];
const makeDoc = (id, title, count = 6) => ({
  id,
  title,
  description: "",
  source: "upload",
  roles: roles.map((name, colorIndex) => ({ name, colorIndex, lineCount: count / 2 })),
  paragraphs: Array.from({ length: count }, (_, index) => ({
    id: `${id}-${index}`, index, type: "dialogue", role: roles[index % 2],
    text: `${title} 第 ${index + 1} 句:雨停了,我们把那封信一起读完吧。`.repeat(index % 5 === 0 ? 3 : 1),
  })),
});

const byId = (...list) => Object.fromEntries(list.map((doc) => [doc.id, doc]));

async function mockShelf(page, { docs, onAdd, onUpload } = {}) {
  const state = { library: Object.values(docs).map(summary), calls: [] };
  function summary(doc) {
    return { id: doc.id, title: doc.title, source: doc.source, dialogueCount: doc.paragraphs.length };
  }
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("library-test")));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    state.calls.push(`${method} ${pathname}`);
    if (pathname === "/api/me") return route.fulfill({ json: { name: "书架测试", used: 1, limit: 10, isAdmin: false } });
    if (pathname === "/api/scripts" && method === "GET") return route.fulfill({ json: state.library });
    if (pathname === "/api/scripts" && method === "POST") {
      const body = request.postDataJSON();
      const doc = onAdd?.(body);
      if (!doc) return route.fulfill({ status: 502, json: { error: "抓取失败" } });
      docs[doc.id] = doc;
      if (!state.library.some((item) => item.id === doc.id)) state.library.unshift(summary(doc));
      return route.fulfill({ json: doc });
    }
    if (pathname === "/api/import-file" && method === "POST") {
      const doc = onUpload?.();
      docs[doc.id] = doc;
      state.library.unshift(summary(doc));
      const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      return route.fulfill({
        contentType: "text/event-stream",
        body: frame("stage", { message: "正在读取文件…" }) +
          frame("done", { id: doc.id, title: doc.title, dialogueCount: doc.paragraphs.length }),
      });
    }
    const scriptMatch = pathname.match(/^\/api\/scripts\/([^/]+)$/);
    if (scriptMatch) {
      const id = decodeURIComponent(scriptMatch[1]);
      if (method === "DELETE") {
        state.library = state.library.filter((item) => item.id !== id);
        return route.fulfill({ json: { ok: true } });
      }
      const doc = docs[id];
      if (!doc) return route.fulfill({ status: 404, json: { error: "未找到该剧本" } });
      // 打开即收入书架(撤销移出就靠它)
      if (!state.library.some((item) => item.id === id)) state.library.unshift(summary(doc));
      return route.fulfill({ json: doc });
    }
    if (pathname.startsWith("/api/annotations/")) return route.fulfill({ status: 404, json: { error: "尚未生成标注" } });
    if (pathname.startsWith("/api/analysis/")) return route.fulfill({ json: null });
    return route.fulfill({ status: 418, json: { error: `unexpected ${method} ${pathname}` } });
  });
  return state;
}

const shelfIds = (page) => page.locator("#script-list li[data-id]").evaluateAll((items) => items.map((li) => li.dataset.id));

test("one box searches the shelf or adds by 本号, and says which it will do", async ({ page }) => {
  const docs = byId(makeDoc("101", "雨停之前"), makeDoc("102", "风起长安"), makeDoc("103", "雨夜书店"));
  const state = await mockShelf(page, { docs, onAdd: ({ url }) => (url.includes("777") ? makeDoc("777", "新来的本子") : null) });
  await page.goto("/");
  await expect(page.locator("#script-list li[data-id]")).toHaveCount(3);
  await expect(page.locator("#me-status")).toHaveText("今日标注 1/10 次");

  const input = page.locator("#script-url");
  await input.fill("雨");
  expect(await shelfIds(page)).toEqual(["101", "103"]);
  await expect(page.locator("#btn-fetch")).toHaveText("打开");
  await expect(page.locator("#omni-hint")).toContainText("找到 2 个");
  await input.press("Escape");
  await expect(input).toHaveValue("");
  await expect(page.locator("#script-list li[data-id]")).toHaveCount(3);

  await input.fill("找不到的名字");
  await expect(page.locator("#btn-fetch")).toBeDisabled();
  await expect(page.locator("#script-list")).toContainText("没有匹配的剧本");

  // 已在书架的本号:直接打开,不重复抓取
  await input.fill("https://m.aipiaxi.com/article/102/detail");
  await expect(page.locator("#btn-fetch")).toHaveText("打开");
  await expect(page.locator("#omni-hint")).toContainText("已在书架");

  await input.fill("777");
  await expect(page.locator("#btn-fetch")).toHaveText("添加");
  await input.press("Enter");
  await expect(page.locator("#reader-title")).toHaveText("新来的本子");
  await expect(page).toHaveURL(/#777$/);
  expect(state.calls).toContain("POST /api/scripts");

  // 回到书架:刚读的排在最前,输入框已清空
  await page.locator("#btn-back").click();
  await expect(input).toHaveValue("");
  await expect.poll(() => shelfIds(page)).toEqual(["777", "101", "102", "103"]);
});

test("removing from the shelf is instant and can be undone", async ({ page }) => {
  const docs = byId(makeDoc("201", "甲本"), makeDoc("202", "乙本"));
  const state = await mockShelf(page, { docs });
  page.on("dialog", () => { throw new Error("移出书架不该再弹确认框"); });
  await page.goto("/");
  await page.locator('#script-list li[data-id="201"] .del').click();
  await expect(page.locator('#script-list li[data-id="201"]')).toHaveCount(0);
  await expect(page.locator("#status")).toContainText("已移出《甲本》");
  await page.locator("#status-action").click();
  await expect(page.locator('#script-list li[data-id="201"]')).toBeVisible();
  await expect(page.locator("#status")).toContainText("已放回书架");
  expect(state.calls).toContain("DELETE /api/scripts/201");
  expect(state.calls).toContain("GET /api/scripts/201");
});

test("reopening a script resumes where you stopped, and the shelf shows the progress", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  const docs = byId(makeDoc("301", "很长的本子", 120), makeDoc("302", "另一本"));
  await mockShelf(page, { docs });
  await page.goto("/");
  await page.locator("#script-list").getByText("很长的本子", { exact: true }).click();
  await expect(page.locator("#reader-title")).toHaveText("很长的本子");
  await page.locator('[data-paragraph-index="60"]').scrollIntoViewIfNeeded();
  await page.evaluate(() => window.scrollBy(0, 200));
  await page.waitForTimeout(700); // 位置节流保存
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("pia.pos.301")));
  expect(saved.p).toBeGreaterThan(20);

  await page.locator("#btn-back").click();
  await expect(page.locator('#script-list li[data-id="301"] .meta')).toContainText(`读到 ${saved.p}%`);

  await page.locator("#script-list").getByText("很长的本子", { exact: true }).click();
  await expect(page.locator("#status")).toContainText("接着上次读到的位置");
  const top = await page.evaluate((index) => {
    const bar = document.querySelector("#reader-bar").getBoundingClientRect().bottom;
    return document.querySelector(`[data-paragraph-index="${index}"]`).getBoundingClientRect().top - bar;
  }, saved.i);
  expect(Math.abs(top)).toBeLessThan(40);
  await page.locator("#status-action").click();
  await expect.poll(() => page.evaluate(() => scrollY)).toBeLessThan(5);
});

test("after choosing a role, one tap (or N) jumps to your next line", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  const docs = byId(makeDoc("401", "跳转测试", 60));
  await mockShelf(page, { docs });
  await page.goto("/#401");
  await expect(page.locator("#reader-title")).toHaveText("跳转测试");
  await expect(page.locator("#next-mine")).toBeHidden();

  await page.locator(".role-chip").nth(1).click(); // 周野:奇数句
  await expect(page.locator("#next-mine")).toBeVisible();
  const readingLine = () => page.evaluate(() => {
    const y = document.querySelector("#reader-bar").getBoundingClientRect().bottom + 12;
    const lines = [...document.querySelectorAll("#reader .dialogue.mine")];
    return lines.findIndex((el) => Math.abs(el.getBoundingClientRect().top - (y + 2)) < 30);
  });
  await page.locator("#next-mine").click();
  await expect.poll(readingLine).toBe(0);
  await page.keyboard.press("n");
  await expect.poll(readingLine).toBe(1);
  await page.keyboard.press("Shift+N");
  await expect.poll(readingLine).toBe(0);

  // 取消角色后按钮消失
  await page.locator(".role-chip").nth(1).click();
  await expect(page.locator("#next-mine")).toBeHidden();
});

test("importing a file starts from one button and opens the result", async ({ page }) => {
  const docs = byId(makeDoc("501", "原有的本子"));
  await mockShelf(page, { docs, onUpload: () => makeDoc("u-1", "导入的本子") });
  await page.goto("/");
  await expect(page.locator("#script-list li[data-id]")).toHaveCount(1);
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#btn-upload").click();
  await (await chooser).setFiles({ name: "剧本.txt", mimeType: "text/plain", buffer: Buffer.from("甲:你好\n乙:你好") });
  await expect(page.locator("#reader-title")).toHaveText("导入的本子");
  await expect(page.locator("#status")).toContainText("已导入《导入的本子》");
});
