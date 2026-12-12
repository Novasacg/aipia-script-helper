import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const credentials = { username: "回归读者", password: "regression-test-only" };

function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

async function startSession(page: Page, request: APIRequestContext) {
  const login = await request.post("/api/login", { data: credentials });
  await expect(login).toBeOK();
  const { token } = await login.json();
  await page.goto("/login.html");
  await page.evaluate((value) => localStorage.setItem("pia.token", JSON.stringify(value)), token);
}

test.beforeEach(async ({ page }) => {
  await page.route("https://static.aipiaxi.com/**", (route) => route.abort());
});

test("书架点击后阅读器入口和依赖并行下载", async ({ page, request }) => {
  await startSession(page, request);
  await page.route("**/api/scripts", (route) =>
    route.fulfill({ json: [{ id: "810001", title: "首页压测本 1" }] }),
  );
  const controller = gate();
  const dependency =
    process.env.PIA_TEST_BUILD === "1" ? /^\/assets\/dialog-[\w-]+\.js$/ : /^\/js\/reader\.js$/;
  await page.route(
    /\/(js\/reader-controller\.js\?|assets\/reader-controller-[\w-]+\.js$)/,
    async (route) => {
      await controller.ready;
      await route.continue();
    },
  );
  const paths: string[] = [];
  page.on("request", (req) => paths.push(new URL(req.url()).pathname));
  await page.goto("/");
  await page.locator("#script-list a.grow").first().click();
  try {
    await expect.poll(() => paths.some((path) => dependency.test(path))).toBe(true);
  } finally {
    controller.release();
  }
  await expect(page.locator("#reader .dialogue")).toContainText("开场台词");
  expect(paths.filter((path) => dependency.test(path))).toHaveLength(1);
});

for (const included of [true, false]) {
  test(`直达阅读器时先显示正文，迟到的书架${included ? "已包含剧本则只取一次" : "缺少剧本才补取一次"}`, async ({
    page,
    request,
  }) => {
    await startSession(page, request);
    const item = { id: "810002", title: "首页压测本 2" };
    const list = gate();
    let count = 0;
    await page.route("**/api/scripts", async (route) => {
      const first = ++count === 1;
      if (first) await list.ready;
      await route.fulfill({ json: included || !first ? [item] : [] });
    });
    try {
      await page.goto(`/#${item.id}`);
      await expect(page.locator("#reader .dialogue")).toContainText("开场台词");
    } finally {
      list.release();
    }
    await expect
      .poll(() =>
        page.evaluate(() => JSON.parse(localStorage.getItem("pia.shelfCache.v1") || "null")?.items),
      )
      .toContainEqual(expect.objectContaining(item));
    expect(count).toBe(included ? 1 : 2);
  });
}

test("添加已缓存的剧本只收摘要，进入阅读器再读取完整正文", async ({ page, request }) => {
  await startSession(page, request);
  await page.route("**/api/scripts", (route) => route.fulfill({ json: [] }), { times: 1 });
  await page.goto("/");
  await expect(page.locator("#script-list .empty")).toBeVisible();
  const added = page.waitForResponse(
    (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/api/scripts",
  );
  await page.locator("#script-url").fill("810003");
  await page.locator("#btn-fetch").click();
  const body = await (await added).json();
  expect(body).toMatchObject({ id: "810003", title: "首页压测本 3", fromCache: true });
  expect(body.paragraphs).toBeUndefined();
  await expect(page.locator("#reader .dialogue")).toContainText("开场台词");
});

test("过期后同账号重登直接续读，只在应用页请求一次 /api/me", async ({ page, request }) => {
  const login = await request.post("/api/login", { data: credentials });
  const { token } = await login.json();
  const { slug } = await (
    await request.get("/api/me", { headers: { authorization: `Bearer ${token}` } })
  ).json();
  await page.goto("/login.html?loginExpired=1");
  await page.evaluate(
    (slug) =>
      sessionStorage.setItem("pia.expiredReader", JSON.stringify({ slug, hash: "#810004" })),
    slug,
  );
  let meRequests = 0;
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/me") meRequests++;
  });
  await page.getByLabel("账号").fill(credentials.username);
  await page.getByLabel("密码").fill(credentials.password);
  await page.locator("#login-submit").click();
  await expect(page.locator("#reader .dialogue")).toContainText("开场台词");
  expect(meRequests).toBe(1);
});

test("首次访问保留地址参数，只加载登录所需的模块和样式", async ({ page }) => {
  const paths: string[] = [];
  page.on("request", (req) => paths.push(new URL(req.url()).pathname));
  await page.goto("/?from=link#810001");
  await expect(page).toHaveURL(/\/login\.html\?from=link#810001$/);
  await expect(page.locator("#login-gate:modal")).toBeVisible();
  await expect(page.locator("#login-username")).toBeFocused();
  expect(paths.filter((path) => /\/(main|reader|shelf)[.-]/.test(path))).toEqual([]);
  if (process.env.PIA_TEST_BUILD === "1") {
    expect(paths).not.toContain("/login.html");
    expect(paths.filter((path) => path.endsWith(".js")).length).toBe(1);
  }
});

test("生产资源支持 Brotli、Gzip、原文和跨编码的弱 ETag 校验", async ({ request }) => {
  test.skip(process.env.PIA_TEST_BUILD !== "1", "需要生产构建");
  const html = await (await request.get("/")).text();
  const paths = new Set(
    [...html.matchAll(/(?:href|src)="(\/assets\/[\w-]+\.(?:css|js))"/g)].map((m) => m[1]),
  );
  expect(paths.size).toBeGreaterThan(5);
  for (const path of paths) {
    const read = (encoding: string) =>
      request.get(path, { headers: { "accept-encoding": encoding } });
    const [br, gzip, raw] = await Promise.all([read("br,gzip"), read("gzip"), read("identity")]);
    expect(br.status()).toBe(200);
    expect(br.headers()["content-encoding"]).toBe("br");
    expect(br.headers()["cache-control"]).toContain("immutable");
    expect(br.headers()["vary"]).toContain("Accept-Encoding");
    expect(gzip.headers()["content-encoding"]).toBe("gzip");
    expect(raw.headers()["content-encoding"]).toBeUndefined();
    expect(await br.text()).toBe(await raw.text());
    expect(await gzip.text()).toBe(await raw.text());
    const revalidated = await request.get(path, {
      headers: { "accept-encoding": "gzip", "if-none-match": br.headers()["etag"]! },
    });
    expect(revalidated.status()).toBe(304);
  }
  const missing = await request.get("/assets/missing.js");
  expect(missing.status()).toBe(404);
  expect(missing.headers()["cache-control"]).toBe("no-store");
});
