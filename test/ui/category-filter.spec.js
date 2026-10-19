import { expect, test } from "@playwright/test";

// 书架分类筛选:维度间 AND、维度内 OR;状态只放 URL(?era=&genre=),刷新与后退都保留。
const VOCAB = {
  eras: [
    { key: "ancient", label: "古风" }, { key: "early-modern", label: "近代" }, { key: "modern", label: "现代" },
    { key: "future", label: "未来" }, { key: "fantasy", label: "架空" },
  ],
  subEras: [
    { key: "ancient-historical", label: "历史古风", era: "ancient" },
    { key: "fantasy-ancient", label: "架空古风", era: "ancient" },
    { key: "fantasy-other", label: "架空奇幻", era: "fantasy" },
  ],
  genres: [
    { key: "sad", label: "苦情" }, { key: "funny", label: "欢脱" }, { key: "sweet", label: "甜宠" },
    { key: "healing", label: "治愈" }, { key: "mystery", label: "悬疑" }, { key: "horror", label: "恐怖" },
    { key: "drama", label: "正剧" }, { key: "passion", label: "虐恋" }, { key: "intrigue", label: "权谋" },
    { key: "daily", label: "日常" }, { key: "mechanic", label: "机制本" },
  ],
  maxGenres: 3,
};

const SHELF = [
  { id: "201", title: "长安雪", tags: { era: "ancient", subEra: "fantasy-ancient", genres: ["sad", "passion"] } },
  { id: "202", title: "宫墙柳", tags: { era: "ancient", subEra: "ancient-historical", genres: ["intrigue"] } },
  { id: "203", title: "便利店的夏天", tags: { era: "modern", subEra: null, genres: ["funny", "daily"] } },
  { id: "204", title: "上海滩旧梦", tags: { era: "early-modern", subEra: null, genres: ["sad"] } },
  { id: "205", title: "星海来信", tags: { era: "future", subEra: null, genres: ["healing"] } },
  { id: "206", title: "还没分类的本", tags: null },
].map((item) => ({ ...item, source: "public-fetch", dialogueCount: 4 }));

const doc = (item) => ({
  id: item.id, title: item.title, description: "", source: "public-fetch",
  roles: [{ name: "甲", colorIndex: 0, lineCount: 2 }, { name: "乙", colorIndex: 1, lineCount: 2 }],
  paragraphs: Array.from({ length: 4 }, (_, i) => ({ id: `${item.id}-${i}`, index: i, type: "dialogue", role: i % 2 ? "乙" : "甲", text: `第 ${i + 1} 句` })),
});

async function mock(page, { isAdmin = false } = {}) {
  const state = { suggestions: [], puts: [] };
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("filter-test")));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    if (pathname === "/api/me") return route.fulfill({ json: { name: "筛选测试", used: 0, limit: 10, isAdmin } });
    if (pathname === "/api/tags/vocabulary") return route.fulfill({ json: VOCAB });
    if (pathname === "/api/scripts" && method === "GET") return route.fulfill({ json: SHELF });
    const sug = pathname.match(/^\/api\/scripts\/([^/]+)\/tag-suggestions$/);
    if (sug && method === "POST") {
      state.suggestions.push({ id: sug[1], body: request.postDataJSON() });
      return route.fulfill({ status: 201, json: { ok: true, replaced: false } });
    }
    const put = pathname.match(/^\/api\/admin\/scripts\/([^/]+)\/tags$/);
    if (put && method === "PUT") {
      const body = request.postDataJSON();
      state.puts.push({ id: put[1], body });
      return route.fulfill({ json: { ok: true, tags: body } });
    }
    const one = pathname.match(/^\/api\/scripts\/([^/]+)$/);
    if (one) return route.fulfill({ json: doc(SHELF.find((s) => s.id === one[1])) });
    if (pathname.startsWith("/api/annotations/")) return route.fulfill({ status: 404, json: { error: "尚未生成标注" } });
    if (pathname.startsWith("/api/analysis/")) return route.fulfill({ json: null });
    return route.fulfill({ status: 418, json: { error: `unexpected ${method} ${pathname}` } });
  });
  return state;
}

const ids = (page) => page.locator("#script-list li[data-id]").evaluateAll((els) => els.map((li) => li.dataset.id).sort());
const chip = (page, dim, value) => page.locator(`#shelf-filter [data-facet="${dim}"][data-value="${value}"]`);

test("era and genre chips combine with AND across and OR within, with faceted counts", async ({ page }) => {
  await mock(page);
  await page.goto("/");
  await expect(page.locator("#script-list li[data-id]")).toHaveCount(6);
  await expect(page.locator("#btn-filter")).toBeHidden(); // 桌面常驻,不需要折叠按钮
  await expect(chip(page, "era", "ancient")).toHaveAttribute("aria-label", "古风,2 本");
  await expect(chip(page, "era", "none")).toHaveAttribute("aria-label", "未分类,1 本");
  await expect(chip(page, "genre", "horror")).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator("#script-list")).toContainText("古风 · 苦情 · 虐恋");

  await chip(page, "era", "ancient").click();
  await expect(chip(page, "era", "ancient")).toHaveAttribute("aria-pressed", "true");
  await expect(chip(page, "era", "ancient")).toBeFocused();
  expect(await ids(page)).toEqual(["201", "202"]);
  await expect(page.locator("#shelf-count")).toHaveText("2 / 6");
  await expect(page.locator("#omni-hint")).toHaveText("筛选「古风」:2 个");
  await expect(page).toHaveURL(/\?era=ancient$/);

  await chip(page, "era", "early-modern").click(); // 维度内 OR
  expect(await ids(page)).toEqual(["201", "202", "204"]);
  // 类型的计数只受另一维度(时代)约束
  await expect(chip(page, "genre", "sad")).toHaveAttribute("aria-label", "苦情,2 本");
  await chip(page, "genre", "sad").click(); // 维度间 AND
  expect(await ids(page)).toEqual(["201", "204"]);
  await expect(page).toHaveURL(/\?era=ancient,early-modern&genre=sad$/);

  // 搜索叠加在筛选上;本号精确查找绕过筛选
  const input = page.locator("#script-url");
  await input.fill("长安");
  await expect(page.locator("#omni-hint")).toContainText("找到 1 个");
  await input.fill("便利店");
  await expect(page.locator("#omni-hint")).toHaveText("当前筛选下没有匹配,全部书架里有 1 个");
  await input.fill("203");
  await expect(page.locator("#omni-hint")).toContainText("已在书架(不在当前筛选内)");
  await input.fill("");

  await page.locator("#shelf-filter .facet-clear").click();
  await expect(page.locator("#script-list li[data-id]")).toHaveCount(6);
  await expect(page).toHaveURL(/\/$/);
});

test("filter state lives in the URL and survives reload and back from the reader", async ({ page }) => {
  await mock(page);
  await page.goto("/?genre=sad,none&era=bogus");
  await expect.poll(() => ids(page)).toEqual(["201", "204", "206"]);
  await expect(chip(page, "genre", "none")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#continue-card")).toBeHidden();

  await page.reload();
  await expect.poll(() => ids(page)).toEqual(["201", "204", "206"]);

  await page.locator('#script-list li[data-id="204"] a.grow').click();
  await expect(page.locator("#reader-title")).toHaveText("上海滩旧梦");
  await expect(page).toHaveURL(/\?genre=sad,none#204$/);
  await page.goBack();
  await expect.poll(() => ids(page)).toEqual(["201", "204", "206"]);
  await expect(chip(page, "genre", "sad")).toHaveAttribute("aria-pressed", "true");
});

test("empty filtered shelf offers to clear the filter", async ({ page }) => {
  await mock(page);
  await page.goto("/?era=future&genre=sad");
  await expect(page.locator("#script-list li.empty")).toContainText("没有「未来 · 苦情」的剧本");
  await page.locator("#script-list li.empty").getByRole("button", { name: "清除筛选" }).click();
  await expect(page.locator("#script-list li[data-id]")).toHaveCount(6);
});

test("on phones the filter collapses behind a 筛选 toggle with a count badge", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mock(page);
  await page.goto("/?era=modern");
  const toggle = page.locator("#btn-filter");
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveText("筛选 · 1");
  await expect(toggle).toHaveAttribute("aria-label", "筛选,已选 1 项");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#shelf-filter")).toBeHidden();
  expect(await ids(page)).toEqual(["203"]);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#shelf-filter")).toBeVisible();
  await chip(page, "era", "future").click();
  expect(await ids(page)).toEqual(["203", "205"]);
  await expect(page.locator("#shelf-filter")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test.describe("touch phones", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("tapping the 筛选 toggle leaves no thick halo: hit-area border stays transparent, no outline", async ({ page }) => {
    await mock(page);
    await page.goto("/?era=ancient");
    const toggle = page.locator("#btn-filter");
    const look = () => toggle.evaluate((e) => {
      const c = getComputedStyle(e);
      return { clip: c.backgroundClip, border: c.borderTopColor, borderW: c.borderTopWidth, outline: c.outlineStyle, shadow: c.boxShadow, tap: c.getPropertyValue("-webkit-tap-highlight-color") };
    });
    const idle = await look();
    expect(idle.borderW).toBe("6px"); // 透明大边框只是点击区
    expect(idle.border).toBe("rgba(0, 0, 0, 0)");
    expect(idle.tap).toBe("rgba(0, 0, 0, 0)");
    await toggle.tap();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const open = await look();
    expect(open.border).toBe("rgba(0, 0, 0, 0)");
    expect(open.clip).toBe("padding-box"); // 底色不铺进透明点击区
    expect(open.outline).toBe("none");
    expect(open.shadow).toMatch(/inset$|^inset| 0px 0px 0px 1px/); // 最多一圈 1px 细线
    expect(open.shadow).not.toMatch(/ [2-9]px inset| \d{2}px/);
    await toggle.tap();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect((await look()).border).toBe("rgba(0, 0, 0, 0)");
  });
});

test("readers suggest tag fixes from the reader menu; genres cap at three", async ({ page }) => {
  const state = await mock(page);
  await page.goto("/#203");
  await expect(page.locator("#reader-title")).toHaveText("便利店的夏天");
  await page.locator("#btn-more").click();
  await page.getByRole("button", { name: "标签纠错…" }).click();
  const dialog = page.getByRole("dialog", { name: "标签纠错" });
  await expect(dialog.getByRole("radio", { name: "现代" })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "欢脱" })).toBeChecked();
  await dialog.getByRole("radio", { name: "近代" }).check();
  await dialog.getByRole("checkbox", { name: "治愈" }).check();
  await expect(dialog.getByRole("checkbox", { name: "苦情" })).toBeDisabled(); // 已选 3 个
  await dialog.getByRole("textbox").fill("其实是民国背景");
  await dialog.getByRole("button", { name: "提交建议" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("#status")).toContainText("标签建议已提交");
  expect(state.suggestions).toEqual([{ id: "203", body: { era: "early-modern", subEra: null, genres: ["funny", "healing", "daily"], note: "其实是民国背景" } }]);
});

test("admins edit tags directly from the reader menu", async ({ page }) => {
  const state = await mock(page, { isAdmin: true });
  await page.goto("/#205");
  await expect(page.locator("#reader-title")).toHaveText("星海来信");
  await page.locator("#btn-more").click();
  await page.getByRole("button", { name: "编辑标签…" }).click();
  const dialog = page.getByRole("dialog", { name: "编辑标签" });
  await dialog.getByRole("radio", { name: "架空" }).check();
  await dialog.getByRole("radio", { name: "架空奇幻" }).check();
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(page.locator("#status")).toContainText("标签已保存");
  expect(state.puts).toEqual([{ id: "205", body: { era: "fantasy", subEra: "fantasy-other", genres: ["healing"] } }]);
});
