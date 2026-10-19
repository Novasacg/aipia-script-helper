import { expect, test } from "@playwright/test";

const doc = {
  id: "assessment", title: "雨夜来信", source: "upload", description: "一封信改变了两人的选择。",
  roles: [{ name: "林夏", colorIndex: 0, lineCount: 79 }],
  paragraphs: Array.from({ length: 80 }, (_, index) => ({
    id: `assessment-${index}`, index, type: index === 65 ? "sound" : "dialogue",
    ...(index === 65 ? {} : { role: "林夏" }),
    text: index === 65 ? "预录人声：那封信其实已经交到了他手中。" : `第${index + 1}句：我们等雨停，再把那封信读完。`,
  })),
};
const reference = { index: 65, paragraphId: "assessment-65", quote: doc.paragraphs[65].text };
const base = {
  overview: "两位旧友在雨夜重逢。", characters: [{ name: "林夏", profile: "想读完旧信。" }],
  performanceTips: ["先听清对方的回答。"], overallScore: 82, scoreComment: "人物关系清楚。",
  aiProbability: 65, aiReason: "不同段落之间有需要核对的衔接。",
  aiAssessment: {
    version: 2, status: "assessed", scope: "distributed",
    evidence: [{ kind: "context_break", explanation: "前后的持信状态需要复核。", alternative: "也可能省略了幕间交接。", verdict: "unexplained", refs: [reference] }],
    counterEvidence: [{ kind: "interaction_loop", claim: "人物只是反复表态，没有采取新行动。", explanation: "两人因信件采取了不同的行动。",
      limitation: "这不能排除其他段落仍有重复表态。", refs: [{ index: 10, paragraphId: "assessment-10", quote: doc.paragraphs[10].text }] }],
    limitations: ["仅凭正文无法确认创作来源。"],
  },
};

async function openReader(page, analysis = base) {
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("assessment-test")));
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/me") return route.fulfill({ json: { name: "阅读测试", used: 0, limit: 10, bookmarkletImportEnabled: false } });
    if (path === "/api/scripts") return route.fulfill({ json: [{ id: doc.id, title: doc.title, source: doc.source, dialogueCount: 79 }] });
    if (path === "/api/scripts/assessment") return route.fulfill({ json: doc });
    if (path === "/api/annotations/assessment") return route.fulfill({ json: { items: {}, complete: false } });
    if (path === "/api/analysis/assessment") return route.fulfill({ json: analysis });
    return route.fulfill({ status: 404, json: { error: path } });
  });
  await page.goto("/#assessment");
  await expect(page.locator("#analysis-body .analysis-content")).toBeAttached();
  if (await page.locator("#btn-analysis").getAttribute("aria-expanded") !== "true") {
    await page.locator("#btn-analysis").click();
  }
}

test("insufficient assessment displays no numeric index or low-trace conclusion", async ({ page }) => {
  await openReader(page, { ...base, aiProbability: null, aiReason: "材料不足，暂不判断。", aiAssessment: { ...base.aiAssessment, status: "insufficient", scope: "undetermined", evidence: [], counterEvidence: [] } });
  await expect(page.locator(".ai-stat").nth(1).locator(".ai-num")).toHaveText("—");
  await expect(page.locator(".ai-verdict")).toHaveText("证据不足");
  await expect(page.locator("#analysis-body")).not.toContainText("本次未检出");
  await expect(page.locator(".ai-stat").first().locator(".ai-num")).toHaveText("82");
  await expect(page.locator("#analysis-body")).toContainText("两位旧友在雨夜重逢。");
});

test("legacy numeric results remain readable and null legacy results never become zero", async ({ page }) => {
  const { aiAssessment, ...legacy } = base;
  await openReader(page, { ...legacy, aiProbability: 23 });
  await expect(page.locator(".ai-stat").nth(1).locator(".ai-num")).toHaveText("23");
  await expect(page.locator(".ai-stat").nth(1)).toContainText("旧版 AI 痕迹");
  await expect(page.locator(".ai-verdict")).toHaveText("旧版结果");
  await expect(page.locator("#analysis-body")).not.toContainText("少量疑点");
  await expect(page.locator(".ai-evidence-group")).toHaveCount(0);
  await page.route("**/api/analysis/assessment", (route) => route.fulfill({ json: { ...legacy, aiProbability: 85 } }));
  await page.reload();
  await expect(page.locator(".ai-stat").nth(1).locator(".ai-num")).toHaveText("85");
  await expect(page.locator(".ai-verdict")).toHaveText("旧版结果");
  await expect(page.locator("#analysis-body")).not.toContainText("多重疑点");
  await page.route("**/api/analysis/assessment", (route) => route.fulfill({ json: { ...legacy, aiProbability: null } }));
  await page.reload();
  await expect(page.locator(".ai-stat").nth(1).locator(".ai-num")).toHaveText("—");
  await expect(page.locator(".ai-verdict")).toHaveText("旧版结果");
});

test("version 1 keeps original references while clearly remaining an old-rule result", async ({ page }) => {
  const { kind, claim, limitation, ...oldCounter } = base.aiAssessment.counterEvidence[0];
  await page.setViewportSize({ width: 1440, height: 900 });
  await openReader(page, { ...base, aiProbability: 80,
    aiAssessment: { ...base.aiAssessment, version: 1, counterEvidence: [oldCounter] } });
  await expect(page.locator(".ai-stat").nth(1)).toContainText("旧版 AI 痕迹");
  await expect(page.locator(".ai-stat").nth(1).locator(".ai-num")).toHaveText("80");
  await expect(page.locator(".ai-verdict")).toHaveText("旧版结果");
  await expect(page.locator("#analysis-body")).toContainText("旧版规则结果，仅供回看");
  await expect(page.locator("#analysis-body")).not.toContainText("多重疑点");
  await expect(page.locator("#analysis-body")).not.toContainText("线索分布在多处正文");
  await page.getByText("查看旧版依据（1）", { exact: true }).click();
  await page.locator(".ai-evidence-ref").first().click();
  await expect(page.locator('#reader > [data-paragraph-index="65"]')).toBeFocused();
  await page.getByText("查看旧版反向证据（1）", { exact: true }).click();
  await expect(page.locator("#analysis-body")).not.toContainText("undefined");
});

test("a current assessment with only counterevidence does not invent an unclear evidence distribution", async ({ page }) => {
  await openReader(page, { ...base, aiProbability: 0, aiAssessment: { ...base.aiAssessment, scope: "undetermined", evidence: [] } });
  await expect(page.locator(".ai-stat").nth(1)).toContainText("AI 痕迹指数");
  await expect(page.locator(".ai-verdict")).toHaveText("本次未检出");
  await expect(page.locator("#analysis-body")).not.toContainText("线索");
  await expect(page.locator("#analysis-body")).not.toContainText("尚无明确的计分依据");
  await expect(page.getByText("查看反向证据（1）", { exact: true })).toBeVisible();
});

test("ambiguous observations without a scored scope remain explicitly unresolved", async ({ page }) => {
  await openReader(page, { ...base, aiProbability: 10, aiAssessment: { ...base.aiAssessment, scope: "undetermined",
    evidence: [{ ...base.aiAssessment.evidence[0], verdict: "ambiguous" }] } });
  await expect(page.locator("#analysis-body")).toContainText("尚无明确的计分依据");
  await expect(page.locator(".ai-verdict")).toHaveText("疑点待复核");
  await expect(page.locator("#analysis-body")).not.toContainText("线索集中");
  await expect(page.locator("#analysis-body")).not.toContainText("线索分布");
  await page.getByText("查看依据（1）", { exact: true }).click();
  await expect(page.locator(".ai-evidence-list")).toContainText(["现象待复核", "两人因信件采取了不同的行动。", "仅凭正文无法确认创作来源。"]);
});

test("evidence and counterevidence start collapsed and desktop references focus the original passage", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openReader(page, { ...base, aiProbability: 80 });
  await expect(page.locator(".ai-verdict")).toHaveText("多重疑点");
  const evidence = page.locator("details").filter({ has: page.getByText("查看依据（1）", { exact: true }) });
  const counter = page.locator("details").filter({ has: page.getByText("查看反向证据（1）", { exact: true }) });
  expect(await evidence.evaluate((element) => element.open)).toBe(false);
  expect(await counter.evaluate((element) => element.open)).toBe(false);
  await evidence.locator("summary").click();
  await expect(evidence).toContainText("其他可能：也可能省略了幕间交接。");
  await evidence.getByRole("button").click();
  const target = page.locator('#reader > [data-paragraph-index="65"]');
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport();
  await expect(target).toHaveClass(/evidence-target/);
  await expect(page.locator("#btn-analysis")).toHaveAttribute("aria-expanded", "true");
  await counter.locator("summary").click();
  await expect(counter).toContainText("反驳方向：对话推进");
  await expect(counter).toContainText("针对主张：人物只是反复表态，没有采取新行动。");
  await expect(counter).toContainText("反证局限：这不能排除其他段落仍有重复表态。");
  await counter.getByRole("button").click();
  await expect(page.locator('#reader > [data-paragraph-index="10"]')).toBeFocused();
});

test("new audio and progression observations describe text phenomena without asserting their source", async ({ page }) => {
  await openReader(page, { ...base, aiAssessment: { ...base.aiAssessment, evidence: [
    { ...base.aiAssessment.evidence[0], kind: "audio_medium_mismatch" },
    { ...base.aiAssessment.evidence[0], kind: "formulaic_progression", verdict: "ambiguous" },
  ] } });
  await page.getByText("查看依据（2）", { exact: true }).click();
  await expect(page.locator(".ai-evidence-list h5")).toContainText([
    "有声媒介错位 · 现象成立", "模板化情绪推进 · 现象待复核", "反驳方向：对话推进",
  ]);
  await expect(page.locator("#analysis-body")).toContainText("不能确认创作来源");
});

test("phone reference activation closes the modal and releases inert before moving focus", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openReader(page);
  await expect(page.locator("#analysis-panel")).toHaveAttribute("aria-modal", "true");
  const summary = page.getByText("查看依据（1）", { exact: true });
  await summary.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(page.locator(".ai-evidence-ref").first()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#btn-analysis")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#sheet-mask")).toBeHidden();
  expect(await page.locator("#reader-col").evaluate((element) => element.inert)).toBe(false);
  await expect(page.locator('#reader > [data-paragraph-index="65"]')).toBeFocused();
  await expect(page.locator('#reader > [data-paragraph-index="65"]')).toBeInViewport();
});

test("model strings render as text and long evidence stays inside a small screen", async ({ page }) => {
  const hostile = '<img src=x onerror="window.__assessmentInjected=1">' + "UnbrokenText".repeat(25);
  await page.setViewportSize({ width: 320, height: 700 });
  await openReader(page, { ...base, aiReason: hostile, aiAssessment: { ...base.aiAssessment, evidence: [{ ...base.aiAssessment.evidence[0], explanation: hostile, alternative: hostile, refs: [{ ...reference, quote: hostile }] }], counterEvidence: [{ kind: hostile, claim: hostile, limitation: hostile, explanation: hostile, refs: [{ ...reference, quote: hostile }] }], limitations: [hostile] } });
  for (const summary of await page.locator(".ai-evidence-group > summary").all()) await summary.click();
  await expect(page.locator(".ai-comment").last()).toHaveText(hostile);
  await expect(page.locator(".ai-evidence-claim")).toHaveText(`针对主张：${hostile}`);
  await expect(page.locator(".ai-evidence-alternative").last()).toHaveText(`反证局限：${hostile}`);
  await expect(page.locator("#analysis-body img")).toHaveCount(0);
  expect(await page.evaluate(() => window.__assessmentInjected)).toBeUndefined();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
  expect(await page.locator("#analysis-panel").evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
});

test("a stale paragraph identity cannot jump to a different original passage", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openReader(page, { ...base, aiAssessment: { ...base.aiAssessment, evidence: [{ ...base.aiAssessment.evidence[0], refs: [{ ...reference, paragraphId: "wrong-id" }] }] } });
  await page.getByText("查看依据（1）", { exact: true }).click();
  await page.locator(".ai-evidence-ref").first().click();
  await expect(page.locator("#status")).toContainText("引用与当前正文不匹配");
  await expect(page.locator("#btn-analysis")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#reader .evidence-target")).toHaveCount(0);
});
