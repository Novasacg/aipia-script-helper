/** Merge occupied vertical ranges so a page break can only land between them. */
function mergeBands(bands, totalHeight) {
  const sorted = bands
    .filter(({ top, bottom }) => Number.isFinite(top) && Number.isFinite(bottom) && bottom > top)
    .map(({ top, bottom }) => ({
      top: Math.max(0, Math.floor(top)),
      bottom: Math.min(totalHeight, Math.ceil(bottom)),
    }))
    .filter(({ top, bottom }) => bottom > top)
    .sort((a, b) => a.top - b.top || a.bottom - b.bottom);
  const merged = [];
  for (const band of sorted) {
    const previous = merged[merged.length - 1];
    // Touching ranges have a legal boundary between them; merging them would
    // turn a run of short paragraphs into one giant, apparently unbreakable block.
    if (previous && band.top < previous.bottom) previous.bottom = Math.max(previous.bottom, band.bottom);
    else merged.push({ ...band });
  }
  return merged;
}

function safeEnd(bands, start, end) {
  // Find the last occupied range starting before the proposed page boundary.
  let low = 0;
  let high = bands.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (bands[mid].top < end) low = mid + 1;
    else high = mid;
  }
  const band = bands[low - 1];
  if (!band || band.bottom <= end) return end;
  return band.top > start ? band.top : null;
}

/**
 * Cover the complete document with contiguous page crops, each at most pageHeight.
 * Keep ordinary blocks together; a block taller than a page falls back to its
 * individual text lines. Oversized unbreakable content must still make progress.
 */
export function paginateContent(totalHeight, pageHeight, { blocks = [], lines = [], breaks = [] } = {}) {
  if (!Number.isFinite(totalHeight) || !Number.isFinite(pageHeight) || pageHeight < 1) {
    throw new RangeError("Invalid PDF page dimensions");
  }
  const total = Math.max(1, Math.ceil(totalHeight));
  const limit = Math.floor(pageHeight);
  const textBands = mergeBands(lines, total);
  const preferredBands = mergeBands([
    ...lines,
    ...blocks.filter(({ top, bottom }) => Math.ceil(bottom) - Math.floor(top) <= limit),
  ], total);
  const forcedBreaks = [...new Set(
    breaks.filter((y) => Number.isFinite(y)).map((y) => Math.ceil(y)).filter((y) => y > 0 && y < total),
  )].sort((a, b) => a - b);
  const pages = [];
  let start = 0;
  while (start < total) {
    const proposed = Math.min(start + limit, total);
    const forced = forcedBreaks.find((y) => y > start && y <= proposed);
    const end = forced ?? (proposed === total ? total :
      safeEnd(preferredBands, start, proposed) ?? safeEnd(textBands, start, proposed) ?? proposed);
    pages.push({ y: start, height: end - start });
    start = end;
  }
  return pages;
}
