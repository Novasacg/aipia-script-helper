/// <reference lib="dom" />
/// <reference types="node" />

import { readFile } from "node:fs/promises";

import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

async function login(page: Page, request: APIRequestContext) {
  const response = await request.post("/api/login", {
    data: { username: "回归读者", password: "regression-test-only" },
  });
  await expect(response).toBeOK();
  const { token } = await response.json();
  await page.goto("/login.html");
  await page.evaluate((value) => localStorage.setItem("pia.token", JSON.stringify(value)), token);
  return { authorization: `Bearer ${token}` };
}

async function seed(page: Page, request: APIRequestContext, id: string, count = 2) {
  const headers = await login(page, request);
  const content = Array.from(
    { length: count },
    (_, i) =>
      `<p type="conversation" label="甲">甲：这是第${i}句台词，${i === 0 ? '<span class="xj-sound-effect">铃声</span>🪐' : "灯光暗下来"}。</p>`,
  ).join("");
  const res = await request.post("/api/scripts/from-browser", {
    headers,
    data: { url: id, detail: { id, name: `回归剧本${id}`, content } },
  });
  await expect(res).toBeOK();
  return headers;
}

async function scrollToLine(page: Page, i: number) {
  await page.locator(`#reader [data-paragraph-index="${i}"]`).evaluate(async (el) => {
    await document.fonts.ready;
    el.scrollIntoView({ block: "start" });
    await new Promise(requestAnimationFrame);
    el.scrollIntoView({ block: "start" });
  });
}

function silentWav() {
  // 5 秒静音 WAV，保留浏览器原生播放、暂停和释放资源行为。
  const wav = Buffer.concat([
    Buffer.from("UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=", "base64"),
    Buffer.alloc(40000, 128),
  ]);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

test("长本滚动到中段后按段落保存，刷新可准确续读", async ({ page, request }) => {
  const id = String(945001 + test.info().repeatEachIndex);
  await seed(page, request, id, 450);
  const path = `/api/scripts/${id}/progress`;
  await page.goto(`/#${id}`);
  await expect(page.locator("#reader > ol.script-cues > li")).toHaveCount(450);
  const saved = page.waitForResponse((res) => res.url().endsWith(path) && res.ok());
  await scrollToLine(page, 220);
  const { readPos } = await (await saved).json();
  expect(readPos.i).toBeGreaterThan(0);
  expect(Math.abs(readPos.i - 220)).toBeLessThanOrEqual(1);
  expect(readPos.p).toBeGreaterThan(25);
  await page.reload();
  await expect(page.locator("#status-text")).toContainText("接着上次");
  const target = page.locator(`#reader [data-paragraph-index="${readPos.i}"]`);
  await expect
    .poll(() =>
      target.evaluate((el) =>
        Math.abs(
          el.getBoundingClientRect().top -
            document.getElementById("reader-bar")!.getBoundingClientRect().bottom -
            14,
        ),
      ),
    )
    .toBeLessThan(4);
});

test("修复旧版损坏的首段进度，恢复百分比并写回真实段落", async ({ page, request }) => {
  const id = "935006";
  const headers = await seed(page, request, id, 450);
  const path = `/api/scripts/${id}/progress`;
  expect((await request.put(path, { headers, data: { i: 0, p: 65 } })).ok()).toBeTruthy();
  const repaired = page.waitForResponse((res) => res.url().endsWith(path) && res.ok());
  await page.goto(`/#${id}`);
  const fixed = (await (await repaired).json()).readPos;
  expect(fixed.i).toBeGreaterThan(200);
  expect(Math.abs(fixed.p - 65)).toBeLessThanOrEqual(2);
});

test("离线重试复用原 clientSeq，较新位置在途时不再补发旧位置", async ({ page, request }) => {
  const id = "935002";
  const headers = await seed(page, request, id, 300);
  const path = `/api/scripts/${id}/progress`;
  const writes: { i: number; p: number; clientSeq: number }[] = [];
  const hold = gate();
  await page.route(`**${path}`, async (route) => {
    writes.push(route.request().postDataJSON());
    if (writes.length <= 2) return route.abort("internetdisconnected");
    await hold.ready;
    await route.continue();
  });
  await page.goto(`/#${id}`);
  const fail = () => page.waitForEvent("requestfailed", (req) => req.url().endsWith(path));
  const online = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
  const first = fail();
  await scrollToLine(page, 72);
  await first;
  const second = fail();
  await online();
  await second;
  expect(writes[1]).toEqual(writes[0]);
  await scrollToLine(page, 195);
  await expect.poll(() => writes.length).toBe(3);
  expect(writes[2].i).toBeGreaterThan(writes[0].i);
  expect(writes[2].clientSeq).toBe(writes[0].clientSeq + 1);
  await online();
  const accepted = page.waitForResponse((res) => res.url().endsWith(path) && res.ok());
  hold.release();
  await (await accepted).finished();
  await page.locator("#btn-back").click();
  await expect(page.locator(`#script-list [data-id="${id}"] .meta-read`)).toContainText(
    `${writes[2].p}%`,
  );
  const saved = await (await request.get(`/api/scripts/${id}`, { headers })).json();
  expect(saved.readPos.i).toBe(writes[2].i);
  expect(writes.every((w, index) => index < 2 || w.i === writes[2].i)).toBeTruthy();
});

async function imagePdf(page: Page) {
  await page.locator("#btn-more").click();
  await page.locator("#btn-print").click();
  await page.locator("dialog[open] [data-go]").click();
  await page.getByRole("button", { name: "下载图片版" }).click();
}

test("行内音效可下载真实图片 PDF，成功和异常只清理本次截图 iframe", async ({ page, request }) => {
  const id = "935003";
  await seed(page, request, id);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (/unsupported color function|export-pdf/i.test(message.text())) errors.push(message.text());
  });
  await page.goto(`/#${id}`);
  await expect(page.locator("#reader .original-sound")).toHaveText("铃声");
  await page.evaluate(() => {
    const existing = document.createElement("iframe");
    existing.hidden = true;
    existing.className = "html2canvas-container";
    existing.id = "existing-frame";
    document.body.append(existing);
  });
  const download = page.waitForEvent("download");
  await imagePdf(page);
  const file = await download;
  const pdf = await readFile(await file.path());
  expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  expect(pdf.includes(Buffer.from("/Image"))).toBeTruthy();
  await expect(page.locator(".pia-export-host")).toHaveCount(0);
  await expect(page.locator(".html2canvas-container")).toHaveCount(1);
  expect(errors).toEqual([]);

  // 截图组件已创建 iframe 后再抛错，验证异常路径和已有 iframe 的归属。
  await page.evaluate(() => {
    CanvasRenderingContext2D.prototype.fillText = () => {
      if (document.querySelector("iframe.html2canvas-container:not(#existing-frame)"))
        throw new Error("模拟绘制失败");
    };
  });
  await imagePdf(page);
  await expect(page.getByRole("dialog")).toContainText("模拟绘制失败");
  await expect(page.locator(".html2canvas-container")).toHaveCount(1);
  await page.getByRole("button", { name: "取消" }).click();
  await expect(page.locator(".pia-export-host")).toHaveCount(0);
  await expect(page.locator(".html2canvas-container")).toHaveCount(1);
  await expect(page.locator("#existing-frame")).toHaveCount(1);
});

test("标注观看流 503 会自动重连，换任务后按新 jobId 暂停并恢复新快照", async ({
  page,
  request,
}) => {
  const id = "935004";
  const headers = await seed(page, request, id);
  const { paragraphs } = await (await request.get(`/api/scripts/${id}`, { headers })).json();
  const [a, b] = paragraphs.map((p: { id: string }) => p.id);
  const path = `**/api/annotations/${id}`;
  let gets = 0;
  let streams = 0;
  const cancel = gate();
  await page.route(path, (route) => {
    const old = ++gets === 1;
    return route.fulfill({
      json: {
        items: { [a]: { performance: old ? "原始甲" : "最新正式" } },
        complete: true,
        running: {
          jobId: old ? "job-a" : "job-b",
          force: true,
          canCancel: true,
          items: { [old ? a : b]: { performance: old ? "任务甲" : "任务乙" } },
          progress: { done: 1, total: 2 },
        },
      },
    });
  });
  await page.route(`${path}/stream`, async (route) => {
    if (++streams === 1) return route.fulfill({ status: 503, body: "temporarily unavailable" });
    await cancel.ready;
    await route.fulfill({
      contentType: "text/event-stream",
      body: 'event: cancelled\ndata: {"saved":false}\n\n',
    });
  });
  await page.route(`${path}/cancel`, async (route) => {
    await route.fulfill({ json: { ok: true } });
    cancel.release();
  });
  await page.goto(`/#${id}`);
  await expect(page.locator("#btn-annotate")).toHaveText("重连中…");
  await expect(page.locator("#reader")).toContainText("任务甲");
  await expect(page.locator("#reader")).not.toContainText("原始甲");
  await expect.poll(() => streams).toBe(2);
  await expect(page.locator("#reader")).toContainText("任务乙");
  await expect(page.locator("#reader")).not.toContainText("任务甲");
  const cancelled = page.waitForRequest(`${path}/cancel`);
  await page.locator("#btn-annotate").click();
  expect((await cancelled).postDataJSON()).toEqual({ jobId: "job-b" });
  await expect(page.locator("#reader .ann-bar")).toHaveText(["演最新正式"]);
  await expect(page.locator("#ann-progress")).toHaveText("已暂停");
});

test("分析弹层的原生 BGM 播放器可用 Tab 遍历到关闭与剧情分析标签", async ({ page, request }) => {
  const id = String(955005 + test.info().repeatEachIndex);
  await seed(page, request, id);
  await page.setViewportSize({ width: 375, height: 720 });
  await page.route("https://api.aipiaxi.com/**", (route) =>
    route.fulfill({
      headers: { "access-control-allow-origin": "*" },
      json: {
        data: { id, bgm: [{ id: 1, name: "序曲", url: "https://xaudio.aipiaxi.com/sample.wav" }] },
      },
    }),
  );
  await page.route("https://xaudio.aipiaxi.com/**", (route) =>
    route.fulfill({
      headers: { "access-control-allow-origin": "*" },
      contentType: "audio/wav",
      body: silentWav(),
    }),
  );
  await page.goto(`/#${id}`);
  await page.locator("#btn-analysis").click();
  await page.locator(".bgm-track").click();
  const audio = page.locator("#analysis-panel audio[controls]");
  await expect(audio).toBeVisible();
  // 等原生播放器从载入状态切到可播放状态，再遍历它内部的 Tab 停靠点。
  await expect(audio).toHaveJSProperty("readyState", 4);
  await expect(audio).toHaveJSProperty("paused", false);
  await audio.focus();
  await expect(audio).toBeFocused();
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press("Tab");
    if (await page.locator("#analysis-close").evaluate((el) => el === document.activeElement))
      break;
    await expect(audio).toBeFocused();
  }
  await expect(page.locator("#analysis-close")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#tab-analysis")).toBeFocused();
});

test("401 后换账号登录只进书架，不预取前一个账号的剧本", async ({ page, request }) => {
  const id = "935007";
  await seed(page, request, id);
  await page.goto(`/#${id}`);
  await expect(page.locator("#reader .original-sound")).toBeVisible();
  await page.route(
    "**/api/me",
    (route) => route.fulfill({ status: 401, json: { error: "请登录" } }),
    { times: 1 },
  );
  await page.reload();
  await expect(page).toHaveURL(/\/login\.html\?loginExpired=1$/);
  expect(
    await page.evaluate(() => JSON.parse(sessionStorage.getItem("pia.expiredReader")!).hash),
  ).toBe(`#${id}`);
  let oldRequests = 0;
  await page.route(`**/api/scripts/${id}`, (route) => {
    oldRequests++;
    return route.abort();
  });
  await page.getByLabel("账号").fill("书架读者");
  await page.getByLabel("密码").fill("shelf-test-only");
  await page.locator("#login-submit").click();
  await expect(page.locator("#script-list li[data-id]").first()).toBeVisible();
  await expect(page).toHaveURL("/");
  expect(oldRequests).toBe(0);
});

test("批量移出首批断线后对账，普通提示与 Escape 不销毁已确认条目的撤销", async ({
  page,
  request,
}) => {
  await login(page, request);
  const entries = ["935008", "935009"].map((id, i) => ({
    id,
    title: `测试${id}`,
    dialogueCount: 2,
    source: "upload",
    readPos: { i, p: i ? 99 : 10 },
  }));
  let list = entries;
  await page.route("**/api/scripts", (route) => route.fulfill({ json: list }));
  await page.route("**/api/scripts/remove", (route) => {
    list = entries.slice(1);
    return route.abort();
  });
  await page.route("**/api/scripts/restore", (route) => {
    list = entries;
    return route.fulfill({ json: { ok: true, restored: [entries[0].id] } });
  });
  await page.goto("/");
  await page.locator("#btn-manage-shelf").click();
  const boxes = page.locator("#script-list [role=checkbox]");
  await expect(boxes).toHaveCount(2);
  const row = await boxes.first().elementHandle();
  await page.locator("#btn-shelf-pick-all").click();
  expect(await row?.evaluate((el) => el.isConnected && el.getAttribute("aria-checked"))).toBe(
    "true",
  );
  await page.locator("#btn-shelf-remove").click();
  const undo = page.getByRole("button", { name: "撤销已移出" });
  await expect(undo).toBeVisible();
  await expect(boxes).toHaveCount(1);
  await page.locator("#btn-shelf-done").click();
  await page.locator("#btn-fetch").click();
  await expect(page.locator("#status")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#status")).toBeHidden();
  const restored = page.waitForRequest("**/api/scripts/restore");
  await undo.click();
  const { id, readPos } = entries[0];
  expect((await restored).postDataJSON()).toEqual({ ids: [id], entries: [{ id, readPos }] });
  await expect(page.locator("#script-list li[data-id]")).toHaveCount(2);
});

test("批量到达的标注不阻塞终态，最终结果清除旧队列", async ({ page, request }) => {
  const id = "935010";
  const headers = await seed(page, request, id, 220);
  const { paragraphs } = await (await request.get(`/api/scripts/${id}`, { headers })).json();
  const event = (name: string, data: unknown) =>
    `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const frames = paragraphs
    .map((p: { id: string }, i: number) =>
      event("item", {
        id: p.id,
        item: { performance: `过程${i}` },
        done: i + 1,
        total: paragraphs.length,
      }),
    )
    .join("");
  const items = { [paragraphs[0].id]: { performance: "最终版" } };
  await page.route(`**/api/annotations/${id}`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { items: {} } })
      : route.fulfill({
          contentType: "text/event-stream",
          body:
            event("ping", { jobId: "batch" }) +
            frames +
            event("done", { doc: { items, complete: true } }),
        }),
  );
  await page.goto(`/#${id}`);
  await page.locator("#btn-annotate").click();
  await expect(page.locator("#reader .ann-bar")).toHaveText(["演最终版"]);
  await expect(page.locator("#btn-annotate")).toBeHidden();
});

test("列表返回晚于进度确认时保留刚写的段落并清除旧 ETag", async ({ page, request }) => {
  const id = "935011";
  await seed(page, request, id, 300);
  const hold = gate();
  await page.route("**/api/scripts", async (route) => {
    await hold.ready;
    return route.fulfill({
      headers: { etag: '"old"' },
      json: [
        { id, title: "旧书架快照", readPos: { i: 1, p: 2 }, lastReadAt: "2099-01-01T00:00:00Z" },
      ],
    });
  });
  await page.goto(`/#${id}`);
  const saved = page.waitForResponse(`**/api/scripts/${id}/progress`);
  await scrollToLine(page, 165);
  const { readPos } = await (await saved).json();
  hold.release();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const data = JSON.parse(localStorage.getItem("pia.shelfCache.v1") || "null");
        return [data?.etag, data?.items?.[0]?.readPos];
      }),
    )
    .toEqual(["", readPos]);
});

async function enableTts(page: Page) {
  await page.route("**/api/me", async (route) => {
    const me = await (await route.fetch()).json();
    await route.fulfill({ json: { ...me, tts: true } });
  });
}

test.describe("触摸屏阅读器", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 640 } });
  test("320 至 375 像素宽度下对戏、标注进度控件不溢出", async ({ page, request }) => {
    const id = "935012";
    await seed(page, request, id);
    await enableTts(page);
    await page.goto(`/#${id}`);
    await page.locator("#role-chips .role-chip").first().click();
    await page.locator("#btn-role-play").click();
    await expect(page.locator("#tts-bar .tts-state")).toHaveText("轮到你了");
    await page.locator("#ann-progress").evaluate((el) => {
      el.removeAttribute("hidden");
      el.setAttribute("data-short", "3524/4500");
      el.textContent = "标注中 3524/4500";
    });
    for (const width of [320, 360, 375]) {
      await page.setViewportSize({ width, height: 640 });
      for (const selector of [".tts-controls", ".bar-inner"]) {
        const overflow = await page
          .locator(selector)
          .evaluate((el) => el.scrollWidth - el.clientWidth);
        expect(overflow, `${selector} 视口 ${width}`).toBeLessThanOrEqual(1);
      }
    }
  });
});

test("系统打印等待字体时可立即取消，再次打开可打印且恢复当前标题", async ({ page, request }) => {
  const id = "935013";
  await seed(page, request, id);
  await page.goto(`/#${id}`);
  await expect(page.locator("#reader .original-sound")).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document.fonts, "ready", {
      configurable: true,
      value: new Promise(() => {}),
    });
    window.print = () => {
      document.body.dataset.printed = document.title;
      window.dispatchEvent(new Event("afterprint"));
    };
  });
  const print = async () => {
    await page.locator("#btn-more").click();
    await page.locator("#btn-print").click();
    await page.locator("dialog[open] [data-print]").click();
  };
  await print();
  await expect(page.locator("#pia-print-host[inert]")).toHaveCount(1);
  await page.locator(".pia-export-cancel").click();
  await expect(page.locator("#pia-print-host")).toHaveCount(0, { timeout: 1500 });
  await print();
  await expect(page.locator("#pia-print-host[inert]")).toHaveCount(1);
  await page.evaluate(() => {
    document.title = "准备期间已更新";
    Reflect.deleteProperty(document.fonts, "ready");
  });
  await expect(page.locator("body")).toHaveAttribute("data-printed", `回归剧本${id}`, {
    timeout: 7000,
  });
  await expect(page).toHaveTitle("准备期间已更新");
  await expect(page.locator("#pia-print-host")).toHaveCount(0);
});

test("连读遇到超长 422 继续下一句，暂停保留音频，停止释放音频和耳机控制", async ({
  page,
  request,
}) => {
  const id = "935014";
  const headers = await seed(page, request, id);
  const { paragraphs } = await (await request.get(`/api/scripts/${id}`, { headers })).json();
  await enableTts(page);
  await page.route(`**/api/tts/${id}/*`, (route) =>
    route
      .request()
      .url()
      .endsWith("/" + paragraphs[0].id)
      ? route.fulfill({ status: 422, json: { code: "tts_text_too_long", error: "超长" } })
      : route.fulfill({ json: { src: "/fixture.wav" } }),
  );
  await page.route("**/fixture.wav", (route) =>
    route.fulfill({ contentType: "audio/wav", body: silentWav() }),
  );
  await page.addInitScript(() => {
    const session = navigator.mediaSession;
    const set = session.setActionHandler.bind(session);
    session.setActionHandler = (action, handler) => {
      if (action === "pause") document.body.dataset.media = handler ? "active" : "released";
      set(action, handler);
    };
    window.Audio = class extends Audio {
      override play() {
        if (this.src.endsWith("fixture.wav")) {
          Object.defineProperty(window, "testAudio", { value: this, configurable: true });
        }
        return super.play();
      }
    };
  });
  await page.goto(`/#${id}`);
  await page.locator("#btn-role-play").click();
  await expect(page.locator("#status-text")).toContainText("已跳过");
  await expect(page.locator("#tts-bar .tts-text")).toContainText("第1句");
  await expect(page.locator("body")).toHaveAttribute("data-media", "active");
  const src = () =>
    page.evaluate(() =>
      (window as Window & { testAudio?: HTMLAudioElement }).testAudio?.getAttribute("src"),
    );
  await page.locator("#tts-bar .tts-main").click();
  await expect(page.locator("#tts-bar .tts-state")).toHaveText("已暂停");
  expect(await src()).toBe("/fixture.wav");
  await page.locator("#tts-bar .tts-close").click();
  await expect(page.locator("body")).toHaveAttribute("data-media", "released");
  expect(await src()).toBeNull();
});
