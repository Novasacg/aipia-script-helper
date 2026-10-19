import { expect, test } from "@playwright/test";

// 后台「剧本管理」:标签建议审核(采纳/驳回,人工改过时确认覆盖)+ 表格内编辑标签与按分类筛选。
const VOCAB = {
  eras: [{ key: "ancient", label: "古风" }, { key: "modern", label: "现代" }, { key: "fantasy", label: "架空" }],
  subEras: [{ key: "fantasy-ancient", label: "架空古风", era: "ancient" }, { key: "fantasy-other", label: "架空奇幻", era: "fantasy" }],
  genres: [{ key: "sad", label: "苦情" }, { key: "funny", label: "欢脱" }, { key: "daily", label: "日常" }, { key: "healing", label: "治愈" }],
  maxGenres: 3,
};

async function openAdmin(page) {
  const calls = [];
  const scripts = [
    { id: "301", title: "长安雪", source: "public-fetch", dialogueCount: 10, fetchedAt: "2026-10-01T00:00:00Z", tags: { era: "ancient", subEra: null, genres: ["sad"] } },
    { id: "302", title: "便利店", source: "public-fetch", dialogueCount: 8, fetchedAt: "2026-10-02T00:00:00Z", tags: null },
  ];
  let suggestions = [
    { scriptId: "301", sugId: "reader", title: "长安雪", deleted: false, userName: "读者甲", note: "明显是现代", status: "pending",
      createdAt: "2026-10-18T00:00:00Z", updatedAt: "2026-10-18T00:00:00Z",
      suggested: { era: "modern", subEra: null, genres: ["funny"] }, current: { era: "ancient", subEra: null, genres: ["sad"] } },
    { scriptId: "302", sugId: "other", title: "便利店", deleted: false, userName: "读者乙", note: "", status: "pending",
      createdAt: "2026-10-18T00:00:00Z", updatedAt: "2026-10-18T00:00:00Z",
      suggested: { era: "modern", subEra: null, genres: ["daily"] }, current: null },
  ];
  await page.addInitScript(() => localStorage.setItem("pia.adminSession", "tags-fixture"));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    calls.push(`${method} ${path}${url.search}`);
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/api/me") return json({ name: "管理员", isAdmin: true });
    if (path === "/api/tags/vocabulary") return json(VOCAB);
    if (path === "/api/admin/scripts") return json(scripts);
    if (path === "/api/admin/tag-suggestions") return json({ items: suggestions });
    const review = path.match(/^\/api\/admin\/tag-suggestions\/([^/]+)\/([^/]+)\/(accept|reject)$/);
    if (review) {
      if (review[3] === "accept" && review[1] === "301" && url.searchParams.get("force") !== "1") {
        return json({ error: "提交建议后标签已被人工修改", code: "tags_changed" }, 409);
      }
      suggestions = suggestions.filter((s) => s.scriptId !== review[1]);
      if (review[3] === "accept") scripts.find((s) => s.id === review[1]).tags = { era: "modern", subEra: null, genres: ["funny"] };
      return json({ ok: true });
    }
    const put = path.match(/^\/api\/admin\/scripts\/([^/]+)\/tags$/);
    if (put && method === "PUT") return json({ ok: true, tags: request.postDataJSON() });
    if (path === "/api/admin/overview") return json({ scriptCount: 2, annotationCount: 0, analysisCount: 0, userCount: 1, providerCount: 0, presetCount: 0, models: [], todayUsage: [] });
    if (path === "/api/admin/settings") return json({ providers: [], presets: [], tasks: [], assignments: {}, defaultPreset: null, envDefaults: {} });
    return json([]);
  });
  await page.goto("/admin.html#scripts");
  await expect(page.locator("#tag-sug-table tbody tr")).toHaveCount(2);
  return calls;
}

test("admins accept or reject tag suggestions, confirming before overriding a manual edit", async ({ page }) => {
  const calls = await openAdmin(page);
  await expect(page.locator("#tag-sug-count")).toHaveText("2 条待审");
  const first = page.locator("#tag-sug-table tbody tr").first();
  await expect(first).toContainText("古风 · 苦情");
  await expect(first).toContainText("现代 · 欢脱");
  await expect(first).toContainText("读者甲");

  page.once("dialog", (dialog) => {
    expect(dialog.message()).toContain("被人工改过");
    void dialog.accept();
  });
  await first.getByRole("button", { name: "采纳《长安雪》的标签建议" }).click();
  await expect(page.locator("#tag-sug-table tbody tr")).toHaveCount(1);
  expect(calls).toContain("POST /api/admin/tag-suggestions/301/reader/accept");
  expect(calls).toContain("POST /api/admin/tag-suggestions/301/reader/accept?force=1");
  await expect(page.locator("#admin-script-table tbody tr").first()).toContainText("现代 · 欢脱");

  await page.getByRole("button", { name: "驳回《便利店》的标签建议" }).click();
  await expect(page.locator("#tag-sug-table tbody")).toContainText("暂无待审核的标签建议");
});

test("the script table filters by era/genre and edits tags inline", async ({ page }) => {
  await openAdmin(page);
  await expect(page.locator("#admin-script-table tbody tr")).toHaveCount(2);
  await page.locator("#script-era").selectOption("none");
  await expect(page.locator("#admin-script-table tbody tr")).toHaveCount(1);
  await expect(page.locator("#admin-script-table tbody tr")).toContainText("未分类");
  await page.locator("#script-era").selectOption("");

  await page.getByRole("button", { name: "编辑《便利店》的标签" }).click();
  const dialog = page.getByRole("dialog", { name: "编辑标签" });
  await dialog.getByRole("radio", { name: "现代" }).check();
  await dialog.getByRole("checkbox", { name: "日常" }).check();
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(page.locator("#admin-script-table tbody tr").nth(1)).toContainText("现代 · 日常");
  await page.locator("#script-genre").selectOption("daily");
  await expect(page.locator("#admin-script-table tbody tr")).toHaveCount(1);
});
