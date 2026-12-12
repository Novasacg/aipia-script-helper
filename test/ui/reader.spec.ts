import { expect, test } from "@playwright/test";

test("通过登录页进入书架，刷新后保持会话，且静态与 HTML 缓存头生效", async ({ page, request }) => {
  expect((await request.get("/api/me")).status()).toBe(401);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login\.html/);
  await page.getByLabel("账号").fill("测试读者");
  await page.getByLabel("密码").fill("reader-test-only");
  await page.getByRole("button", { name: "登 录" }).click();
  const shelf = page.getByRole("searchbox", { name: "剧本链接、本号或书架搜索" });
  await expect(shelf).toBeVisible();
  await page.reload();
  await expect(shelf).toBeVisible();

  // HTML 支持 no-cache + 弱 ETag 304 与 HEAD 探活
  const htmlHead = await request.head("/");
  expect(htmlHead.status()).toBe(200);
  expect(htmlHead.headers()["content-security-policy"]).toBeTruthy();

  const htmlRes = await request.get("/", { headers: { "accept-encoding": "gzip" } });
  expect(htmlRes.status()).toBe(200);
  expect(htmlRes.headers()["cache-control"]).toBe("no-cache");
  expect(htmlRes.headers()["content-encoding"]).toBe("gzip");
  const htmlEtag = htmlRes.headers()["etag"];
  expect(htmlEtag).toBeTruthy();
  const html304 = await request.get("/", { headers: { "if-none-match": htmlEtag! } });
  expect(html304.status()).toBe(304);
  expect(html304.headers()["content-security-policy"]).toBeTruthy();

  // 带 ?v= 的 JS/CSS 返回 immutable,裸路径保持短缓存,404 不缓存
  const immutableCss = await request.get("/css/app.css?v=127");
  expect(immutableCss.status()).toBe(200);
  expect(immutableCss.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
  const bareCss = await request.get("/css/app.css");
  expect(bareCss.status()).toBe(200);
  expect(bareCss.headers()["cache-control"]).toContain("max-age=300");
  const missingCss = await request.get("/css/not-found.css?v=1");
  expect(missingCss.status()).toBe(404);
  expect(missingCss.headers()["cache-control"]).toBe("no-store");

  // 字体 CSS 支持 gzip 协商并尊重显式 gzip;q=0
  const fontRes = await request.get("/css/font-assets.css", {
    headers: { "accept-encoding": "gzip" },
  });
  expect(fontRes.status()).toBe(200);
  expect(fontRes.headers()["content-encoding"]).toBe("gzip");
  const fontNoGzip = await request.get("/css/font-assets.css", {
    headers: { "accept-encoding": "gzip;q=0, *;q=1" },
  });
  expect(fontNoGzip.status()).toBe(200);
  expect(fontNoGzip.headers()["content-encoding"]).not.toBe("gzip");
  const fontIdentity = await request.get("/css/font-assets.css", {
    headers: { "accept-encoding": "gzip;q=0, identity;q=1" },
  });
  expect(fontIdentity.status()).toBe(200);
  expect(fontIdentity.headers()["content-encoding"]).toBeUndefined();
});

test("首页零字体零阅读器负担、延迟 /api/me 仍先渲染快照并在点击时按需加载阅读器", async ({
  page,
  request,
}) => {
  const { token } = await (
    await request.post("/api/login", {
      data: { username: "书架读者", password: "shelf-test-only" },
    })
  ).json();
  const total = 45;

  // 拦截外站封面图片请求，避免测试依赖外网同时校验封面优先级与懒加载属性
  await page.route("https://static.aipiaxi.com/**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    }),
  );

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  const requestedOnShelf: string[] = [];
  let onShelfPhase = true;
  page.on("request", (req) => {
    if (onShelfPhase) requestedOnShelf.push(new URL(req.url()).pathname);
  });

  // 仅初始化一次会话令牌,确保后续退出登录跳转到 /login.html 时不会重新注入令牌
  await page.goto("/login.html");
  await page.evaluate((value) => localStorage.setItem("pia.token", JSON.stringify(value)), token);
  requestedOnShelf.length = 0;
  await page.goto("/");
  await expect(page.locator("#script-list li[data-id]")).toHaveCount(total);
  // 停留书架观察 2.5 秒:不应触发字体 CSS、woff2 分片、阅读器 CSS/JS 或空闲 cover-sync
  await page.waitForTimeout(2500);
  onShelfPhase = false;
  for (const forbidden of [
    "/css/font-assets.css",
    "/css/reader.css",
    "/js/reader-controller.js",
    "/js/analysis-panel.js",
    "/js/tts.js",
    "/js/annotations.js",
    "/js/reader.js",
    "/js/bgm.js",
    "/js/cover-sync.js",
  ]) {
    expect(requestedOnShelf).not.toContain(forbidden);
  }
  expect(requestedOnShelf.filter((p) => p.startsWith("/fonts/"))).toEqual([]);
  expect(requestedOnShelf.filter((p) => p.startsWith("/assets/reader-"))).toEqual([]);

  // 首屏前两张封面使用 eager + fetchpriority=high，折叠外封面保持 lazy
  const firstImg = page.locator("#script-list li[data-id] .cover img").first();
  await expect(firstImg).toHaveAttribute("loading", "eager");
  await expect(firstImg).toHaveAttribute("fetchpriority", "high");
  const tailImg = page.locator("#script-list li[data-id] .cover img").nth(20);
  await expect(tailImg).toHaveAttribute("loading", "lazy");

  // 刷新首页并人为延迟 /api/me:本地快照应立即显示书名,同时授权确认前保持 inert,随后命中 /api/scripts 304
  let reloadScriptsStatus = 0;
  let reloadSentEtag = false;
  let releaseMe: (() => void) | null = null;
  const meBlocked = new Promise<void>((resolve) => {
    releaseMe = resolve;
  });
  await page.route("**/api/me", async (route) => {
    await meBlocked;
    await route.continue();
  });
  page.on("response", (res) => {
    if (new URL(res.url()).pathname === "/api/scripts") {
      reloadScriptsStatus = res.status();
      reloadSentEtag = Boolean(res.request().headers()["if-none-match"]);
    }
  });
  await page.reload();
  await expect(page.locator("#script-list li[data-id]").first()).toBeVisible();
  await expect(page.locator("#library")).toHaveAttribute("inert", "");
  releaseMe!();
  await expect(page.locator("#library")).not.toHaveAttribute("inert");
  await expect(page.locator("#script-list li[data-id]")).toHaveCount(total);
  await expect.poll(() => reloadScriptsStatus).toBe(304);
  expect(reloadSentEtag).toBe(true);
  await page.unroute("**/api/me");
  // 首页首屏与刷新期间应无任何控制台错误或 CSP 报错
  expect(consoleErrors).toEqual([]);

  // 点击剧本卡片应按需加载阅读器 CSS、JS 与字体表并正常渲染正文
  const readerRequests: string[] = [];
  page.on("request", (req) => readerRequests.push(new URL(req.url()).pathname));
  await page.locator("#script-list li[data-id] a.grow").first().click();
  await expect(page.locator("#reader .dialogue")).toContainText("开场台词");
  await expect(page.locator("#reader-css")).toHaveCount(1);
  await expect(page.locator("#site-fonts")).toHaveAttribute("media", "all");
  expect(readerRequests).toContainEqual(
    expect.stringMatching(/^\/(css\/reader|assets\/reader-[\w-]+)\.css$/),
  );
  expect(readerRequests).toContainEqual(
    expect.stringMatching(/^\/(js\/reader-controller|assets\/reader-controller-[\w-]+)\.js$/),
  );
  expect(readerRequests).toContain("/css/font-assets.css");
  expect(pageErrors).toEqual([]);
  expect(consoleErrors.filter((m) => /Content Security Policy|Refused to/i.test(m))).toEqual([]);

  // 返回书架并退出登录时应清空本地书架缓存
  await page.locator("#btn-back").click();
  await expect(page.locator("#account-btn")).toBeVisible();
  await page.locator("#account-btn").click();
  await page.locator("#btn-logout").click();
  await page.getByRole("dialog").getByRole("button", { name: "退出登录" }).click();
  await expect(page).toHaveURL(/\/login\.html/);
  const cacheCleared = await page.evaluate(() => ({
    token: localStorage.getItem("pia.token"),
    body: localStorage.getItem("pia.shelfCache.v1"),
    meta: localStorage.getItem("pia.shelfCacheMeta"),
  }));
  expect(cacheCleared).toEqual({ token: null, body: null, meta: null });
});
