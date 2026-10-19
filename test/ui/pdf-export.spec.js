import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

function makeDoc(id, count, extra = []) {
  return {
    id, title: `${id} 导出测试`, description: "验证导出内容与完整文字分页。", source: "upload",
    roles: [{ name: "林夏", colorIndex: 0, lineCount: count }],
    paragraphs: [
      ...Array.from({ length: count }, (_, index) => ({
        id: `${id}-${index}`, index, type: "dialogue", role: "林夏",
        text: `${id} 第 ${index + 1} 句：我们把这些话慢慢说清楚，明天还要一起把故事演完。`,
      })),
      ...extra.map((paragraph, index) => ({ id: `${id}-extra-${index}`, index: count + index, ...paragraph })),
    ],
  };
}

async function installReader(page, doc) {
  const beta = makeDoc("beta", 2);
  await page.addInitScript(() => localStorage.setItem("pia.token", JSON.stringify("ui-test-token")));
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const body = pathname === "/api/me"
      ? { name: "导出测试", used: 0, limit: 10, bookmarkletImportEnabled: false }
      : pathname === "/api/scripts"
        ? [doc, beta].map((item) => ({ ...item, dialogueCount: item.paragraphs.length, hasAnnotations: false }))
        : pathname === `/api/scripts/${doc.id}` ? doc
          : pathname === "/api/scripts/beta" ? beta
            : pathname.startsWith("/api/annotations/") ? { items: {}, complete: false } : null;
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
  // Instrument, but still execute, the shipped html2canvas renderer. No PDF or
  // canvas output is stubbed: the browser must download a real jsPDF document.
  await page.route("**/vendor/html2canvas.esm.js?v=1", (route) => route.fulfill({
    contentType: "application/javascript",
    body: `import render from './html2canvas.esm.js?v=1&actual=1';
      export default async function(root, options) {
        const top = root.getBoundingClientRect().top;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        const lines = [];
        while (walker.nextNode()) {
          if (!walker.currentNode.textContent.trim()) continue;
          range.selectNodeContents(walker.currentNode);
          for (const rect of range.getClientRects()) {
            if (rect.width && rect.height) lines.push({top: rect.top-top, bottom:rect.bottom-top});
          }
        }
        window.__pdfCaptures ??= [];
        window.__pdfCaptures.push({y:options.y||0,height:options.height,width:options.width,
          scale:options.scale, text:root.textContent, lines,
          images:[...root.querySelectorAll('img')].map(img=>img.getBoundingClientRect().height)});
        const canvas = await render(root, options);
        canvas.dataset.pdfExportCapture = '1';
        return canvas;
      }`,
  }));
  await page.addInitScript(() => {
    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (...args) {
      if (args[0]?.dataset?.pdfExportCapture && args.length === 9) {
        window.__pdfSlices ??= [];
        window.__pdfSlices.push({ y: args[2], height: args[4] });
      }
      return drawImage.apply(this, args);
    };
  });
  await page.goto(`/#${doc.id}`);
  await expect(page.locator("#reader-title")).toHaveText(doc.title);
}

/** 导出在阅读顶栏的「更多」菜单里 */
async function openExport(page) {
  await page.locator("#btn-more").click();
  await page.locator("#btn-print").click();
}

async function expectRealPdf(download, testInfo, filename) {
  const path = testInfo.outputPath(filename);
  await download.saveAs(path);
  const bytes = await readFile(path);
  expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
  expect(bytes.length).toBeGreaterThan(20_000);
  const source = bytes.toString("latin1");
  const pageCount = [...source.matchAll(/\/Type \/Page\b/g)].length;
  expect(pageCount).toBeGreaterThan(1);
  expect([...source.matchAll(/\/Subtype \/Image\b/g)].length).toBeGreaterThanOrEqual(pageCount);
  return pageCount;
}

async function expectWholeLines(page, expectedPages) {
  const { captures, slices } = await page.evaluate(() => ({
    captures: window.__pdfCaptures, slices: window.__pdfSlices ?? [],
  }));
  const crops = slices.length
    ? slices.map((slice) => ({ y: slice.y / captures[0].scale, height: slice.height / captures[0].scale }))
    : captures;
  expect(crops).toHaveLength(expectedPages);
  let end = 0;
  for (const crop of crops) {
    expect(crop.y).toBeCloseTo(end, 3);
    expect(crop.height).toBeGreaterThan(0);
    end = crop.y + crop.height;
  }
  for (const crop of crops.slice(1)) {
    const cutLines = captures[0].lines.filter((line) => line.top < crop.y && line.bottom > crop.y);
    expect(cutLines, `page boundary ${crop.y} cuts text`).toEqual([]);
  }
  return captures;
}

test("real A4 download keeps the original script while lazy libraries load and cuts between lines", async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  const doc = makeDoc("alpha", 80);
  await installReader(page, doc);
  let release;
  let requested;
  const gate = new Promise((resolve) => { release = resolve; });
  const waiting = new Promise((resolve) => { requested = resolve; });
  await page.route("**/vendor/jspdf.browser.js?v=1", async (route) => {
    requested();
    await gate;
    await route.continue();
  });
  await openExport(page);
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载 PDF", exact: true }).click();
  await waiting;
  await page.evaluate(() => { location.hash = "beta"; });
  await expect(page.locator("#reader-title")).toHaveText("beta 导出测试");
  release();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("alpha 导出测试.pdf");
  const count = await expectRealPdf(download, testInfo, "short-a4.pdf");
  const captures = await expectWholeLines(page, count);
  expect(captures).toHaveLength(1); // one-shot canvas path
  expect(captures[0].text).toContain("alpha 第 80 句");
  expect(captures[0].text).not.toContain("beta");
});

test("real mobile download paginates a long script, oversized paragraph and tall image", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const doc = makeDoc("long", 140, [
    { type: "narration", text: "这段长旁白必须跨越多页，但是每一行字都应该保持完整。".repeat(100) },
    { type: "image", src: "/pdf-tall-test.svg" },
    { type: "narration", text: "长图之后的最后一段也必须完整保留。" },
  ]);
  await page.route("**/pdf-tall-test.svg", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="3000"><rect width="200" height="3000" fill="#5685a3"/><circle cx="100" cy="1500" r="80" fill="#fff"/></svg>',
  }));
  await installReader(page, doc);
  await openExport(page);
  await page.locator('label').filter({ has: page.locator('input[name="pe-layout"][value="mobile"]') }).click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "下载 PDF", exact: true }).click();
  const count = await expectRealPdf(await downloadPromise, testInfo, "long-mobile.pdf");
  const captures = await expectWholeLines(page, count);
  expect(captures.length).toBeGreaterThan(1); // bounded canvas per page path
  const pageHeight = Math.floor((170 - 12) * captures[0].width / (96 - 14));
  expect(Math.max(...captures.map((capture) => capture.height))).toBeLessThanOrEqual(pageHeight);
  expect(captures[0].images).toHaveLength(1);
  expect(captures[0].images[0]).toBeLessThan(pageHeight);
  expect(captures[0].text).toContain("长图之后的最后一段也必须完整保留");
});

test("system printing renders the captured script after navigation behind the export dialog", async ({ page }, testInfo) => {
  test.setTimeout(30_000);
  const doc = makeDoc("alpha", 40);
  await installReader(page, doc);
  await page.evaluate(() => {
    // Keep the print snapshot mounted until Chromium's real PDF renderer runs.
    const matchMedia = window.matchMedia.bind(window);
    window.matchMedia = (query) => query === "print"
      ? { matches: true, addEventListener() {}, removeEventListener() {} }
      : matchMedia(query);
    window.print = () => { window.__printRequested = true; };
  });
  await openExport(page);
  await page.evaluate(() => { location.hash = "beta"; });
  await expect(page.locator('body > #main #reader-title')).toHaveText("beta 导出测试");
  await page.getByRole("button", { name: "系统打印", exact: true }).click();
  await page.waitForFunction(() => window.__printRequested);
  await expect(page.locator("#pia-print-host #reader")).toContainText("alpha 第 40 句");
  await expect(page.locator("#pia-print-host")).not.toContainText("beta");
  const bytes = await page.pdf({ path: testInfo.outputPath("system-print.pdf"), preferCSSPageSize: true });
  expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
  expect(bytes.length).toBeGreaterThan(10_000);
  await expect(page.locator("#pia-print-host")).toHaveCount(0);
  await expect(page.locator("#reader-title")).toHaveText("beta 导出测试");
});
