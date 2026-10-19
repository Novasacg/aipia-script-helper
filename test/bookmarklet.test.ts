import assert from "node:assert/strict";
import vm from "node:vm";
import { after, test } from "node:test";

const globals = globalThis as typeof globalThis & { location?: { origin: string } };
const hadLocation = Object.hasOwn(globals, "location");
const originalLocation = globals.location;
Object.defineProperty(globals, "location", {
  configurable: true,
  value: { origin: "https://piaxi.fun", host: "piaxi.fun" },
});
// @ts-expect-error 前端是免构建 JS 模块，测试直接执行其真实导出。
const { bookmarkletHref } = await import("../public/js/bookmarklet.js");
after(() => {
  if (hadLocation) Object.defineProperty(globals, "location", { configurable: true, value: originalLocation });
  else delete globals.location;
});

function sourceFor(token: string): string {
  const href = bookmarkletHref(token);
  assert.ok(href.startsWith("javascript:"));
  return decodeURIComponent(href.slice("javascript:".length));
}

function runBookmarklet(hostname: string, token: string) {
  let alertMessage = "";
  let capturedToken = "";
  const badge = { style: {}, remove() {}, set textContent(_value: string) {} };
  const context = {
    location: { hostname, href: `https://${hostname}/article-detail/1` },
    alert(message: string) { alertMessage = message; },
    document: {
      title: "测试剧本",
      documentElement: { outerHTML: "<html><body>剧本</body></html>" },
      body: { innerText: "剧本".repeat(120), appendChild() {} },
      getElementById() { return null; },
      createElement() { return badge; },
    },
    setInterval(callback: () => void) {
      for (let i = 0; i < 4; i++) callback();
      return 1;
    },
    clearInterval() {},
    setTimeout() {},
    fetch(_url: string, options: { body: string }) {
      capturedToken = JSON.parse(options.body).token;
      return Promise.resolve({
        status: 200,
        json: async () => ({ ok: true, title: "测试剧本", dialogueCount: 1 }),
      });
    },
  };
  vm.runInNewContext(sourceFor(token), context);
  return { alertMessage, capturedToken };
}

test("书签生成器拒绝嵌入主会话 token", () => {
  assert.equal(bookmarkletHref("pia-s-main-session"), "#");
});

test("相似域不能运行书签或把受限凭据交给页面 fetch", () => {
  const result = runBookmarklet("fakeaipiaxi.com", "pia-b-acde1234");
  assert.match(result.alertMessage, /aipiaxi\.com/);
  assert.equal(result.capturedToken, "");
});

test("明确允许的爱Pia戏主机可使用受限凭据", () => {
  for (const hostname of ["aipiaxi.com", "www.aipiaxi.com"]) {
    const result = runBookmarklet(hostname, "pia-b-acde1234");
    assert.equal(result.alertMessage, "");
    assert.equal(result.capturedToken, "pia-b-acde1234");
  }
});

test("书签 401 时提示到本站重新生成并替换旧书签", async () => {
  const texts: string[] = [];
  const badge = { style: {}, remove() {}, set textContent(value: string) { texts.push(value); } };
  let resolveDone!: () => void;
  const finished = new Promise<void>((r) => { resolveDone = r; });
  const context = {
    location: { hostname: "www.aipiaxi.com", href: "https://www.aipiaxi.com/article-detail/1" },
    alert() {},
    document: {
      title: "测试剧本",
      documentElement: { outerHTML: "<html></html>" },
      body: { innerText: "剧本".repeat(120), appendChild() {} },
      getElementById() { return null; },
      createElement() { return badge; },
    },
    setInterval(callback: () => void) { for (let i = 0; i < 4; i++) callback(); return 1; },
    clearInterval() {},
    setTimeout() { resolveDone(); },
    fetch() {
      return Promise.resolve({ status: 401, json: async () => ({ error: "x", code: "bookmarklet_token_invalid" }) });
    },
  };
  vm.runInNewContext(sourceFor("pia-b-acde1234"), context);
  await finished;
  const last = texts.at(-1) ?? "";
  assert.match(last, /重新生成/);
  assert.match(last, /piaxi\.fun/);
});
