import { expect, test } from "@playwright/test";

const doc = {
  id: "alpha",
  title: "分享与键盘回归剧本",
  description: "两位角色用于验证连续键盘选择。",
  source: "upload",
  roles: [
    { name: "甲", colorIndex: 0, lineCount: 1 },
    { name: "乙", colorIndex: 1, lineCount: 1 },
  ],
  paragraphs: [
    { id: "alpha-1", index: 0, type: "dialogue", role: "甲", text: "第一句台词。" },
    { id: "alpha-2", index: 1, type: "dialogue", role: "乙", text: "第二句台词。" },
  ],
};
const library = [{ id: doc.id, title: doc.title, source: doc.source, dialogueCount: 2 }];
const me = { name: "回归测试用户", used: 0, limit: 10, bookmarkletImportEnabled: false };

const json = (route, value, status = 200) => route.fulfill({
  status,
  contentType: "application/json",
  body: JSON.stringify(value),
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function installSession(page) {
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("review-session")));
}

function commonRoute(route) {
  const path = new URL(route.request().url()).pathname;
  if (path === "/api/me") return json(route, me);
  if (path === "/api/scripts") return json(route, library);
  if (path === "/api/scripts/alpha") return json(route, doc);
  if (path === "/api/annotations/alpha") return json(route, { items: {}, complete: false });
  if (path === "/api/analysis/alpha") return json(route, null);
  return json(route, { error: `Unexpected API request: ${path}` }, 418);
}

// Allow a released response to reach the renderer before checking that it was ignored.
async function renderResponses(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test("a shared script survives the login gate and opens after login", async ({ page }) => {
  let scriptRequestsBeforeLogin = 0;
  let loggedIn = false;
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/login") {
      loggedIn = true;
      return json(route, { token: "review-session", name: me.name, isAdmin: false });
    }
    if (!loggedIn) {
      if (path.startsWith("/api/scripts/")) scriptRequestsBeforeLogin += 1;
      return json(route, { error: "请先登录" }, 401);
    }
    return commonRoute(route);
  });

  await page.goto("/#alpha");
  // 新访客没有令牌:只显示登录表单,不误报"登录已失效"
  await expect(page.locator("#login-gate")).toBeVisible();
  await expect(page.locator("#login-error")).toHaveText("");
  await expect(page).toHaveURL(/#alpha$/);
  await page.locator("#login-username").fill("reader");
  await page.locator("#login-password").fill("password");
  await page.locator("#login-submit").click();

  await expect(page.locator("#reader-title")).toHaveText(doc.title);
  await expect(page).toHaveURL(/#alpha$/);
  expect(scriptRequestsBeforeLogin).toBe(0);
});

test("a delayed library refresh cannot resurrect a removed script", async ({ page }) => {
  await installSession(page);
  const oldList = deferred();
  let listRequests = 0;
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/scripts") {
      listRequests += 1;
      if (listRequests === 2) {
        oldList.resolve(route);
        return;
      }
      return json(route, listRequests === 1 ? library : []);
    }
    if (path === "/api/scripts/alpha" && request.method() === "DELETE") return json(route, { ok: true });
    return commonRoute(route);
  });
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("/");
  await expect(page.locator('#script-list li[data-id="alpha"]')).toBeVisible();
  await page.locator("#btn-refresh-list").click();
  const delayed = await oldList.promise;
  await page.locator("#script-list .del").click();
  await expect(page.locator("#script-list")).toContainText("书架还是空的");

  await json(delayed, library);
  await renderResponses(page);
  await expect(page.locator('#script-list li[data-id="alpha"]')).toHaveCount(0);
  await expect(page.locator("#script-list")).toContainText("书架还是空的");
});

for (const cause of ["expired session", "logout"]) {
  test(`a delayed library refresh cannot restore private content after ${cause}`, async ({ page }) => {
    await installSession(page);
    const oldList = deferred();
    const logout = deferred();
    let listRequests = 0;
    await page.route("**/api/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/scripts") {
        listRequests += 1;
        if (listRequests === 2) {
          oldList.resolve(route);
          return;
        }
        return json(route, library);
      }
      if (path === "/api/logout") {
        logout.resolve(route);
        return;
      }
      if (path === "/api/scripts/alpha" && cause === "expired session") {
        return json(route, { error: "会话已失效" }, 401);
      }
      return commonRoute(route);
    });
    page.on("dialog", (dialog) => dialog.accept());
    await page.goto("/");
    await expect(page.locator('#script-list li[data-id="alpha"]')).toBeVisible();
    await page.locator("#btn-refresh-list").click();
    const delayed = await oldList.promise;
    if (cause === "logout") {
      await page.locator("#account-btn").click();
      await page.locator("#btn-logout").click();
      await logout.promise;
    } else {
      await page.locator("#script-list .grow").click();
      await expect(page.locator("#login-gate")).toBeVisible();
    }
    await expect(page.locator("#script-list > li")).toHaveCount(0);
    await expect(page.locator("#me-status")).toBeEmpty();

    await json(delayed, library);
    await renderResponses(page);
    await expect(page.locator("#script-list > li")).toHaveCount(0);
    await expect(page.locator("#library")).toHaveAttribute("inert", "");
  });
}

test("role selection preserves focus for repeated Space and Enter toggles", async ({ page }) => {
  await installSession(page);
  await page.route("**/api/**", commonRoute);
  await page.goto("/#alpha");
  const firstRole = page.locator("#role-chips .role-chip").nth(0);
  const secondRole = page.locator("#role-chips .role-chip").nth(1);
  await firstRole.focus();
  await page.keyboard.press("Space");
  await expect(firstRole).toBeFocused();
  await expect(firstRole).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(firstRole).toBeFocused();
  await expect(firstRole).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Tab");
  await expect(secondRole).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(secondRole).toBeFocused();
  await expect(secondRole).toHaveAttribute("aria-pressed", "true");
});
