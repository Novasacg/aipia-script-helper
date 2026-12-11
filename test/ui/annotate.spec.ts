import { expect, test } from "@playwright/test";

test("重新标注首组未出即清空旧标注，断流刷新直接展示新进度与新条目并在流异常时自动轮询完成", async ({
  page,
  request,
  context,
}) => {
  const { token } = await (
    await request.post("/api/login", {
      data: { username: "测试读者", password: "reader-test-only" },
    })
  ).json();
  const headers = { authorization: `Bearer ${token}` };
  const id = "925001";
  const content = [
    '<p type="conversation" label="甲">甲：第一句台词。</p>',
    '<p type="conversation" label="乙">乙：第二句台词。</p>',
  ].join("");
  expect(
    (
      await request.post("/api/scripts/from-browser", {
        headers,
        data: { url: id, detail: { id, name: "重标断流回归本", content } },
      })
    ).ok(),
  ).toBe(true);

  await context.addInitScript(
    (value) => localStorage.setItem("pia.token", JSON.stringify(value)),
    token,
  );
  await page.goto(`/#${id}`);
  await expect(page.locator("#reader .dialogue")).toHaveCount(2);

  // 1. 首次生成旧标注
  await page.locator("#btn-annotate").click();
  await expect(page.locator("#reader .ann-bar")).toHaveCount(2);
  await expect(page.locator("#reader .ann-bar").nth(0)).toContainText("旧演#0");
  await expect(page.locator("#reader .ann-bar").nth(1)).toContainText("旧演#1");
  await expect(page.locator("#btn-annotate")).toBeHidden();

  // 2. 触发重新标注：首组未出（done === 0）时页面立即清空旧标注
  await page.locator("#btn-more").click();
  await page.locator("#btn-reannotate").click();
  const dialog = page.locator("dialog[open]");
  await dialog.locator("textarea, input").fill("SLOW_REANNOTATE");
  await dialog.getByRole("button", { name: "重新生成" }).click();

  await expect(page.locator("#reader .ann-bar")).toHaveCount(0);
  await expect(page.locator("#reader")).not.toContainText("旧演");

  // 3. 首组未出前刷新页面：仍保持清空（绝不闪出旧标注）并显示进行中状态
  await page.reload();
  await expect(page.locator("#reader .dialogue")).toHaveCount(2);
  await expect(page.locator("#reader .ann-bar")).toHaveCount(0);
  await expect(page.locator("#ann-progress")).toBeVisible();

  // 4. 等待第 1 条新标注产出（done === 1）后，阻断/截断 /stream SSE 并再次刷新：
  //    即便 SSE 不可用，刷新也应直接从 GET /api/annotations/:id 渲染新标注并靠轮询自动补完第 2 条
  await expect(page.locator("#reader .ann-bar").nth(0)).toContainText("新演#0", {
    timeout: 6_000,
  });

  await page.route(`**/api/annotations/${id}/stream`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      // 模拟断流导致的截断 snapshot 帧，确认不会把 force 洗成 false 或回显旧标注
      body: 'event: snapshot\ndata: {"force":tr',
    }),
  );

  await page.reload();
  await expect(page.locator("#reader .dialogue")).toHaveCount(2);
  await expect(page.locator("#reader .ann-bar")).toHaveCount(1);
  await expect(page.locator("#reader .ann-bar").first()).toContainText("新演#0");
  await expect(page.locator("#reader")).not.toContainText("旧演");
  await expect(page.locator("#ann-progress")).toContainText("1/2");

  // 轮询兜底自动拿到第 2 条并完成，无需再次刷新
  await expect(page.locator("#reader .ann-bar")).toHaveCount(2, { timeout: 10_000 });
  await expect(page.locator("#reader .ann-bar").nth(1)).toContainText("新演#1");
  await expect(page.locator("#ann-progress")).toContainText("已完成 ✓");
  await expect(page.locator("#btn-annotate")).toBeHidden();

  // 5. 再次重新标注并在首组未出时点击「暂停」：旧标注（此处为刚落盘的新演）应干净恢复
  await page.unroute(`**/api/annotations/${id}/stream`);
  await page.locator("#btn-more").click();
  await page.locator("#btn-reannotate").click();
  const cancelDialog = page.locator("dialog[open]");
  await cancelDialog.locator("textarea, input").fill("HOLD_CANCEL");
  await cancelDialog.getByRole("button", { name: "重新生成" }).click();

  await expect(page.locator("#reader .ann-bar")).toHaveCount(0);
  await page.locator("#btn-annotate").click();
  await expect(page.locator("#reader .ann-bar")).toHaveCount(2);
  await expect(page.locator("#reader .ann-bar").nth(0)).toContainText("新演#0");
  await expect(page.locator("#reader .ann-bar").nth(1)).toContainText("新演#1");
});
