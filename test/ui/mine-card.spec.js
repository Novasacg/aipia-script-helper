import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

// 选了「我的角色」后，自己的台词是浅色胶囊卡片(左右大圆角)+ 淡柔影，页面底色不变;深色、折叠可点、打印都要兼容

const roles = ["林夏", "周野"];
const lines = [
  "雨下了一整夜，你还在等那封信？",
  "等。信不来，我就一直等。",
  "可你明明知道，他不会回来了。",
  "我知道。但知道和放下，是两回事。",
  "那你打算怎么办？",
  "先把这盏灯点着吧，万一他认得路。",
  "……好，我陪你。",
  "谢谢你，阿野。",
];
const paragraphs = [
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

const card = (page, pid) => page.locator(`#reader [data-pid="${pid}"]`);
const style = (loc) => loc.evaluate((e) => {
  const c = getComputedStyle(e);
  return { radius: parseFloat(c.borderRadius), shadow: c.boxShadow, bg: c.backgroundColor };
});

for (const theme of ["light", "dark"]) {
  test(`my lines render as a raised rounded card and pass axe contrast (${theme})`, async ({ page }) => {
    await setup(page, { theme });
    const mine = await style(card(page, "l1"));
    const other = await style(card(page, "l0"));
    expect(mine.radius).toBe(28); // 单行时浏览器按半高截断成完整半圆端头
    const box = await card(page, "l1").boundingBox();
    expect(mine.radius).toBeGreaterThanOrEqual(box.height / 2);
    expect(mine.shadow).not.toBe("none");
    // 几层很淡的柔影(浅色、深色都有),但没有顶部内高光
    expect(mine.shadow).not.toMatch(/inset/);
    expect(mine.shadow.split(/,(?![^(]*\))/).length).toBeGreaterThanOrEqual(3);
    expect(other.shadow).toBe("none");
    // 页面底色保持和没选角色时一样，卡片自己带浅色底
    const pageBg = await page.locator("#reader").evaluate((e) => getComputedStyle(e).backgroundColor);
    const surface = await page.evaluate(() => { const d = document.createElement("div"); d.style.background = "var(--surface)"; document.body.append(d); const c = getComputedStyle(d).backgroundColor; d.remove(); return c; });
    expect(pageBg).toBe(surface);
    expect(mine.bg).not.toBe(pageBg);
    expect(other.bg).toBe("rgba(0, 0, 0, 0)");
    // 卡片伸出 line-block 的圆角和阴影不被 content-visibility 裁掉
    await expect(card(page, "l1").locator("xpath=..")).toHaveCSS("content-visibility", "visible");
    const results = await new AxeBuilder({ page }).include("#reader").withRules(["color-contrast"]).analyze();
    expect(results.violations).toEqual([]);
  });
}

test("mine card tint follows the selected role name color", async ({ page }) => {
  await setup(page);
  // 周野 colorIndex=1 (蓝灰)
  const zhou = await style(card(page, "l1"));
  const pageBg = await page.locator("#reader").evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(zhou.bg).not.toBe(pageBg);
  await expect(card(page, "l0")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)"); // 未选中不铺色
  // 改选林夏 colorIndex=0 (赭石):先取消周野再点林夏(取消时有 background 过渡,用 toHaveCSS 等稳)
  await page.locator(".role-chip").filter({ hasText: "周野" }).click();
  await expect(page.locator("#reader .dialogue.mine")).toHaveCount(0);
  await expect(card(page, "l1")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.locator(".role-chip").filter({ hasText: "林夏" }).click();
  await expect(page.locator("#reader .dialogue.mine")).toHaveCount(4);
  const lin = await style(card(page, "l0"));
  expect(lin.bg).not.toBe(pageBg);
  expect(zhou.bg).not.toBe(lin.bg); // 不同角色名色 → 不同浅底
  await expect(card(page, "l1")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  expect(lin.radius).toBe(28);
  expect(lin.shadow).not.toMatch(/inset/);
  expect(lin.shadow.split(/,(?![^(]*\))/).length).toBeGreaterThanOrEqual(3);
});

test("folded my-line stays clickable inside the card and the jump flash keeps the card", async ({ page }) => {
  await setup(page, { collapsed: true });
  const line = card(page, "l3");
  await expect(line).toHaveAttribute("role", "button");
  await expect(line).toHaveAttribute("aria-expanded", "false");
  // 卡片折叠行:没有三角、悬停/按下不加深阴影、不变色、光标不变
  expect(await line.evaluate((e) => getComputedStyle(e, "::after").content)).toBe("none");
  await expect(line).not.toHaveCSS("cursor", "pointer");
  const idle = await style(line);
  expect(idle.shadow).not.toBe("none");
  await line.hover();
  expect(await style(line)).toEqual(idle);
  await page.mouse.down();
  expect(await style(line)).toEqual(idle);
  await page.mouse.up();
  await expect(line).toHaveAttribute("aria-expanded", "true");
  expect(await style(line)).toEqual(idle);
  await expect(line).toHaveCSS("outline-style", "none");
  await page.locator("#next-mine").click();
  const flashed = page.locator("#reader .dialogue.mine.jump-flash");
  await expect(flashed).toHaveCount(1);
  expect((await style(flashed)).shadow).not.toBe("none");
  const results = await new AxeBuilder({ page }).include("#reader").withRules(["color-contrast"]).analyze();
  expect(results.violations).toEqual([]);
});

test("print drops the card shadow and the tinted page", async ({ page }) => {
  await setup(page);
  await page.emulateMedia({ media: "print" });
  const mine = await style(card(page, "l1"));
  expect(mine.shadow).toBe("none");
  expect(mine.radius).toBe(0);
  await expect(page.locator("#reader")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});
