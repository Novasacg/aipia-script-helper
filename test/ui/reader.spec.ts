import { expect, test } from "@playwright/test";

test("通过登录页进入书架，刷新后保持会话", async ({ page, request }) => {
  expect((await request.get("/api/me")).status()).toBe(401);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login\.html/);
  await page.getByLabel("账号").fill("测试读者");
  await page.getByLabel("密码").fill("reader-test-only");
  await page.getByRole("button", { name: "登 录" }).click();
  const shelf = page.getByRole("searchbox", { name: "剧本链接、本号或书架搜索" });
  await expect(shelf).toBeVisible();
  await page.reload();
  await expect(shelf).toBeVisible();
  expect((await request.get("/css/font-assets.css")).status()).toBe(200);
});
