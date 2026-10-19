import { expect, test } from "@playwright/test";

const json = (route, value, status = 200) => route.fulfill({
  status,
  contentType: "application/json",
  body: JSON.stringify(value),
});

function recordApi(page, handler) {
  const calls = [];
  return page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    calls.push(path);
    return handler(route, path);
  }).then(() => calls);
}

test("a first-time visitor without a token sees the login form without an expiry error", async ({ page }) => {
  const calls = await recordApi(page, (route) => json(route, { error: "未登录" }, 401));
  await page.goto("/");

  await expect(page.locator("#login-gate")).toBeVisible();
  await expect(page.locator("#login-username")).toBeFocused();
  await expect(page.locator("#login-error")).toHaveText("");
  await expect(page.getByText("登录已失效")).toHaveCount(0);
  expect(calls).not.toContain("/api/me");
});

test("a stored token that the server rejects still reports the expired session", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("stale-session")));
  await recordApi(page, (route) => json(route, { error: "会话已失效" }, 401));
  await page.goto("/");

  await expect(page.locator("#login-gate")).toBeVisible();
  await expect(page.locator("#login-error")).toHaveText("登录已失效,请重新登录");
});

test("a server error while restoring the session is not reported as an expired login", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("valid-session")));
  await recordApi(page, (route) => json(route, { error: "boom" }, 500));
  await page.goto("/");

  await expect(page.locator("#login-gate")).toBeVisible();
  await expect(page.locator("#login-error")).toHaveText("服务暂时不可用,请稍后再试");
  await expect(page.getByText("登录已失效")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("pia.token"))).toBe(JSON.stringify("valid-session"));
});

test("the admin page without a session shows the login form without an expiry error", async ({ page }) => {
  const calls = await recordApi(page, (route) => json(route, { error: "未登录" }, 401));
  await page.goto("/admin.html");

  await expect(page.locator("#login-gate")).toBeVisible();
  await expect(page.locator("#login-username")).toBeFocused();
  await expect(page.locator("#login-error")).toHaveText("");
  await expect(page.locator("#panels")).toBeHidden();
  expect(calls).not.toContain("/api/me");
});
