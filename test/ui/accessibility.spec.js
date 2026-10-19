import { expect, test } from "@playwright/test";

const denseRoleNames = ["林夏", "周野", "顾言", "苏棠", "陈默", "许宁", "沈川", "旁白"];
const denseParagraphs = Array.from({ length: 96 }, (_, index) => ({
  id: `dense-line-${index + 1}`,
  index,
  type: index % 8 === 0 ? "narration" : "dialogue",
  role: index % 8 === 0 ? undefined : denseRoleNames[index % denseRoleNames.length],
  text: index % 8 === 0
    ? `第${Math.floor(index / 8) + 1}场，雨声压住了走廊尽头的脚步。`
    : `这是第${index + 1}句用于移动端排版回归的台词，需要模拟真实剧本的阅读密度。`,
}));

const scripts = [
  {
    id: "alpha",
    title: "先打开的甲本",
    dialogueCount: 1,
    source: "upload",
    hasAnnotations: true,
    maybeTruncated: false,
  },
  {
    id: "beta",
    title: "后打开的乙本",
    dialogueCount: 1,
    source: "upload",
    hasAnnotations: false,
    maybeTruncated: false,
  },
  {
    id: "dense",
    title: "移动端长剧本排版回归",
    dialogueCount: denseParagraphs.filter((paragraph) => paragraph.type === "dialogue").length,
    source: "upload",
    hasAnnotations: false,
    maybeTruncated: false,
  },
];

const drawerScripts = Array.from({ length: 36 }, (_, index) => ({
  id: `drawer-${index + 1}`,
  title: `移动端抽屉超长剧本标题第${index + 1}本用于验证标题省略删除按钮与独立滚动不会互相挤压即使标题继续描述人物关系故事背景和演绎注意事项也只能稳定显示两行`,
  dialogueCount: 100 + index,
  source: "upload",
  hasAnnotations: index % 3 === 0,
  maybeTruncated: false,
}));

const docs = {
  alpha: {
    id: "alpha",
    title: "先打开的甲本",
    description: "用于无障碍交互回归。",
    source: "upload",
    roles: [{ name: "甲", colorIndex: 0, lineCount: 1 }],
    paragraphs: [{ id: "alpha-line", index: 0, type: "dialogue", role: "甲", text: "这是甲本台词。" }],
  },
  beta: {
    id: "beta",
    title: "后打开的乙本",
    description: "用于验证每个书架标题都是链接。",
    source: "upload",
    roles: [{ name: "乙", colorIndex: 1, lineCount: 1 }],
    paragraphs: [{ id: "beta-line", index: 0, type: "dialogue", role: "乙", text: "这是乙本台词。" }],
  },
  dense: {
    id: "dense",
    title: "移动端长剧本排版回归",
    description: "用于验证多角色长剧本打开后，首屏仍然优先展示正文。",
    source: "upload",
    roles: denseRoleNames.map((name, colorIndex) => ({ name, colorIndex, lineCount: 12 })),
    paragraphs: denseParagraphs,
  },
};

const cachedAnnotation = {
  performance: "先压住情绪，再把重音落在句尾",
  scene: "门外脚步声正在靠近",
  subtext: "表面镇定，实际担心秘密暴露",
};

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function installSession(page, { collapsed = false } = {}) {
  await page.addInitScript(({ collapsed: initialCollapsed }) => {
    localStorage.setItem("pia.token", JSON.stringify("accessibility-test-token"));
    localStorage.setItem("pia.annPrefs", JSON.stringify({
      performance: true,
      scene: true,
      subtext: true,
      collapsed: initialCollapsed,
    }));
  }, { collapsed });
}

async function mockAuthenticatedApi(page, {
  library = scripts,
  bookmarkletImportEnabled = false,
} = {}) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();

    if (pathname === "/api/me" && method === "GET") {
      return json(route, {
        name: "无障碍测试用户",
        used: 0,
        limit: 10,
        bookmarkletImportEnabled,
        bookmarklet: { status: "none", expiresAt: null },
      });
    }
    if (pathname === "/api/scripts" && method === "GET") return json(route, library);

    const scriptMatch = pathname.match(/^\/api\/scripts\/([^/]+)$/);
    if (scriptMatch && method === "GET") {
      const doc = docs[decodeURIComponent(scriptMatch[1])];
      return doc
        ? json(route, doc)
        : json(route, { error: `unknown script: ${scriptMatch[1]}` }, 404);
    }

    const annotationMatch = pathname.match(/^\/api\/annotations\/([^/]+)$/);
    if (annotationMatch && method === "GET") {
      const id = decodeURIComponent(annotationMatch[1]);
      return json(route, id === "alpha"
        ? { items: { "alpha-line": cachedAnnotation }, skipped: [], complete: true }
        : { items: {}, skipped: [], complete: false });
    }

    if (/^\/api\/analysis\/[^/]+$/.test(pathname) && method === "GET") {
      return json(route, null);
    }

    return json(route, { error: `unexpected mocked API request: ${method} ${pathname}` }, 418);
  });
}

async function openScriptFromLibrary(page, id) {
  const item = page.locator(`#script-list li[data-id="${id}"]`);
  const link = item.getByRole("link");
  await expect(link).toBeVisible();
  await link.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#reader-title")).toHaveText(docs[id].title);
  await expect(page).toHaveURL(new RegExp(`#${id}$`));
}

async function openScriptByHash(page, id) {
  await page.goto(`/#${id}`);
  await expect(page.locator("#reader-title")).toHaveText(docs[id].title);
  await expect(page).toHaveURL(new RegExp(`#${id}$`));
}

test("unauthenticated login gate is a modal dialog that traps focus", async ({ page }) => {
  await page.route("**/api/**", (route) => json(route, { error: "未登录" }, 401));
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto("/");

  const gate = page.locator("#login-gate");
  await expect(gate).toBeVisible();
  expect(await gate.evaluate((element) => element instanceof HTMLDialogElement)).toBe(true);
  expect(await gate.evaluate((element) => element.open && element.matches(":modal"))).toBe(true);
  expect(await gate.evaluate((element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return {
      borderWidth: style.borderWidth,
      inset: [rect.left, rect.top, rect.right, rect.bottom],
    };
  })).toEqual({ borderWidth: "0px", inset: [0, 0, 390, 844] });

  const backgroundAcceptedFocus = await page.evaluate(() => {
    const main = document.querySelector("#main");
    main.tabIndex = 0;
    main.focus();
    return document.activeElement === main;
  });
  expect(backgroundAcceptedFocus).toBe(false);
  expect(await gate.evaluate((element) => element.contains(document.activeElement))).toBe(true);

  await page.locator("#login-username").focus();
  for (let index = 0; index < 8; index += 1) {
    await page.keyboard.press(index % 3 === 0 ? "Shift+Tab" : "Tab");
    expect(await gate.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
});

test("admin login gate is modal and cannot be dismissed with Escape", async ({ page }) => {
  await page.route("**/api/**", (route) => json(route, { error: "需要管理员账号" }, 401));

  await page.goto("/admin.html");

  const gate = page.locator("#login-gate");
  await expect(gate).toBeVisible();
  await expect(page.locator("#panels")).toBeHidden();
  expect(await gate.evaluate((element) => element instanceof HTMLDialogElement)).toBe(true);
  expect(await gate.evaluate((element) => element.open && element.matches(":modal"))).toBe(true);

  await page.keyboard.press("Escape");
  await expect(gate).toBeVisible();
  await page.locator("#login-username").focus();
  for (let index = 0; index < 8; index += 1) {
    await page.keyboard.press(index % 3 === 0 ? "Shift+Tab" : "Tab");
    expect(await gate.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
});

test("library titles are real hash links and delete buttons include the script title", async ({ page }) => {
  await installSession(page);
  await mockAuthenticatedApi(page);
  await page.goto("/");

  for (const script of scripts) {
    const item = page.locator(`#script-list li[data-id="${script.id}"]`);
    const link = item.getByRole("link");
    await expect(link).toHaveAttribute("href", `#${script.id}`);
    await expect(link).toHaveAccessibleName(new RegExp(script.title));
    await expect(item.getByRole("button")).toHaveAccessibleName(new RegExp(script.title));
  }

  await openScriptFromLibrary(page, "alpha");
});

test("the phone analysis sheet is modal, takes focus, and Escape returns it to the trigger", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installSession(page);
  await mockAuthenticatedApi(page);
  await openScriptByHash(page, "alpha");

  const trigger = page.locator("#btn-analysis");
  const panel = page.locator("#analysis-panel");
  await expect(trigger).toHaveAttribute("aria-controls", "analysis-panel");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(panel).not.toBeInViewport();

  await trigger.click();

  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(panel).toHaveAttribute("role", "dialog");
  await expect(panel).toHaveAttribute("aria-modal", "true");
  await expect(page.locator("#analysis-heading")).toBeFocused();
  await expect(panel).toBeInViewport();
  expect(await page.locator("#reader-col").evaluate((element) => element.inert)).toBe(true);
  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press(index % 3 === 0 ? "Shift+Tab" : "Tab");
    expect(await panel.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }

  await page.keyboard.press("Escape");

  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(panel).not.toHaveAttribute("role", "dialog");
  expect(await page.locator("#reader-col").evaluate((element) => element.inert)).toBe(false);
  await expect(trigger).toBeFocused();

  // 点遮罩也能关
  await trigger.click();
  await page.mouse.click(20, 120);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
});

test("toolbar menus open on demand, close on Escape or outside click, and return focus", async ({ page }) => {
  await installSession(page);
  await mockAuthenticatedApi(page);
  await openScriptByHash(page, "alpha");

  for (const [buttonId, panelId] of [["btn-display", "display-panel"], ["btn-more", "more-menu"]]) {
    const button = page.locator("#" + buttonId);
    const panel = page.locator("#" + panelId);
    await expect(panel).toBeHidden();
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(button).toHaveAttribute("aria-expanded", "true");
    await expect(panel).toBeVisible();
    expect(await panel.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await expect(button).toBeFocused();

    await button.click();
    await expect(panel).toBeVisible();
    await page.locator("#reader-title").click();
    await expect(panel).toBeHidden();
  }
});

test("export uses a native modal dialog and Escape returns focus to the menu button", async ({ page }) => {
  await installSession(page);
  await mockAuthenticatedApi(page);
  await openScriptByHash(page, "alpha");

  const menuButton = page.locator("#btn-more");
  await menuButton.click();
  await page.locator("#btn-print").click();

  const dialog = page.getByRole("dialog", { name: "导出 PDF 设置" });
  await expect(dialog).toBeVisible();
  await expect(page.locator("#more-menu")).toBeHidden();
  expect(await dialog.evaluate((element) => element instanceof HTMLDialogElement)).toBe(true);
  expect(await dialog.evaluate((element) => element.open && element.matches(":modal"))).toBe(true);
  expect(await dialog.evaluate((element) => ({
    borderWidth: getComputedStyle(element).borderWidth,
    background: getComputedStyle(element).backgroundColor,
  }))).toEqual({ borderWidth: "0px", background: "rgba(0, 0, 0, 0)" });

  for (let index = 0; index < 16; index += 1) {
    await page.keyboard.press(index % 5 === 0 ? "Shift+Tab" : "Tab");
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }

  await page.keyboard.press("Escape");

  await expect(dialog).not.toBeVisible();
  await expect(menuButton).toBeFocused();
});

test("regeneration prompt traps focus and restores its trigger on Escape", async ({ page }) => {
  await installSession(page);
  await mockAuthenticatedApi(page);
  await openScriptByHash(page, "alpha");

  const menuButton = page.locator("#btn-more");
  await menuButton.click();
  await page.locator("#btn-reannotate").click();

  const dialog = page.getByRole("dialog", { name: "补充改进建议" });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((element) => element instanceof HTMLDialogElement)).toBe(true);
  expect(await dialog.evaluate((element) => ({
    borderWidth: getComputedStyle(element).borderWidth,
    background: getComputedStyle(element).backgroundColor,
  }))).toEqual({ borderWidth: "0px", background: "rgba(0, 0, 0, 0)" });
  for (let index = 0; index < 8; index += 1) {
    await page.keyboard.press(index % 3 === 0 ? "Shift+Tab" : "Tab");
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }

  await page.keyboard.press("Escape");

  await expect(dialog).not.toBeVisible();
  await expect(menuButton).toBeFocused();
});

test("while folded, the dialogue line itself toggles its annotation (no separate arrow button)", async ({ page }) => {
  await installSession(page, { collapsed: true });
  await mockAuthenticatedApi(page);
  await openScriptByHash(page, "alpha");

  const dialogue = page.locator('#reader [data-pid="alpha-line"]');
  const bar = page.locator("#reader .ann-bar");

  await expect(page.locator("#reader .ann-toggle")).toHaveCount(0);
  await expect(bar).toBeHidden();
  await expect(dialogue).toHaveAttribute("role", "button");
  await expect(dialogue).toHaveAttribute("tabindex", "0");
  await expect(dialogue).toHaveAttribute("aria-expanded", "false");
  await expect(dialogue).toHaveAttribute("aria-controls", await bar.getAttribute("id"));
  // 外观和普通台词一样:没有行尾三角、不变光标、没有悬停提示
  await expect(dialogue).not.toHaveCSS("cursor", "pointer");
  await expect(dialogue).not.toHaveAttribute("title");
  expect(await dialogue.evaluate((e) => getComputedStyle(e, "::after").content)).toBe("none");
  const look = (loc) => loc.evaluate((e) => {
    const c = getComputedStyle(e);
    return [c.backgroundColor, c.boxShadow, c.color, c.outlineStyle, c.transform, c.getPropertyValue("-webkit-tap-highlight-color")];
  });
  const idle = await look(dialogue);
  expect(idle[5]).toBe("rgba(0, 0, 0, 0)");
  await dialogue.hover();
  expect(await look(dialogue)).toEqual(idle);

  // 鼠标:点一下展开，再点收起;鼠标点击不出焦点框，也没有按下态
  await page.mouse.move(0, 0);
  const box = await dialogue.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  expect(await look(dialogue)).toEqual(idle);
  await page.mouse.up();
  await expect(bar).toBeVisible();
  await expect(dialogue).toBeFocused();
  await expect(dialogue).toHaveCSS("outline-style", "none");
  await expect(dialogue).toHaveAttribute("aria-expanded", "true");
  await dialogue.click();
  await expect(bar).toBeHidden();

  // 键盘:Tab 聚焦后 Enter / 空格切换
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(dialogue).toBeFocused();
  await expect(dialogue).toHaveCSS("outline-style", "solid"); // 键盘聚焦保留焦点框
  await page.keyboard.press("Enter");
  await expect(bar).toBeVisible();
  await page.keyboard.press(" ");
  await expect(bar).toBeHidden();
  await expect(dialogue).toBeFocused();

  // 在台词里选文字时不切换
  await dialogue.evaluate((line) => {
    const text = line.querySelector(".text");
    const range = document.createRange();
    range.selectNodeContents(text);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await dialogue.locator(".text").dispatchEvent("click");
  await expect(bar).toBeHidden();
  await page.evaluate(() => getSelection().removeAllRanges());

  // 取消折叠后，台词行恢复成普通文本
  await page.locator("#btn-display").click();
  await page.locator("#toggle-collapse").uncheck();
  await expect(bar).toBeVisible();
  await expect(dialogue).not.toHaveAttribute("role", "button");
  await expect(dialogue).not.toHaveAttribute("tabindex");
  await expect(dialogue).not.toHaveAttribute("aria-expanded");
});

test("analysis is a side column on wide screens and an on-demand sheet on narrower ones", async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 900 });
  await installSession(page);
  await mockAuthenticatedApi(page);
  await openScriptByHash(page, "alpha");
  await expect(page.locator("#analysis-body .analysis-empty")).toHaveCount(1);

  expect(await page.locator("#content").evaluate((element) =>
    [...element.children].map((child) => child.id),
  )).toEqual(["reader-col", "analysis-panel"]);
  for (const width of [375, 768, 980, 1179, 1180, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
    const layout = await page.evaluate(() => {
      const header = document.querySelector("#reader-header").getBoundingClientRect();
      const reader = document.querySelector("#reader").getBoundingClientRect();
      const analysis = document.querySelector("#analysis-panel").getBoundingClientRect();
      return {
        header: { top: header.top, bottom: header.bottom, right: header.right },
        analysis: { top: analysis.top, left: analysis.left },
        reader: { top: reader.top },
        pageWidth: document.documentElement.scrollWidth,
        viewportWidth: innerWidth,
      };
    });
    expect(layout.pageWidth).toBeLessThanOrEqual(layout.viewportWidth + 1);
    expect(layout.reader.top).toBeGreaterThanOrEqual(layout.header.bottom - 1);
    await expect(page.locator("#reader-header")).toBeVisible();
    await expect(page.locator("#reader")).toBeVisible();
    if (width >= 1180) {
      // 宽屏:分析栏与正文并排,顶边对齐
      await expect(page.locator("#analysis-panel")).toBeVisible();
      expect(Math.abs(layout.header.top - layout.analysis.top)).toBeLessThanOrEqual(1);
      expect(layout.analysis.left).toBeGreaterThan(layout.header.right);
    } else {
      // 窄一些:不挤正文,点「分析」才从侧边/底部滑出
      await expect(page.locator("#analysis-panel")).not.toBeInViewport();
      await page.locator("#btn-analysis").click();
      await expect(page.locator("#analysis-panel")).toBeInViewport();
      await page.keyboard.press("Escape");
      await expect(page.locator("#btn-analysis")).toHaveAttribute("aria-expanded", "false");
    }
  }

  // 宽屏收起分析栏后记住选择,刷新不再展开
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator("#analysis-close").click();
  await expect(page.locator("#analysis-panel")).toBeHidden();
  await page.reload();
  await expect(page.locator("#reader-title")).toHaveText(docs.alpha.title);
  await expect(page.locator("#analysis-panel")).toBeHidden();
  await page.locator("#btn-analysis").click();
  await expect(page.locator("#analysis-panel")).toBeVisible();
});

test("mobile status feedback stays above the analysis sheet", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installSession(page);
  await mockAuthenticatedApi(page);
  await openScriptByHash(page, "alpha");

  await page.locator("#btn-analysis").click();
  await page.locator("#analysis-body").getByRole("button", { name: "生成分析", exact: true }).click();

  const status = page.locator("#status");
  await expect(status).toContainText("生成失败");
  await expect(status).toBeVisible();
  expect(await status.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return rect.right > 0 && rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight;
  })).toBe(true);
  const layers = await page.evaluate(() => ({
    status: Number.parseInt(getComputedStyle(document.querySelector("#status")).zIndex, 10),
    mask: Number.parseInt(getComputedStyle(document.querySelector("#sheet-mask")).zIndex, 10),
    sheet: Number.parseInt(getComputedStyle(document.querySelector("#analysis-panel")).zIndex, 10),
  }));
  expect(layers.status).toBeGreaterThan(layers.mask);
  expect(layers.status).toBeGreaterThan(layers.sheet);
});
