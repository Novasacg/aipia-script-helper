import assert from "node:assert/strict";
import { test } from "node:test";

type Band = { top: number; bottom: number };
type Page = { y: number; height: number };
const modulePath = new URL("../public/js/pdf-pagination.js", import.meta.url).href;
const { paginateContent } = await import(modulePath) as {
  paginateContent: (total: number, height: number, bands?: { blocks?: Band[]; lines?: Band[] }) => Page[];
};

function assertCoverage(pages: Page[], total: number, maxHeight: number) {
  let y = 0;
  for (const page of pages) {
    assert.equal(page.y, y, "pages must not omit or duplicate content");
    assert.ok(page.height > 0 && page.height <= maxHeight);
    y += page.height;
  }
  assert.equal(y, Math.ceil(total));
}

test("PDF pagination moves complete dialogue blocks to the next page", () => {
  const pages = paginateContent(260, 100, {
    blocks: [{ top: 75, bottom: 130 }, { top: 160, bottom: 200 }],
  });
  assert.deepEqual(pages, [{ y: 0, height: 75 }, { y: 75, height: 85 }, { y: 160, height: 100 }]);
  assertCoverage(pages, 260, 100);
});

test("a paragraph taller than a page breaks between complete text lines", () => {
  const lines = Array.from({ length: 14 }, (_, index) => ({ top: index * 22 + 2.5, bottom: index * 22 + 19.5 }));
  const pages = paginateContent(310, 100, { blocks: [{ top: 0, bottom: 310 }], lines });
  assertCoverage(pages, 310, 100);
  for (const page of pages.slice(1)) {
    assert.ok(lines.every((line) => page.y <= line.top || page.y >= line.bottom), "a crop must not cut through a glyph");
  }
});

test("touching rounded block edges remain valid breaks instead of merging the entire script", () => {
  const pages = paginateContent(300, 100, {
    blocks: Array.from({ length: 10 }, (_, index) => ({ top: index * 30, bottom: (index + 1) * 30 })),
  });
  assert.deepEqual(pages, [
    { y: 0, height: 90 }, { y: 90, height: 90 }, { y: 180, height: 90 }, { y: 270, height: 30 },
  ]);
});

test("overlapping inline ranges and an image do not allow a cut through occupied content", () => {
  const lines = [{ top: 88, bottom: 103 }, { top: 92, bottom: 108 }, { top: 180, bottom: 267 }];
  const pages = paginateContent(290, 100, { lines });
  assert.deepEqual(pages, [
    { y: 0, height: 88 }, { y: 88, height: 92 }, { y: 180, height: 100 }, { y: 280, height: 10 },
  ]);
  assertCoverage(pages, 290, 100);
});

test("oversized unbreakable content and invalid rectangles cannot stall pagination", () => {
  const pages = paginateContent(251.5, 100, {
    blocks: [{ top: 0, bottom: 500 }],
    lines: [{ top: -20, bottom: 400 }, { top: Number.NaN, bottom: 60 }, { top: 100, bottom: 90 }],
  });
  assertCoverage(pages, 251.5, 100);
  assert.equal(pages.length, 3);
  assert.throws(() => paginateContent(100, 0), RangeError);
});
