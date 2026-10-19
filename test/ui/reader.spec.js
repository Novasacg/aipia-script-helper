import AxeBuilder from "@axe-core/playwright";
import assert from "node:assert/strict";
import { expect, test } from "@playwright/test";

const scripts = [
  {
    id: "alpha",
    title: "先打开的甲本",
    dialogueCount: 1,
    source: "upload",
    hasAnnotations: false,
    maybeTruncated: false,
  },
  {
    id: "beta",
    title: "后打开的乙本",
    dialogueCount: 1,
    source: "upload",
    hasAnnotations: false,
    maybeTruncated: false,
  },
];

const docs = {
  alpha: {
    id: "alpha",
    title: "先打开的甲本",
    description: "用来验证迟到响应不会覆盖新剧本。",
    source: "upload",
    roles: [{ name: "甲", colorIndex: 0, lineCount: 1 }],
    paragraphs: [{ id: "shared-line", index: 0, type: "dialogue", role: "甲", text: "这是甲本台词。" }],
  },
  beta: {
    id: "beta",
    title: "后打开的乙本",
    description: "这是用户最后选择的剧本。",
    source: "upload",
    roles: [{ name: "乙", colorIndex: 1, lineCount: 1 }],
    paragraphs: [{ id: "shared-line", index: 0, type: "dialogue", role: "乙", text: "这是乙本台词。" }],
  },
};

const emptyAnalysis = null;
const fullAnalysis = {
  overview: "甲在一次对峙中重新理解了旧关系。",
  characters: [{ name: "甲", profile: "表面强硬，内心仍想挽回关系。" }],
  performanceTips: ["前半段收住情绪，把真正的失控留到关系发生变化之后。"],
  overallScore: 82,
  scoreComment: "人物关系和开本体验都较稳定，中段转折略快。",
  aiProbability: 37,
  aiReason: "角色语感有差异，也保留了自然的回应和停顿。",
};
const emptyAnnotations = { items: {}, complete: false };

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

/** 书架是首页:正在读剧本时先点「返回书架」,再从书架打开另一本 */
async function openFromShelf(page, title) {
  if (await page.locator("#btn-back").isVisible()) await page.locator("#btn-back").click();
  await page.locator("#script-list").getByText(title, { exact: true }).click();
}

async function installSession(page) {
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("ui-test-token")));
}

function commonApiRoute(route, request) {
  const { pathname } = new URL(request.url());
  if (pathname === "/api/me") {
    return json(route, { name: "UI 测试用户", used: 0, limit: 10, bookmarkletImportEnabled: false });
  }
  if (pathname === "/api/scripts" && request.method() === "GET") return json(route, scripts);
  if (/^\/api\/annotations\/[^/]+$/.test(pathname) && request.method() === "GET") {
    return json(route, emptyAnnotations);
  }
  if (/^\/api\/analysis\/[^/]+$/.test(pathname) && request.method() === "GET") {
    return json(route, emptyAnalysis);
  }
  return null;
}

test("login gate renders without unexpected critical axe violations", async ({ page }) => {
  await page.route("**/api/**", (route) => json(route, { error: "未登录" }, 401));

  await page.goto("/");

  await expect(page.getByRole("heading", { name: "爱Pia戏剧本辅助" })).toBeVisible();
  await expect(page.getByPlaceholder("账号")).toBeVisible();
  await expect(page.getByPlaceholder("密码")).toBeVisible();
  await expect(page.getByRole("button", { name: /登\s*录/ })).toBeVisible();

  const results = await new AxeBuilder({ page }).include("#login-gate").analyze();
  const knownDebt = new Set(["color-contrast", "label"]);
  const unexpected = results.violations.filter(
    (violation) => ["critical", "serious"].includes(violation.impact ?? "") && !knownDebt.has(violation.id),
  );
  expect(unexpected, results.violations.map(({ id, impact }) => `${id}:${impact}`).join(", ")).toEqual([]);
});

test("the last reader selection wins when an older script response arrives late", async ({ page }) => {
  await installSession(page);
  const alphaRequested = deferred();
  const releaseAlpha = deferred();
  const alphaRouteSettled = deferred();

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const handled = commonApiRoute(route, request);
    if (handled) return handled;
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") {
      alphaRequested.resolve();
      await releaseAlpha.promise;
      try {
        await json(route, docs.alpha);
      } catch {
        // A valid fix may abort the stale request instead of merely ignoring its response.
      } finally {
        alphaRouteSettled.resolve();
      }
      return;
    }
    if (pathname === "/api/scripts/beta" && request.method() === "GET") return json(route, docs.beta);
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await expect(page.locator('#script-list li[data-id="alpha"]')).toBeVisible();
  await expect(page.locator("#login-gate")).toBeHidden();
  await expect(page.locator("#login-gate")).toHaveAttribute("hidden", "");

  await openFromShelf(page, docs.alpha.title);
  await alphaRequested.promise;
  await openFromShelf(page, docs.beta.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.beta.title);

  releaseAlpha.resolve();
  await alphaRouteSettled.promise;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));

  await expect(page.locator("#reader-title")).toHaveText(docs.beta.title);
  await expect(page).toHaveURL(/#beta$/);
});

test("an annotation session started for an old script cannot mutate the newly opened reader", async ({ page }) => {
  await installSession(page);
  const annotationRequested = deferred();
  const releaseAnnotation = deferred();
  const annotationRouteSettled = deferred();
  const annotation = {
    performance: "只属于甲本的表演指导",
    scene: "只属于甲本的场景",
    subtext: "只属于甲本的潜台词",
  };

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const handled = commonApiRoute(route, request);
    if (handled) return handled;
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") return json(route, docs.alpha);
    if (pathname === "/api/scripts/beta" && request.method() === "GET") return json(route, docs.beta);
    if (pathname === "/api/annotations/alpha" && request.method() === "POST") {
      annotationRequested.resolve();
      await releaseAnnotation.promise;
      const body =
        `event: item\ndata: ${JSON.stringify({ id: "shared-line", item: annotation, done: 1, total: 1 })}\n\n` +
        `event: done\ndata: ${JSON.stringify({ doc: { items: { "shared-line": annotation }, complete: true, skipped: [] }, fromCache: false })}\n\n`;
      try {
        await route.fulfill({ status: 200, contentType: "text/event-stream", body });
      } finally {
        annotationRouteSettled.resolve();
      }
      return;
    }
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await openFromShelf(page, docs.alpha.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.alpha.title);

  await page.locator("#btn-annotate").click();
  await annotationRequested.promise;
  await openFromShelf(page, docs.beta.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.beta.title);

  releaseAnnotation.resolve();
  await annotationRouteSettled.promise;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));

  await expect(page.locator('#reader [data-role="乙"]')).not.toHaveClass(/has-ann/);
  await expect(page.locator("#reader .ann-bar")).toHaveCount(0);
  await expect(page.locator("#btn-annotate")).toBeVisible();
  await expect(page.locator("#btn-annotate")).toHaveText("生成标注");
});

test("buffered annotation events are revealed one line at a time", async ({ page }) => {
  await installSession(page);
  const paragraphs = Array.from({ length: 3 }, (_, index) => ({
    id: `line-${index}`,
    index,
    type: "dialogue",
    role: "甲",
    text: `第 ${index} 句台词。`,
  }));
  const items = Object.fromEntries(paragraphs.map((paragraph) => [paragraph.id, {
    performance: `演${paragraph.index}`,
    scene: `景${paragraph.index}`,
    subtext: `心${paragraph.index}`,
  }]));

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const handled = commonApiRoute(route, request);
    if (handled) return handled;
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") {
      return json(route, {
        ...docs.alpha,
        roles: [{ name: "甲", colorIndex: 0, lineCount: 3 }],
        paragraphs,
      });
    }
    if (pathname === "/api/annotations/alpha" && request.method() === "POST") {
      const frames = paragraphs.map((paragraph, index) =>
        `event: item\ndata: ${JSON.stringify({
          id: paragraph.id,
          item: items[paragraph.id],
          done: index + 1,
          total: paragraphs.length,
        })}\n\n`
      ).join("") + `event: done\ndata: ${JSON.stringify({
        fromCache: false,
        doc: { items, skipped: [], complete: true },
      })}\n\n`;
      return route.fulfill({ status: 200, contentType: "text/event-stream", body: frames });
    }
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await openFromShelf(page, docs.alpha.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.alpha.title);
  await page.evaluate(() => {
    window.__annotationRevealLog = [];
    const reader = document.querySelector("#reader");
    const observer = new MutationObserver(() => {
      const count = reader.querySelectorAll(".ann-bar").length;
      const log = window.__annotationRevealLog;
      if (count > 0 && log.at(-1)?.count !== count) log.push({ count, at: performance.now() });
      if (count === 3) observer.disconnect();
    });
    observer.observe(reader, { childList: true, subtree: true });
  });

  await page.locator("#btn-annotate").click();
  await expect(page.locator("#reader .ann-bar")).toHaveCount(3);
  const revealLog = await page.evaluate(() => window.__annotationRevealLog);
  assert.deepEqual(revealLog.map((entry) => entry.count), [1, 2, 3]);
  assert.ok(revealLog[1].at - revealLog[0].at >= 20);
  assert.ok(revealLog[2].at - revealLog[1].at >= 20);
});

test("navigating back from the current script to an empty hash clears the reader", async ({ page }) => {
  await installSession(page);

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const handled = commonApiRoute(route, request);
    if (handled) return handled;
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") return json(route, docs.alpha);
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await openFromShelf(page, docs.alpha.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.alpha.title);
  await expect(page).toHaveURL(/#alpha$/);

  await page.goBack();

  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("#reader-title")).toHaveText("");
  await expect(page.locator("#reader-header")).toBeHidden();
  await expect(page.locator("#analysis-panel")).toBeHidden();
  await expect(page.locator("#library")).toBeVisible();
  await expect(page.locator("#main")).toBeHidden();
});

test("the back button returns to the shelf and the browser history stays clean", async ({ page }) => {
  await installSession(page);
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const handled = commonApiRoute(route, request);
    if (handled) return handled;
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") return json(route, docs.alpha);
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await openFromShelf(page, docs.alpha.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.alpha.title);
  await page.locator("#btn-back").click();
  await expect(page.locator("#library")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  // 返回键是后退一步而不是新压一条历史:浏览器「前进」能回到刚才的剧本
  await page.goForward();
  await expect(page.locator("#reader-title")).toHaveText(docs.alpha.title);
});

test("deleting the current script clears its hash and reload does not reopen it", async ({ page }) => {
  await installSession(page);
  let library = scripts.map((script) => ({ ...script }));
  let alphaGetCount = 0;

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === "/api/me") {
      return json(route, { name: "UI 测试用户", used: 0, limit: 10, bookmarkletImportEnabled: false });
    }
    if (pathname === "/api/scripts" && request.method() === "GET") return json(route, library);
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") {
      alphaGetCount += 1;
      return json(route, docs.alpha);
    }
    if (pathname === "/api/scripts/alpha" && request.method() === "DELETE") {
      library = library.filter((script) => script.id !== "alpha");
      return json(route, { ok: true });
    }
    if (/^\/api\/annotations\/[^/]+$/.test(pathname) && request.method() === "GET") {
      return json(route, emptyAnnotations);
    }
    if (/^\/api\/analysis\/[^/]+$/.test(pathname) && request.method() === "GET") {
      return json(route, emptyAnalysis);
    }
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await openFromShelf(page, docs.alpha.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.alpha.title);
  await expect(page).toHaveURL(/#alpha$/);

  // 阅读中从「更多」移出书架:不再弹确认框,直接回到书架,提示里可撤销
  await page.locator("#btn-more").click();
  await page.locator("#btn-remove").click();

  await expect(page.locator("#library")).toBeVisible();
  await expect(page.locator('#script-list li[data-id="alpha"]')).toHaveCount(0);
  await expect(page.locator("#status")).toContainText("已移出");
  await expect(page.locator("#status-action")).toHaveText("撤销");
  await expect(page.locator("#reader-title")).toHaveText("");
  expect(await page.evaluate(() => location.hash)).toBe("");
  expect(alphaGetCount).toBe(1);

  await page.reload();

  await expect(page.locator('#script-list li[data-id="beta"]')).toBeVisible();
  await expect(page.locator('#script-list li[data-id="alpha"]')).toHaveCount(0);
  await expect(page.locator("#main")).toBeHidden();
  expect(await page.evaluate(() => location.hash)).toBe("");
  expect(alphaGetCount).toBe(1);
});

test("a delayed analysis result from the first A session cannot update a later A session", async ({ page }) => {
  await installSession(page);
  const firstAnalysisRequested = deferred();
  const releaseFirstAnalysis = deferred();
  const firstAnalysisRouteSettled = deferred();
  let alphaAnalysisPosts = 0;

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const handled = commonApiRoute(route, request);
    if (handled) return handled;
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") return json(route, docs.alpha);
    if (pathname === "/api/scripts/beta" && request.method() === "GET") return json(route, docs.beta);
    if (pathname === "/api/analysis/alpha" && request.method() === "POST") {
      alphaAnalysisPosts += 1;
      firstAnalysisRequested.resolve();
      await releaseFirstAnalysis.promise;
      try {
        await json(route, { ...fullAnalysis, scoreComment: "过期的第一次 A 会话结果" });
      } catch {
        // Switching readers may abort this stale request before it can be fulfilled.
      } finally {
        firstAnalysisRouteSettled.resolve();
      }
      return;
    }
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await openFromShelf(page, docs.alpha.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.alpha.title);

  const analysisBlock = page.locator("#analysis-body");
  await analysisBlock.getByRole("button", { name: "生成分析", exact: true }).click();
  await firstAnalysisRequested.promise;

  await openFromShelf(page, docs.beta.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.beta.title);
  await openFromShelf(page, docs.alpha.title);
  await expect(page.locator("#reader-title")).toHaveText(docs.alpha.title);
  await expect(analysisBlock.locator(".analysis-empty")).toHaveCount(1);

  releaseFirstAnalysis.resolve();
  await firstAnalysisRouteSettled.promise;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));

  expect(alphaAnalysisPosts).toBe(1);
  await expect(analysisBlock.locator(".analysis-empty")).toHaveCount(1);
  await expect(analysisBlock).not.toContainText("过期的第一次 A 会话结果");
  await expect(analysisBlock.getByRole("button", { name: "生成分析", exact: true })).toBeVisible();
});

test("one analysis click starts one request and renders the complete result", async ({ page }) => {
  await installSession(page);
  const requested = deferred();
  const release = deferred();
  let posts = 0;

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const handled = commonApiRoute(route, request);
    if (handled) return handled;
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") return json(route, docs.alpha);
    if (pathname === "/api/analysis/alpha" && request.method() === "POST") {
      posts += 1;
      requested.resolve();
      await release.promise;
      return json(route, fullAnalysis);
    }
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await openFromShelf(page, docs.alpha.title);
  const analysisBlock = page.locator("#analysis-body");
  await analysisBlock.getByRole("button", { name: "生成分析", exact: true }).click();
  await requested.promise;

  await expect(page.locator(".analysis-pending")).toHaveCount(1);
  await expect(page.getByRole("button", { name: /同时生成/ })).toHaveCount(0);
  release.resolve();

  await expect(analysisBlock).toContainText("82");
  await expect(analysisBlock).toContainText("37");
  await expect(analysisBlock).toContainText(fullAnalysis.overview);
  await expect(analysisBlock).toContainText(fullAnalysis.performanceTips[0]);
  await expect(analysisBlock).toContainText(fullAnalysis.characters[0].profile);
  expect(posts).toBe(1);
});

test("cached complete analysis renders summary, characters, tips, then scores", async ({ page }) => {
  await installSession(page);

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === "/api/me") {
      return json(route, { name: "UI 测试用户", used: 0, limit: 10, bookmarkletImportEnabled: false });
    }
    if (pathname === "/api/scripts" && request.method() === "GET") return json(route, scripts);
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") return json(route, docs.alpha);
    if (pathname === "/api/annotations/alpha" && request.method() === "GET") return json(route, emptyAnnotations);
    if (pathname === "/api/analysis/alpha" && request.method() === "GET") return json(route, fullAnalysis);
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await openFromShelf(page, docs.alpha.title);

  await expect(page.locator("#analysis-body .analysis-content")).toHaveCount(1);
  const analysisBlock = page.locator("#analysis-body");
  await expect(analysisBlock).toContainText("综合评分");
  // 该 fixture 是尚无 aiAssessment 的旧缓存，不应套用新规则名称。
  await expect(analysisBlock).toContainText("旧版 AI 痕迹");
  await expect(analysisBlock).toContainText("剧情简介");
  await expect(analysisBlock).toContainText("演绎建议");
  await expect(analysisBlock).toContainText("人物小传");
  // 读本最常用的简介/人物在前,评分作为参考放最后
  expect(await analysisBlock.locator(".analysis-section > h4").allTextContents())
    .toEqual(["剧情简介", "人物小传", "演绎建议", "文本评估"]);
});


test("failed force regeneration restores the previous annotations", async ({ page }) => {
  await installSession(page);
  const forceRequested = deferred();
  const releaseForce = deferred();
  const oldAnnotation = {
    performance: "旧的表演指导",
    scene: "旧的场景",
    subtext: "旧的潜台词",
  };
  const replacement = {
    performance: "未提交的新指导",
    scene: "未提交的新场景",
    subtext: "未提交的新潜台词",
  };

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === "/api/me") {
      return json(route, { name: "UI 测试用户", used: 0, limit: 10, bookmarkletImportEnabled: false });
    }
    if (pathname === "/api/scripts" && request.method() === "GET") return json(route, scripts);
    if (pathname === "/api/scripts/alpha" && request.method() === "GET") return json(route, docs.alpha);
    if (pathname === "/api/annotations/alpha" && request.method() === "GET") {
      return json(route, { items: { "shared-line": oldAnnotation }, skipped: [], complete: true });
    }
    if (pathname === "/api/analysis/alpha" && request.method() === "GET") {
      return json(route, emptyAnalysis);
    }
    if (pathname === "/api/annotations/alpha" && request.method() === "POST") {
      forceRequested.resolve();
      await releaseForce.promise;
      const body =
        `event: item\ndata: ${JSON.stringify({ id: "shared-line", item: replacement, done: 1, total: 1 })}\n\n` +
        `event: error\ndata: ${JSON.stringify({ message: "模拟强制重标失败" })}\n\n`;
      try {
        await route.fulfill({ status: 200, contentType: "text/event-stream", body });
      } catch {
        // The error event aborts the stream after the client has consumed it.
      }
      return;
    }
    return json(route, { error: `unexpected mocked API request: ${request.method()} ${pathname}` }, 418);
  });

  await page.goto("/");
  await openFromShelf(page, docs.alpha.title);
  await expect(page.locator("#reader .ann-bar")).toContainText(oldAnnotation.performance);

  await page.locator("#btn-more").click();
  await page.locator("#btn-reannotate").click();
  await page.locator(".pia-modal [data-go]").click();
  await forceRequested.promise;

  await expect(page.locator("#reader .ann-bar")).toContainText(oldAnnotation.performance);
  await expect(page.locator("#reader .ann-bar")).not.toContainText(replacement.performance);

  releaseForce.resolve();
  await expect(page.locator("#status")).toContainText("模拟强制重标失败");
  await expect(page.locator("#reader .ann-bar")).toContainText(oldAnnotation.performance);
  await expect(page.locator("#reader .ann-bar")).not.toContainText(replacement.performance);
  await expect(page.locator("#btn-reannotate")).toBeEnabled();

  await page.locator("#btn-display").click();
  await page.locator("#toggle-collapse").check();
  await expect(page.locator("#reader .ann-bar")).toBeHidden();
  await expect(page.locator("#reader .ann-toggle")).toHaveCount(0);
  await expect(page.locator("#reader .dialogue.ann-foldable")).toHaveCount(1);
  await page.locator("#toggle-collapse").uncheck();
  await expect(page.locator("#reader .ann-bar")).toBeVisible();
});
