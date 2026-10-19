import { expect, test } from "@playwright/test";

// AI 写作可能性:已有判断直接展示;旧分析只给按钮,点击才 POST …/ai-style(不自动调用模型)。
const doc = {
  id: "aistyle", title: "风格判断", source: "upload", description: "",
  roles: [{ name: "甲", colorIndex: 0, lineCount: 3 }],
  paragraphs: [0, 1, 2].map((index) => ({ id: `aistyle-${index}`, index, type: "dialogue", role: "甲", text: `第${index + 1}句台词。` })),
};
const analysis = {
  overview: "简介。", characters: [], performanceTips: ["建议。"], overallScore: 70, scoreComment: "评语。",
  aiProbability: 20, aiReason: "少量疑点。",
  aiAssessment: { version: 2, status: "assessed", scope: "undetermined", evidence: [], counterEvidence: [], limitations: [] },
};
const style = (score) => ({
  version: 1, score, samples: [score - 4, score, score + 3], generatedAt: "2026-10-19T00:00:00.000Z",
  aiCues: [{ cue: "<b>全篇质地均匀</b>", quote: "第1句台词。" }], humanCues: [{ cue: "有不规范标点", quote: "" }],
});

async function openReader(page, data, onPost) {
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("aistyle-test")));
  const posts = [];
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/me") return route.fulfill({ json: { name: "测试", used: 0, limit: 10, bookmarkletImportEnabled: false } });
    if (path === "/api/scripts") return route.fulfill({ json: [{ id: doc.id, title: doc.title, source: doc.source, dialogueCount: 3 }] });
    if (path === `/api/scripts/${doc.id}`) return route.fulfill({ json: doc });
    if (path === `/api/annotations/${doc.id}`) return route.fulfill({ status: 404, json: { error: "尚未生成标注" } });
    if (path === `/api/analysis/${doc.id}` && request.method() === "GET") return route.fulfill({ json: data });
    if (path === `/api/analysis/${doc.id}/ai-style` && request.method() === "POST") {
      posts.push(path);
      return route.fulfill({ json: await onPost() });
    }
    return route.fulfill({ status: 418, json: { error: `unexpected ${request.method()} ${path}` } });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/#${doc.id}`);
  await expect(page.locator("#analysis-body .analysis-content")).toBeAttached();
  if (await page.locator("#btn-analysis").getAttribute("aria-expanded") !== "true") await page.locator("#btn-analysis").click();
  return posts;
}

test("已有 AI 写作判断:显示中位分、档位、各次评分,模型文本按纯文本渲染", async ({ page }) => {
  const posts = await openReader(page, { ...analysis, aiStyle: style(84) }, () => ({}));
  const stat = page.locator(".ai-stat").nth(2);
  await expect(stat).toContainText("AI 写作可能性");
  await expect(stat.locator(".ai-num")).toHaveText("84");
  await expect(page.locator('[data-ai-style="84"]')).toHaveText("AI 写作可能性：较像 AI 主体生成");
  await expect(page.locator("#analysis-body")).toContainText("独立评估 3 次：80 / 84 / 87，取中位数。");
  await expect(page.locator("#analysis-body")).toContainText("<b>全篇质地均匀</b>");
  await expect(page.locator("#analysis-body b")).toHaveCount(0);
  await expect(page.locator("#btn-ai-style")).toHaveCount(0);
  // 证据型痕迹指数仍在原位
  await expect(page.locator(".ai-stat").nth(1)).toContainText("AI 痕迹指数");
  expect(posts).toEqual([]);
});

test("旧分析没有判断:打开不调用模型,确认后才补算并就地展示", async ({ page }) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const posts = await openReader(page, analysis, async () => { await gate; return { aiStyle: style(22) }; });
  await expect(page.locator(".ai-stat").nth(2).locator(".ai-num")).toHaveText("—");
  const button = page.locator("#btn-ai-style");
  await expect(button).toHaveText("评估 AI 写作可能性");
  await page.waitForTimeout(300);
  expect(posts).toEqual([]);

  page.once("dialog", (dialog) => dialog.dismiss());
  await button.click();
  await page.waitForTimeout(200);
  expect(posts).toEqual([]);

  page.once("dialog", (dialog) => dialog.accept());
  await button.click();
  await expect(page.locator("#btn-ai-style")).toHaveText("评估中…");
  release();
  await expect(page.locator(".ai-stat").nth(2).locator(".ai-num")).toHaveText("22");
  await expect(page.locator('[data-ai-style="22"]')).toHaveText("AI 写作可能性：未见明显 AI 写作特征");
  await expect(page.locator("#btn-ai-style")).toHaveCount(0);
  expect(posts).toHaveLength(1);
});
