import { expect, test } from "@playwright/test";

// 窄屏阅读器:角色名单独一行小字，台词和标注从左边起，不再留空的角色名列;桌面和打印保持两栏

const roles = ["林夏", "周野"];
const lines = [
  "雨下了一整夜，你还在等那封信？",
  "等。信不来，我就一直等。",
  "可你明明知道，他不会回来了。",
  "我知道。但知道和放下，是两回事。你以为我每天守在这里，是因为我还信他会回来吗？不是的，我只是怕哪一天连等的理由都没有了。",
  "那你打算怎么办？",
  "先把这盏灯点着吧，万一他认得路。",
  "……好，我陪你。",
  "谢谢你，阿野。",
];
const paragraphs = [
  { id: "c0", index: 0, type: "cast", role: "林夏", text: "车站报刊亭的店主，嘴硬心软，看着周野一年年等下去，比谁都着急。(24岁)" },
  { id: "c1", index: 0, type: "cast", role: "周野", text: "等信的人。说话很轻，心里有一盏不肯灭的灯。(26岁)" },
  { id: "n0", index: 0, type: "narration", text: "第一场，旧城车站，雨声压住了脚步。" },
  ...lines.map((text, i) => ({ id: `l${i}`, index: i + 1, type: "dialogue", role: roles[i % 2], text, ...(i === 5 ? { voiceEffect: true } : {}) })),
];
const doc = { id: "mine", title: "雨夜来信", description: "", source: "upload",
  roles: roles.map((name, colorIndex) => ({ name, colorIndex, lineCount: 4 })), paragraphs };
const ann = { performance: "先压住情绪，再把重音落在句尾", scene: "站台灯一明一暗", subtext: "嘴上说等，心里已经慌了" };
const items = Object.fromEntries(["l1", "l2", "l3", "l5"].map((k) => [k, ann]));

async function setup(page, { collapsed = false, theme = "light" } = {}) {
  await page.addInitScript(({ collapsed, theme }) => {
    localStorage.setItem("pia.token", JSON.stringify("mine-shots"));
    localStorage.setItem("pia.theme", theme);
    localStorage.setItem("pia.annPrefs", JSON.stringify({ performance: true, scene: true, subtext: true, collapsed }));
  }, { collapsed, theme });
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/me") return route.fulfill({ json: { name: "截图", used: 0, limit: 10 } });
    if (pathname === "/api/scripts") return route.fulfill({ json: [{ id: "mine", title: doc.title, source: "upload", dialogueCount: 8, hasAnnotations: true }] });
    if (pathname === "/api/scripts/mine") return route.fulfill({ json: doc });
    if (pathname === "/api/annotations/mine") return route.fulfill({ json: { items, skipped: [], complete: true } });
    if (pathname.startsWith("/api/analysis/")) return route.fulfill({ json: null });
    if (pathname === "/api/tags/vocabulary") return route.fulfill({ json: { eras: [], subEras: [], genres: [], maxGenres: 3 } });
    return route.fulfill({ status: 418, json: { error: pathname } });
  });
  await page.goto("/#mine");
  await expect(page.locator("#reader-title")).toHaveText(doc.title);
  await page.locator(".role-chip", { hasText: "周野" }).click();
  await expect(page.locator("#reader .dialogue.mine")).toHaveCount(4);
}

const box = (page, sel) => page.locator(sel).first().evaluate((e) => e.getBoundingClientRect().toJSON());

async function expectStacked(page) {
  const narration = await box(page, "#reader .narration");
  const role = await box(page, '#reader [data-pid="l0"] .role');
  const text = await box(page, '#reader [data-pid="l0"] .text');
  expect(role.bottom).toBeLessThanOrEqual(text.top + 1); // 名字在台词上方
  expect(Math.abs(text.left - narration.left)).toBeLessThanOrEqual(6); // 台词从左边起
  const ann = await box(page, '#reader [data-pid="l1"] + .ann-bar');
  const mineText = await box(page, '#reader [data-pid="l1"] .text');
  expect(ann.left - narration.left).toBeLessThanOrEqual(12); // 标注只留一点缩进
  expect(mineText.left - narration.left).toBeLessThanOrEqual(12);
  const castName = await box(page, "#reader .cast .cast-name");
  const castDesc = await box(page, "#reader .cast .cast-desc");
  expect(Math.abs(castName.left - narration.left)).toBeLessThanOrEqual(6);
  expect(castDesc.left).toBeLessThan(castName.left + 4); // 介绍换行后从左边起(行内排版)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

for (const [name, viewport] of [["Android Chrome", { width: 412, height: 915 }], ["iPhone", { width: 390, height: 844 }]]) {
  test.describe(name, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });
    test(`stacked dialogue layout on ${name}; pill card, fold, 音, next-line and font size still work`, async ({ page }) => {
      await setup(page, { collapsed: true });
      await expectStacked(page);
      const mine = page.locator('#reader [data-pid="l1"]');
      expect(parseFloat(await mine.evaluate((e) => getComputedStyle(e).borderTopLeftRadius))).toBe(28);
      await expect(mine).toHaveAttribute("aria-expanded", "false");
      await mine.click();
      await expect(mine).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator('#reader [data-pid="l5"] .text .voice-tag')).toBeVisible();
      await page.locator("#next-mine").click();
      await expect(page.locator("#reader .dialogue.mine.jump-flash")).toHaveCount(1);
      // 字号调大后仍然是上下排
      await page.locator("#btn-display").click();
      await page.locator("#font-inc").click();
      await page.locator("#font-inc").click();
      await page.keyboard.press("Escape");
      await expectStacked(page);
    });
  });
}

test("desktop keeps the name column; print on a phone keeps the paper layout", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await setup(page);
  let role = await box(page, '#reader [data-pid="l0"] .role');
  let text = await box(page, '#reader [data-pid="l0"] .text');
  expect(text.left).toBeGreaterThan(role.right);
  expect(Math.abs(text.top - role.top)).toBeLessThanOrEqual(4);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ media: "print" });
  role = await box(page, '#reader [data-pid="l0"] .role');
  text = await box(page, '#reader [data-pid="l0"] .text');
  expect(text.left).toBeGreaterThan(role.right);
});
