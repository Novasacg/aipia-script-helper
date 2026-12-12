/// <reference lib="dom" />
import { expect, test, type Page } from "@playwright/test";

const voices = [
  { voiceId: "m1", name: "青山", gender: "male", note: "青年 · 沉稳" },
  { voiceId: "m2", name: "老树", gender: "male", note: "老年 · 慈祥" },
  { voiceId: "f1", name: "青梅", gender: "female", note: "青年 · 温柔" },
  { voiceId: "f2", name: "小鹿", gender: "female", note: "儿童 · 活泼" },
];

async function mount(
  page: Page,
  names: string[],
  {
    cast = {},
    lines = names,
    library = voices,
    choices = {},
  }: {
    cast?: Record<string, string>;
    lines?: string[];
    library?: typeof voices;
    choices?: Record<string, string>;
  } = {},
) {
  const requests: string[] = [];
  await page.route("**/api/tts/**", (route) => {
    requests.push(new URL(route.request().url()).pathname);
    return route.fulfill({
      json: { default: library[0], voices: library, speeds: [0.8, 0.9, 1, 1.1, 1.2] },
    });
  });
  await page.route("**/voice-test.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="zh"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <link rel="stylesheet" href="/css/base.css"><link rel="stylesheet" href="/css/reader.css"></head>
        <body><button>选音色</button></body></html>`,
    }),
  );
  await page.goto("/voice-test.html");
  await page.evaluate(
    async ({ cast, lines, names, choices }) => {
      localStorage.setItem("pia.voices.test", JSON.stringify(choices));
      localStorage.setItem("pia.voiceSpeeds.test", JSON.stringify({ [names[0]]: 0.9 }));
      const path = "/js/voices.js";
      const { openVoiceDialog } = await import(path);
      document.querySelector("button")!.onclick = () =>
        openVoiceDialog({
          scriptId: "test",
          roles: names.map((name) => ({ name, lines: lines.filter((n) => n === name).length })),
          cast: Object.entries(cast).map(([role, text]) => ({ role, text })),
          lines: lines.map((role) => ({ role })),
        });
    },
    { cast, lines, names, choices },
  );
  await page.getByRole("button", { name: "选音色" }).click();
  await expect(page.locator("details")).toHaveCount(names.length);
  return requests;
}

function saved(page: Page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("pia.voices.test") ?? "{}"));
}

test("仅点击后按角色简介、年龄和音色备注分配，撤销保留手选和语速", async ({ page }) => {
  const requests = await mount(page, ["洛洛", "爷爷", "小雨", "阿禾"], {
    cast: { 洛洛: "女，八岁。喜欢唱歌。", 小雨: "女，２１岁", 阿禾: "男，27岁" },
    choices: { 阿禾: "m2" },
  });
  expect(await saved(page)).toEqual({ 阿禾: "m2" });
  await page.getByRole("button", { name: "自动分配" }).click();
  expect(await saved(page)).toEqual({ 洛洛: "f2", 爷爷: "m2", 小雨: "f1", 阿禾: "m2" });
  const active = page.locator("details[open]");
  await expect(active.locator(".vc-current")).toHaveText("小鹿 · 0.9×");
  await active.locator(".vc-voice label").filter({ hasText: "青梅" }).click();
  await active.locator(".vc-speed label").filter({ hasText: "1.2×" }).click();
  await page.getByRole("button", { name: "撤销分配" }).click();
  expect(await saved(page)).toEqual({ 洛洛: "f1", 阿禾: "m2" });
  await expect(active.locator(".vc-current")).toHaveText("青梅 · 1.2×");
  await page.getByRole("button", { name: "完成" }).click();
  await page.getByRole("button", { name: "选音色" }).click();
  await expect(active.locator(".vc-current")).toHaveText("青梅 · 1.2×");
  expect(requests).toEqual(["/api/tts/voices"]);
});

test("声线只有两种时让对话双方错开，无明确线索时不根据职业和亲友推断", async ({ page }) => {
  const requests = await mount(page, ["甲", "医生", "老师", "路人"], {
    cast: { 医生: "有个8岁的女儿", 老师: "男主的朋友" },
    choices: { 甲: "f1" },
    library: [voices[0], voices[2]],
    lines: ["甲", "医生", "甲", "老师", "路人", "老师", "甲", "医生"],
  });
  await page.getByRole("button", { name: "自动分配" }).click();
  expect(await saved(page)).toEqual({ 甲: "f1", 医生: "m1", 老师: "m1", 路人: "f1" });
  await expect(page.getByRole("status")).toContainText("共用音色");
  await page.getByRole("button", { name: "撤销分配" }).click();
  expect(await saved(page)).toEqual({ 甲: "f1" });
  expect(requests).toEqual(["/api/tts/voices"]);
});

test("窄屏按钮不溢出，单一音色或全部已选时不显示分配", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 560 });
  await mount(page, ["女主", "男主"]);
  await page.getByRole("button", { name: "自动分配" }).click();
  const foot = page.locator(".pia-modal-foot");
  await expect(foot.getByRole("button", { name: "撤销分配" })).toBeVisible();
  expect(await foot.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "完成" }).click();
  await page.getByRole("button", { name: "选音色" }).click();
  await expect(page.locator(".vc-role")).toHaveCount(2);
  await expect(page.locator("[data-assign]")).toBeHidden();
  await page.unrouteAll();
  await mount(page, ["甲", "乙"], { library: voices.slice(0, 1) });
  await expect(page.locator("[data-assign]")).toBeHidden();
});

// 故意把特殊音色放前面，首个还兼作站点默认。名称、备注和 ID 都可由管理员独立修改。
const mixed = [
  { voiceId: "young-boy", name: "淘气正太", gender: "male", note: "" },
  { voiceId: "young-girl", name: "云朵", gender: "female", note: "小萝莉" },
  { voiceId: "robot", name: "月球基地", gender: "male", note: "机械音" },
  { voiceId: "beast", name: "森林怪兽", gender: "female", note: "" },
  { voiceId: "senior-f", name: "隔壁老太太", gender: "female", note: "" },
  { voiceId: "senior-m", name: "高龄长辈", gender: "male", note: "" },
  { voiceId: "young-m", name: "校园青攻", gender: "male", note: "" },
  { voiceId: "young-f", name: "古装少女", gender: "female", note: "" },
  { voiceId: "adult-m", name: "清河", gender: "male", note: "自然对话 · 28岁" },
  { voiceId: "adult-f", name: "青年通用", gender: "female", note: "" },
];

test("未明示年龄时优先通用青年声线，频繁接话的同性别角色用不同的普通人声", async ({ page }) => {
  const requests = await mount(page, ["男一", "男二", "女主", "女配", "修理师", "医生"], {
    library: mixed,
    cast: { 修理师: "负责设计机器人，有个八岁的女儿", 医生: "为老年人看诊" },
    lines: ["男一", "男二", "男一", "女主", "女配", "女主", "修理师", "医生"],
  });
  await page.getByRole("button", { name: "自动分配" }).click();
  const choices = await saved(page);
  expect(choices).toMatchObject({
    男一: "adult-m",
    男二: "young-m",
    女主: "adult-f",
    女配: "young-f",
  });
  for (const role of ["修理师", "医生"])
    expect(["young-m", "young-f", "adult-m", "adult-f"]).toContain(choices[role]);
  expect(choices.修理师).not.toBe(choices.医生);
  expect(requests).toEqual(["/api/tts/voices"]);
});

test("只在角色名称或简介明确标注幼年、年长或非人身份时使用相应特殊音色", async ({ page }) => {
  await mount(page, ["小满", "阿宁", "外婆", "向远", "指挥台", "导航系统", "山灵", "小王"], {
    library: mixed,
    cast: {
      小满: "女，幼年",
      阿宁: "男，两岁",
      向远: "男，六十七岁",
      指挥台: "身份：机器人",
      山灵: "怪兽",
      小王: "男，青年",
    },
  });
  await page.getByRole("button", { name: "自动分配" }).click();
  expect(await saved(page)).toEqual({
    小满: "young-girl",
    阿宁: "young-boy",
    外婆: "senior-f",
    向远: "senior-m",
    指挥台: "robot",
    导航系统: "robot",
    山灵: "beast",
    小王: "adult-m",
  });
});

test("普通音色不够时不擅自借用特殊音色，手选的特殊音色仍保留", async ({ page }) => {
  await mount(page, ["男一", "男二", "男三"], {
    library: mixed.filter((v) => !["young-m", "young-f"].includes(v.voiceId)),
    choices: { 男三: "robot" },
  });
  await page.getByRole("button", { name: "自动分配" }).click();
  expect(await saved(page)).toEqual({ 男一: "adult-m", 男二: "adult-m", 男三: "robot" });
  await expect(page.getByRole("status")).toContainText("共用音色");
  await page.getByRole("button", { name: "撤销分配" }).click();
  expect(await saved(page)).toEqual({ 男三: "robot" });
});
