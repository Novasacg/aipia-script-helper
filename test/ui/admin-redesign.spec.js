import { expect, test } from "@playwright/test";

async function openAdmin(page, { hash = "", expireProviderSave = false, failProviderSaveOnce = false } = {}) {
  const settings = {
    providers: [{
      id: "vendor", name: "演绎服务", provider: "openai", openaiFormat: "responses",
      baseUrl: "https://example.test/v1", hasKey: true, apiKeyMasked: "demo…key", modelCount: 2,
    }],
    presets: ["primary", "secondary"].map((id) => ({
      id, name: `${id} 日常模型`, model: `example-${id}`, providerId: "vendor", providerName: "演绎服务",
    })),
    tasks: [
      { key: "annotate", label: "台词标注" }, { key: "analysis", label: "剧本分析" },
      { key: "moderate", label: "上传审核" }, { key: "structure", label: "上传结构化" },
    ],
    assignments: {}, defaultPreset: "primary", defaultDailyLimit: 10,
    moderateUploads: true, bookmarkletImportEnabled: true,
    envDefaults: {
      dailyLimit: 10, chunkSize: 40, openaiReasoningEffort: "high", annotationStarterChunkSize: 10,
      annotationFollowupChunkSize: 20, annotationPrefetchConcurrency: 3, uploadLimit: 5, analysisLimit: 5,
    },
  };
  const users = [
    { slug: "admin", name: "管理员甲", enabled: true, isAdmin: true },
    { slug: "reader", name: "读者乙", enabled: true, isAdmin: false },
    { slug: "retired", name: "暂停丙", enabled: false, isAdmin: false },
  ].map((user) => ({
    ...user, dailyLimit: 10, analysisLimit: 5, uploadLimit: 5,
    usedToday: 2, usedAnalysisToday: 1, usedUploadToday: 0,
    effectiveLimit: 10, effectiveAnalysisLimit: 5, effectiveUploadLimit: 5,
  }));
  const writes = [];
  await page.addInitScript(() => localStorage.setItem("pia.adminSession", "redesign-fixture"));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body, status = 200) => route.fulfill({
      status, contentType: "application/json", body: JSON.stringify(body),
    });
    if (request.method() !== "GET") {
      const body = request.postDataJSON();
      writes.push({ path, body });
      if (path === "/api/admin/providers" && expireProviderSave) {
        return json({ error: "管理员会话已失效" }, 401);
      }
      if (path === "/api/admin/providers" && failProviderSaveOnce) {
        failProviderSaveOnce = false;
        return json({ error: "供应商配置暂时无法保存，请重试" }, 500);
      }
      if (path === "/api/admin/settings") Object.assign(settings, body);
      if (path === "/api/admin/assignments") Object.assign(settings.assignments, body);
      if (path === "/api/admin/default-preset") settings.defaultPreset = body.id;
      if (path === "/api/admin/providers") {
        const provider = { ...body, id: body.id || "new-provider", hasKey: true, apiKeyMasked: "new…key", modelCount: 0 };
        const index = settings.providers.findIndex((item) => item.id === provider.id);
        if (index === -1) settings.providers.push(provider);
        else settings.providers[index] = provider;
      }
      if (path === "/api/admin/users") {
        const user = { ...users[1], ...body, slug: "new-reader", enabled: true };
        users.push(user);
        return json(user);
      }
      return json({ ok: true });
    }
    if (path === "/api/me") return json({ name: "管理员甲", isAdmin: true });
    if (path === "/api/admin/settings") return json(settings);
    if (path === "/api/admin/users") return json(users);
    if (path === "/api/admin/overview") return json({
      scriptCount: 4, annotationCount: 3, analysisCount: 2, userCount: users.length,
      providerCount: settings.providers.length, presetCount: settings.presets.length,
      models: [], todayUsage: [],
    });
    return json([]);
  });
  await page.goto(`/admin.html${hash}`);
  await expect(page.locator("#panels")).toBeVisible();
  await expect(page.locator("#s-daily")).toHaveValue("10");
  return { writes };
}

async function expectRoute(page, hash, tab) {
  await expect(page).toHaveURL(new RegExp(`/admin\\.html#${hash}$`));
  await expect(page.locator(`.tab-panel[data-tab="${tab}"]`)).toBeVisible();
  await expect(page.locator(`.nav-item[data-tab="${tab}"]`)).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#admin-section-select")).toHaveValue(tab);
  await expect(page.locator(".tab-panel:visible")).toHaveCount(1);
}

async function expectModalFocus(page, dialog, field) {
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((element) => element.matches(":modal"))).toBe(true);
  await expect(page.locator(field)).toBeFocused();
  // Native modality must keep background navigation out of the keyboard path.
  expect(await page.locator('.nav-item[data-tab="overview"]').evaluate((element) => {
    element.focus();
    return document.activeElement === element;
  })).toBe(false);
  await page.locator(field).focus();
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press(i % 4 === 0 ? "Shift+Tab" : "Tab");
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
}

test("admin routes survive direct links, reload, and browser back navigation", async ({ page }) => {
  await openAdmin(page, { hash: "#presets/providers" });
  await expectRoute(page, "presets/providers", "presets");
  await expect(page.locator('[data-ai-panel="providers"]')).toBeVisible();
  await expect(page.locator('[data-ai-panel="assignments"]')).toBeHidden();
  await page.reload();
  await expectRoute(page, "presets/providers", "presets");
  await expect(page.locator('[data-ai-panel="providers"]')).toBeVisible();

  await page.locator("#ai-view-assignments").click();
  await expectRoute(page, "presets", "presets");
  await expect(page.locator("#assign-table")).toBeVisible();
  await page.locator('.nav-item[data-tab="users"]').click();
  await expectRoute(page, "users", "users");
  await page.goBack();
  await expectRoute(page, "presets", "presets");
  await expect(page.locator("#assign-table")).toBeVisible();
  await page.goBack();
  await expectRoute(page, "presets/providers", "presets");
  await expect(page.locator("#provider-groups")).toBeVisible();
});

test("unknown admin routes safely show overview", async ({ page }) => {
  await openAdmin(page, { hash: "#unrecognized/section" });
  await expect(page.locator('.tab-panel[data-tab="overview"]')).toBeVisible();
  await expect(page.locator(".tab-panel:visible")).toHaveCount(1);
  await expect(page.locator("#admin-section-select")).toHaveValue("overview");
});

test("provider creation and editing use a keyboard-safe dialog without stale credentials", async ({ page }) => {
  const { writes } = await openAdmin(page, { hash: "#presets/providers" });
  const dialog = page.locator("#provider-dialog");
  await expect(dialog).toBeHidden();
  const edit = page.locator(".vgroup").first().getByRole("button", { name: "编辑供应商" });
  await edit.click();
  await expectModalFocus(page, dialog, "#vendor-name");
  await expect(page.locator("#vendor-id")).toHaveValue("vendor");
  await expect(page.locator("#vendor-apikey")).toHaveValue("");
  await page.locator("#vendor-apikey").fill("discarded-local-key");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(edit).toBeFocused();
  expect(writes).toHaveLength(0);

  await page.locator("#btn-new-provider").click();
  await expect(page.locator("#vendor-name")).toBeFocused();
  for (const id of ["vendor-id", "vendor-name", "vendor-baseurl", "vendor-apikey"]) {
    await expect(page.locator(`#${id}`)).toHaveValue("");
  }
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("#btn-new-provider")).toBeFocused();
  expect(writes).toHaveLength(0);
});

test("user creation stays off the roster until requested and closes after a successful save", async ({ page }) => {
  const { writes } = await openAdmin(page, { hash: "#users" });
  const dialog = page.locator("#user-dialog");
  await expect(dialog).toBeHidden();
  await expect(page.locator("#user-table tbody tr")).toHaveCount(3);
  await page.locator("#btn-new-user").click();
  await expectModalFocus(page, dialog, "#new-user-name");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.locator("#btn-new-user")).toBeFocused();
  expect(writes).toHaveLength(0);

  await page.locator("#btn-new-user").click();
  await page.locator("#new-user-name").fill("新增读者");
  await page.locator("#new-user-pass").fill("example-pass-123");
  await page.locator("#new-user-limit").fill("6");
  await page.locator("#btn-add-user").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("#user-table tbody tr")).toHaveCount(4);
  expect(writes).toEqual([{ path: "/api/admin/users", body: {
    name: "新增读者", password: "example-pass-123", isAdmin: false,
    dailyLimit: 6, analysisLimit: null, uploadLimit: null,
  } }]);
});

test("user validation errors stay inside the dialog and clear when creating a new account", async ({ page }) => {
  const { writes } = await openAdmin(page, { hash: "#users" });
  const dialog = page.locator("#user-dialog");
  await page.locator("#btn-new-user").click();
  const alert = dialog.locator('.dialog-status[role="alert"]');
  await page.locator("#btn-add-user").click();
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("请输入账号");
  await expect(page.locator("#admin-status")).toBeHidden();
  expect(writes).toHaveLength(0);

  await page.locator("#new-user-name").fill("新读者");
  for (const password of ["", "123"]) {
    await page.locator("#new-user-pass").fill(password);
    await page.locator("#btn-add-user").click();
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("密码至少 6 位");
    await expect(dialog).toBeVisible();
    expect(writes).toHaveLength(0);
  }
  await page.keyboard.press("Escape");
  await page.locator("#btn-new-user").click();
  await expect(alert).toHaveText("");
  await expect(page.locator("#new-user-name")).toBeFocused();
  expect(writes).toHaveLength(0);
});

test("a failed provider save is announced inside the editor and can be retried", async ({ page }) => {
  const { writes } = await openAdmin(page, { hash: "#presets/providers", failProviderSaveOnce: true });
  const dialog = page.locator("#provider-dialog");
  await page.locator("#btn-new-provider").click();
  await page.locator("#vendor-name").fill("可重试服务");
  await page.locator("#vendor-baseurl").fill("https://retry.example.test/v1");
  await page.locator("#vendor-apikey").fill("dummy-retry-key");
  await page.locator("#btn-save-provider").click();
  const alert = dialog.locator('.dialog-status[role="alert"]');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("供应商配置暂时无法保存，请重试");
  await expect(page.locator("#admin-status")).toBeHidden();
  await expect(page.locator("#vendor-name")).toHaveValue("可重试服务");
  await expect(page.locator("#vendor-apikey")).toHaveValue("dummy-retry-key");
  await expect(page.locator("#btn-save-provider")).toBeEnabled();
  expect(writes).toHaveLength(1);

  await page.locator("#btn-save-provider").click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(".vgroup")).toHaveCount(2);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  await page.locator("#btn-new-provider").click();
  await expect(alert).toHaveText("");
  await expect(page.locator("#vendor-name")).toHaveValue("");
});

test("saving a provider leaves unsaved site settings intact across sections", async ({ page }) => {
  // 旧地址 #models 仍然能打开站点设置
  const { writes } = await openAdmin(page, { hash: "#models" });
  await expect(page).toHaveURL(/#settings$/);
  await page.locator("#s-daily").fill("27");
  await page.locator("#s-moderate").uncheck();
  await expect(page.locator("#global-save-state")).toContainText("未保存");
  await page.locator('.nav-item[data-tab="presets"]').click();
  await page.locator("#ai-view-tuning").click();
  await page.locator("#s-reasoning").selectOption("low");
  await page.locator("#ai-view-providers").click();
  await page.locator("#btn-new-provider").click();
  await page.locator("#vendor-name").fill("备用服务");
  await page.locator("#vendor-baseurl").fill("https://spare.example.test/v1");
  await page.locator("#vendor-apikey").fill("dummy-provider-key");
  await page.locator("#btn-save-provider").click();
  await expect(page.locator("#provider-dialog")).toBeHidden();
  await expect(page.locator(".vgroup")).toHaveCount(2);
  await page.locator('.nav-item[data-tab="settings"]').click();
  await expect(page.locator("#s-daily")).toHaveValue("27");
  await expect(page.locator("#s-reasoning")).toHaveValue("low");
  await expect(page.locator("#s-moderate")).not.toBeChecked();
  await expect(page.locator("#global-save-state")).toContainText("未保存");
  expect(writes.map(({ path }) => path)).toEqual(["/api/admin/providers"]);

  await expect(page.locator("#tuning-save-state")).toContainText("未保存");

  await page.locator("#btn-save-global").click();
  await expect(page.locator("#admin-status")).toHaveText("站点设置已保存");
  await expect(page.locator("#global-save-state")).not.toContainText("未保存");
  expect(writes.find(({ path }) => path === "/api/admin/settings").body).toMatchObject({
    defaultDailyLimit: 27, moderateUploads: false,
  });
  // 站点设置保存后刷新数据,不能冲掉另一份未保存的标注参数草稿
  await expect(page.locator("#s-reasoning")).toHaveValue("low");
  await expect(page.locator("#tuning-save-state")).toContainText("未保存");
});

for (const flow of [
  {
    label: "provider", hash: "#presets/providers", path: "/api/admin/providers",
    open: "#btn-new-provider", dialog: "#provider-dialog", name: "#vendor-name",
    secret: "#vendor-apikey", save: "#btn-save-provider", success: "供应商已保存",
  },
  {
    label: "user", hash: "#users", path: "/api/admin/users",
    open: "#btn-new-user", dialog: "#user-dialog", name: "#new-user-name",
    secret: "#new-user-pass", save: "#btn-add-user", success: "已创建 第一份草稿",
  },
]) {
  test(`a delayed ${flow.label} save cannot close or clear a newly opened draft`, async ({ page }) => {
    await openAdmin(page, { hash: flow.hash });
    let release;
    let started;
    const gate = new Promise((resolve) => { release = resolve; });
    const requested = new Promise((resolve) => { started = resolve; });
    await page.route(`**${flow.path}`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      started();
      await gate;
      await route.fulfill({
        contentType: "application/json", body: JSON.stringify({ ok: true, name: "第一份草稿" }),
      });
    });
    try {
      await page.locator(flow.open).click();
      await page.locator(flow.name).fill("第一份草稿");
      await page.locator(flow.secret).fill("original-secret-123");
      await page.locator(flow.save).click();
      await requested;
      await expect(page.locator(flow.save)).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(page.locator(flow.dialog)).toBeHidden();

      await page.locator(flow.open).click();
      await page.locator(flow.name).fill("第二份未保存草稿");
      await page.locator(flow.secret).fill("new-draft-secret-456");
      await expect(page.locator(flow.save)).toBeEnabled();
      release();
      // The success status is set after the original save's cleanup path has run.
      await expect(page.locator("#admin-status")).toContainText(flow.success);
      await expect(page.locator(flow.dialog)).toBeVisible();
      await expect(page.locator(flow.name)).toHaveValue("第二份未保存草稿");
      await expect(page.locator(flow.secret)).toHaveValue("new-draft-secret-456");
      await expect(page.locator(flow.save)).toBeEnabled();
      await expect(page.locator(`${flow.dialog} .dialog-status`)).toHaveText("");
    } finally {
      release();
    }
  });
}

test("a provider probe from a closed dialog cannot overwrite the new dialog result", async ({ page }) => {
  await openAdmin(page, { hash: "#presets/providers" });
  let release;
  let started;
  let probeCount = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const requested = new Promise((resolve) => { started = resolve; });
  await page.route("**/api/admin/provider-probe", async (route) => {
    const current = ++probeCount;
    if (current === 1) {
      started();
      await gate;
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({
      ok: true, message: current === 1 ? "旧供应商连接结果" : "新供应商连接结果",
    }) });
  });
  try {
    await page.locator("#btn-new-provider").click();
    await page.locator("#vendor-name").fill("旧编辑窗口");
    await page.locator("#vendor-baseurl").fill("https://same.example.test/v1");
    await page.locator("#btn-test-provider").click();
    await requested;
    await page.keyboard.press("Escape");
    await page.locator("#btn-new-provider").click();
    // Keep the endpoint identical: the old result must be scoped to its dialog session.
    await page.locator("#vendor-name").fill("新编辑窗口");
    await page.locator("#vendor-baseurl").fill("https://same.example.test/v1");
    await page.locator("#btn-test-provider").click();
    await expect(page.locator("#provider-test-result")).toContainText("新供应商连接结果");
    const originalResponse = page.waitForResponse((response) =>
      response.url().endsWith("/api/admin/provider-probe"));
    release();
    await (await originalResponse).finished();
    // Let the settled fetch continuation and its DOM update run before checking stale UI.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator("#provider-dialog")).toBeVisible();
    await expect(page.locator("#provider-test-result")).toContainText("新供应商连接结果");
    await expect(page.locator("#provider-test-result")).not.toContainText("旧供应商连接结果");
    await expect(page.locator("#vendor-name")).toHaveValue("新编辑窗口");
    await expect(page.locator("#vendor-baseurl")).toHaveValue("https://same.example.test/v1");
    await expect(page.locator("#btn-test-provider")).toBeEnabled();
  } finally {
    release();
  }
});

test("expired authentication closes the editor before restoring the login gate", async ({ page }) => {
  await openAdmin(page, { hash: "#presets/providers", expireProviderSave: true });
  await page.locator("#btn-new-provider").click();
  await page.locator("#vendor-name").fill("未保存供应商");
  await page.locator("#btn-save-provider").click();
  await expect(page.locator("#provider-dialog")).toBeHidden();
  await expect(page.locator("#panels")).toBeHidden();
  await expect(page.locator("#login-gate")).toBeVisible();
  expect(await page.locator("#login-gate").evaluate((element) => element.matches(":modal"))).toBe(true);
  await expect(page.locator("#login-username")).toBeFocused();
});

test("user search and status filters preserve account quota controls", async ({ page }) => {
  await openAdmin(page, { hash: "#users" });
  await expect(page.locator("#user-table tbody tr")).toHaveCount(3);
  await expect(page.locator("#user-table thead th")).toHaveCount(6);
  await page.locator("#user-search").fill("读者");
  await expect(page.locator("#user-table tbody tr")).toHaveCount(1);
  await expect(page.locator("#user-table tbody tr")).toContainText("读者乙");
  await expect(page.locator("#user-table .inline-limit")).toHaveCount(3);
  await page.locator("#user-search").fill("");
  await page.locator("#user-status").selectOption("disabled");
  await expect(page.locator("#user-table tbody tr")).toHaveCount(1);
  await expect(page.locator("#user-table tbody tr")).toContainText("暂停丙");
  await page.locator("#user-status").selectOption("enabled");
  await expect(page.locator("#user-table tbody tr")).toHaveCount(2);
  await expect(page.locator("#user-table .inline-limit")).toHaveCount(6);
});

for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }]) {
  test.describe(`admin dialogs on ${viewport.width}px touch screens`, () => {
    test.use({ viewport, isMobile: true, hasTouch: true });

    test("creation dialogs fit the viewport and keep actions reachable", async ({ page }) => {
      await openAdmin(page, { hash: "#presets/providers" });
      for (const flow of [
        { tab: "presets", open: "#btn-new-provider", dialog: "#provider-dialog", input: "#vendor-name", save: "#btn-save-provider" },
        { tab: "users", open: "#btn-new-user", dialog: "#user-dialog", input: "#new-user-name", save: "#btn-add-user" },
      ]) {
        await page.locator("#admin-section-select").selectOption(flow.tab);
        if (flow.tab === "presets") await page.locator("#ai-view-providers").click();
        await page.locator(flow.open).click();
        const dialog = page.locator(flow.dialog);
        const box = await dialog.boundingBox();
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
        expect(await page.locator(flow.input).evaluate((element) => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
        await page.locator(flow.save).scrollIntoViewIfNeeded();
        await expect(page.locator(flow.save)).toBeInViewport({ ratio: 1 });
        expect((await page.locator(flow.save).boundingBox()).height).toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(page.locator(flow.open)).toBeFocused();
      }
    });
  });
}
