import { expect, test } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

async function mockAdmin(page) {
  const settings = {
    providers: [{
      id: "vendor", name: "Antigravity", provider: "openai", openaiFormat: "gemini",
      baseUrl: "https://example.test/v1beta", hasKey: true, apiKeyMasked: "test…key", modelCount: 2,
    }],
    presets: ["gemini-3.1-pro-preview", "model-b"].map((model, index) => ({
      id: `model-${index}`, name: model, model, providerId: "vendor", providerName: "Antigravity",
    })),
    tasks: [
      { key: "annotate", label: "台词标注" }, { key: "analysis", label: "剧本分析" },
      { key: "moderate", label: "上传审核" }, { key: "structure", label: "上传结构化" },
    ],
    assignments: {}, defaultPreset: "model-0", defaultDailyLimit: 10,
    moderateUploads: true, bookmarkletImportEnabled: true,
    envDefaults: {
      dailyLimit: 10, chunkSize: 40, openaiReasoningEffort: "high",
      annotationStarterChunkSize: 10, annotationFollowupChunkSize: 20,
      annotationPrefetchConcurrency: 3, uploadLimit: 5, analysisLimit: 10,
    },
  };
  const writes = [];
  await page.addInitScript(() => localStorage.setItem("pia.adminSession", "admin-review-token"));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
    if (request.method() !== "GET") {
      const body = request.postDataJSON();
      writes.push({ path, body });
      if (path === "/api/admin/assignments") Object.assign(settings.assignments, body);
      if (path === "/api/admin/default-preset") settings.defaultPreset = body.id;
      if (path === "/api/admin/settings") Object.assign(settings, body);
      return json({ ok: true });
    }
    if (path === "/api/me") return json({ name: "审查管理员", isAdmin: true });
    if (path === "/api/admin/settings") return json(settings);
    if (path === "/api/admin/overview") return json({
      scriptCount: 0, annotationCount: 0, analysisCount: 0, userCount: 1,
      providerCount: 1, presetCount: 2, models: [], todayUsage: [],
    });
    if (path === "/api/admin/users") return json([{
      slug: "admin", name: "审查管理员", isAdmin: true, enabled: true, dailyLimit: 10,
      usedToday: 0, usedAnalysisToday: 0, usedUploadToday: 0,
      effectiveLimit: 10, effectiveAnalysisLimit: 10, effectiveUploadLimit: 5,
    }]);
    return json([]);
  });
  await page.goto("/admin.html");
  await expect(page.locator("#s-daily")).toHaveValue("10");
  return { writes };
}

test("model assignment and default changes retain unsaved site and tuning drafts", async ({ page }) => {
  const { writes } = await mockAdmin(page);
  await page.locator('.nav-item[data-tab="settings"]').click();
  await page.locator("#s-daily").fill("25");
  await page.locator("#s-moderate").uncheck();
  await page.locator('.nav-item[data-tab="presets"]').click();
  await page.locator("#ai-view-tuning").click();
  await page.locator("#s-reasoning").selectOption("low");
  await page.locator("#ai-view-assignments").click();
  await page.getByRole("combobox", { name: "台词标注使用的模型" }).selectOption("model-1");
  await expect(page.locator("#admin-status")).toHaveText("任务模型分配已保存");
  await expect(page.locator("#s-daily")).toHaveValue("25");
  await expect(page.locator("#s-reasoning")).toHaveValue("low");
  await expect(page.locator("#s-moderate")).not.toBeChecked();

  const refreshed = page.waitForResponse((response) =>
    response.url().endsWith("/api/admin/settings") && response.request().method() === "GET");
  await page.getByRole("combobox", { name: "默认模型", exact: true }).selectOption("");
  await refreshed;
  await expect(page.locator("#s-daily")).toHaveValue("25");
  await expect(page.locator("#s-reasoning")).toHaveValue("low");
  await expect(page.locator("#s-moderate")).not.toBeChecked();
  await page.locator('.nav-item[data-tab="settings"]').click();
  await page.locator("#btn-save-global").click();
  await expect(page.locator("#admin-status")).toHaveText("站点设置已保存");
  const siteWrite = writes.find((write) => write.path === "/api/admin/settings")?.body;
  expect(siteWrite).toMatchObject({ defaultDailyLimit: 25, moderateUploads: false });
  // 两份草稿各自保存:站点设置不会顺带提交标注参数
  expect(siteWrite).not.toHaveProperty("openaiReasoningEffort");
  await expect(page.locator("#tuning-save-state")).toContainText("未保存");

  await page.locator('.nav-item[data-tab="presets"]').click();
  await page.locator("#ai-view-tuning").click();
  await expect(page.locator("#s-reasoning")).toHaveValue("low");
  await page.locator("#btn-save-tuning").click();
  await expect(page.locator("#admin-status")).toHaveText("标注参数已保存");
  expect(writes.filter((write) => write.path === "/api/admin/settings").at(-1)?.body)
    .toMatchObject({ openaiReasoningEffort: "low" });
});

test("quota fields accept 不限 and keep blank as the default", async ({ page }) => {
  const { writes } = await mockAdmin(page);
  await page.locator('.nav-item[data-tab="settings"]').click();
  await page.locator("#s-daily").fill("不限");
  await page.locator("#s-analysis-limit").fill("");
  await page.locator("#btn-save-global").click();
  await expect(page.locator("#admin-status")).toHaveText("站点设置已保存");
  expect(writes.find((write) => write.path === "/api/admin/settings")?.body)
    .toMatchObject({ defaultDailyLimit: 0, analysisLimit: null });
});

test("xhigh and max reasoning are provider-neutral and can be saved, reloaded, and reset", async ({ page }) => {
  const { writes } = await mockAdmin(page);
  const openTuning = async () => {
    await page.locator('.nav-item[data-tab="presets"]').click();
    await page.locator("#ai-view-tuning").click();
  };
  await openTuning();
  await expect(page.locator('#s-reasoning option[value="max"]')).toHaveText("max");
  await expect(page.locator('#s-reasoning option[value="xhigh"]')).toHaveText("xhigh");
  await expect(page.locator("#s-reasoning")).not.toContainText("DeepSeek");
  await expect(page.locator("#tuning-settings")).toContainText("应用不自动换档");
  await expect(page.locator("#tuning-settings")).toContainText("试调用」固定用 low");
  await expect(page.locator("#tuning-settings")).toContainText("自动去掉思考强度重发");
  await expect(page.locator("#tuning-settings")).toContainText("Gemini 原生协议暂未接入此设置,使用供应商默认");
  for (const effort of ["xhigh", "max"]) {
    await page.locator("#s-reasoning").selectOption(effort);
    await page.locator("#btn-save-tuning").click();
    await expect(page.locator("#admin-status")).toHaveText("标注参数已保存");
    expect(writes.filter((write) => write.path === "/api/admin/settings").at(-1)?.body)
      .toMatchObject({ openaiReasoningEffort: effort });
    await page.reload();
    await openTuning();
    await expect(page.locator("#s-reasoning")).toHaveValue(effort);
  }
  await page.locator("#s-reasoning").selectOption("");
  await page.locator("#btn-save-tuning").click();
  await expect(page.locator("#admin-status")).toHaveText("标注参数已保存");
  expect(writes.filter((write) => write.path === "/api/admin/settings").at(-1)?.body)
    .toMatchObject({ openaiReasoningEffort: null });
  await page.reload();
  await openTuning();
  await expect(page.locator("#s-reasoning")).toHaveValue("");
});

test("negative and fractional quotas never submit from global or user controls", async ({ page }) => {
  const { writes } = await mockAdmin(page);
  await page.locator('.nav-item[data-tab="settings"]').click();
  for (const value of ["-1", "1.5"]) {
    await page.locator("#s-daily").fill(value);
    await page.locator("#btn-save-global").click();
    expect(await page.locator("#s-daily").evaluate((input) => input.validity.valid)).toBe(false);
    expect(writes).toHaveLength(0);
  }
  await page.locator('.nav-item[data-tab="users"]').click();
  await page.locator("#btn-new-user").click();
  await page.locator("#new-user-name").fill("new-review-user");
  await page.locator("#new-user-pass").fill("review-password");
  await page.locator("#new-user-limit").fill("-1");
  await page.locator("#btn-add-user").click();
  expect(writes).toHaveLength(0);
  await page.keyboard.press("Escape");
  await page.locator("#user-table .inline-limit").first().fill("1.5");
  await page.locator("#user-table .inline-limit").first().press("Tab");
  expect(writes).toHaveLength(0);
});

test("model selectors expose their task names to assistive technology", async ({ page }) => {
  await mockAdmin(page);
  await page.locator('.nav-item[data-tab="presets"]').click();
  await expect(page.getByRole("combobox", { name: "默认模型", exact: true })).toBeVisible();
  for (const task of ["台词标注", "剧本分析", "上传审核", "上传结构化"]) {
    await expect(page.getByRole("combobox", { name: `${task}使用的模型` })).toBeVisible();
  }
  const result = await new AxeBuilder({ page }).withRules(["select-name"]).analyze();
  expect(result.violations).toEqual([]);
});

test("long model names stay inside the mobile page and keep task labels readable", async ({ page }) => {
  await mockAdmin(page);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator("#admin-section-select").selectOption("presets");
    const layout = await page.evaluate(() => {
      const select = document.querySelector("#default-preset").getBoundingClientRect();
      const card = document.querySelector("#default-preset").parentElement.getBoundingClientRect();
      const task = document.querySelector("#assign-table tbody td").getBoundingClientRect();
      return { page: document.documentElement.scrollWidth, right: select.right, cardRight: card.right, taskWidth: task.width };
    });
    expect(layout.page).toBeLessThanOrEqual(width + 1);
    expect(layout.right).toBeLessThan(layout.cardRight);
    expect(layout.taskWidth).toBeGreaterThanOrEqual(100);
  }
});
