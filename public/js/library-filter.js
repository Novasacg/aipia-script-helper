/**
 * 书架分类筛选(时代 × 类型)。
 * - 维度之间 AND、维度内部 OR;「未分类」= 该维度没有值(含尚未打标签)。
 * - 状态只放在 URL 查询串 ?era=&genre=(replaceState,不进后退栈),刷新/后退都保留。
 * - 词表来自 /api/tags/vocabulary,前端不写死。
 */
export const NONE = "none";
const STATUS_OPTIONS = [
  { key: "annotated", label: "已标注" },
  { key: "unannotated", label: "未标注" },
];
const DIMS = [
  { key: "era", param: "era", label: "时代" },
  { key: "genre", param: "genre", label: "类型" },
  { key: "status", param: "status", label: "状态" },
];

let vocab = null;
const labelMap = entries => new Map((entries ?? []).map(({ key, label }) => [key, label]));
const labels = { status: labelMap(STATUS_OPTIONS) };
const selected = { era: new Set(), genre: new Set(), status: new Set() };

export function setVocabulary(v, { pruneUrl = true } = {}) {
  vocab = v && Array.isArray(v.eras) && Array.isArray(v.genres) ? v : null;
  labels.era = labelMap(vocab?.eras);
  labels.genre = labelMap(vocab?.genres);
  labels.sub = labelMap(vocab?.subEras);
  if (!vocab) return;
  // 词表到位后重新校验 URL 里的值;仅服务端新鲜词表才清理未知值,避免旧本地缓存删掉新分类链接
  const before = location.search;
  readFilterFromUrl();
  if (pruneUrl) {
    const params = new URLSearchParams(before);
    if (DIMS.some((d) => params.has(d.param))) writeFilterToUrl();
  }
}
export const vocabulary = () => vocab;

function options(dim) {
  if (dim === "status") return STATUS_OPTIONS;
  if (!vocab) return [];
  return dim === "era" ? vocab.eras : vocab.genres;
}
function labelOf(dim, key) {
  if (key === NONE) return "未分类";
  return labels[dim]?.get(key) ?? key;
}

/** 一本剧本在某维度上的值(数组);空数组 = 未分类 */
function valuesOf(item, dim) {
  if (dim === "status") return [item?.hasAnnotations ? "annotated" : "unannotated"];
  const tags = item?.tags;
  if (!tags) return [];
  if (dim === "era") return tags.era ? [tags.era] : [];
  return Array.isArray(tags.genres) ? tags.genres : [];
}

function passesDim(item, dim) {
  const sel = selected[dim];
  if (!sel.size) return true;
  const vals = valuesOf(item, dim);
  if (!vals.length) return sel.has(NONE);
  return vals.some((v) => sel.has(v));
}

export function filterActive() {
  return selected.era.size > 0 || selected.genre.size > 0 || selected.status.size > 0;
}
export function itemPasses(item) {
  return passesDim(item, "era") && passesDim(item, "genre") && passesDim(item, "status");
}

/** 给书架行展示:「古风 · 虐恋 · 苦情」;fantasy-other 显示为细分名「架空奇幻」 */
export function tagText(tags) {
  if (!tags || !vocab) return "";
  const parts = [];
  if (tags.era) {
    const sub = tags.subEra === "fantasy-other" ? labels.sub.get(tags.subEra) : null;
    parts.push(sub ?? labelOf("era", tags.era));
  }
  for (const g of tags.genres ?? []) parts.push(labelOf("genre", g));
  return parts.join(" · ");
}

export function activeSelections() {
  return DIMS.flatMap(({ key: dim }) => [...selected[dim]].map(key => ({ dim, key, label: labelOf(dim, key) })));
}

export function removeSelection(dim, key) {
  selected[dim].delete(key);
  writeFilterToUrl();
}

export function filterLabel() {
  const names = activeSelections().map(selection => selection.label);
  return names.length > 3 ? `${names.length} 项筛选` : names.join(" · ");
}
export const selectedCount = () => selected.era.size + selected.genre.size + selected.status.size;

export function readFilterFromUrl() {
  const params = new URLSearchParams(location.search);
  for (const { key, param } of DIMS) {
    selected[key].clear();
    const raw = params.get(param);
    if (!raw) continue;
    const valid = new Set(key === "status" ? options(key).map((o) => o.key) : [NONE, ...options(key).map((o) => o.key)]);
    for (const v of raw.split(",")) {
      // 词表未加载时先原样保留,加载后再过滤掉未知值
      if (v && (key === "status" ? valid.has(v) : !vocab || valid.has(v))) selected[key].add(v);
    }
  }
}

function writeFilterToUrl() {
  const params = new URLSearchParams(location.search);
  for (const { key, param } of DIMS) {
    if (selected[key].size) params.set(param, [...selected[key]].join(","));
    else params.delete(param);
  }
  const qs = params.toString().replace(/%2C/gi, ",");
  history.replaceState(history.state, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
}

export function clearFilter() {
  selected.era.clear();
  selected.genre.clear();
  selected.status.clear();
  writeFilterToUrl();
}

function toggle(dim, key) {
  const sel = selected[dim];
  if (sel.has(key)) sel.delete(key);
  else sel.add(key);
  writeFilterToUrl();
}

const allCountsCache = new WeakMap();

export function invalidateCounts(items) {
  if (Array.isArray(items)) allCountsCache.delete(items);
}

function countsByValue(items, dim) {
  const counts = new Map();
  for (const item of items) {
    const vals = valuesOf(item, dim);
    if (!vals.length) counts.set(NONE, (counts.get(NONE) ?? 0) + 1);
    for (const v of vals) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return counts;
}

function cachedCountsByValue(items, dim) {
  if (!Array.isArray(items)) return countsByValue(items, dim);
  let byDim = allCountsCache.get(items);
  if (!byDim) {
    byDim = new Map();
    allCountsCache.set(items, byDim);
  }
  let counts = byDim.get(dim);
  if (!counts) {
    counts = countsByValue(items, dim);
    byDim.set(dim, counts);
  }
  return counts;
}

/**
 * 画筛选面板。items = 只经过搜索(不经筛选)的书架条目。
 * onChange 在点击后调用(由调用方重画列表);焦点会还给同一个 chip。
 */
export function renderFilter(container, items, onChange, { allItems = items } = {}) {
  if (!container) return;
  if (!vocab || !items) {
    container.hidden = true;
    container.textContent = "";
    return;
  }
  const active = document.activeElement;
  const focusFacet = active?.closest?.("[data-facet]") ? { dim: active.dataset.facet, value: active.dataset.value ?? "" } : null;
  const offsets = [...container.querySelectorAll(".facet-chips")].map(chips => [chips.dataset.dim, chips.scrollLeft]);
  container.textContent = "";
  for (const { key: dim, label } of DIMS) {
    const present = cachedCountsByValue(allItems, dim);
    const otherActive = DIMS.some(d => d.key !== dim && selected[d.key].size > 0);
    const counts = !otherActive && items === allItems
      ? present
      : countsByValue(otherActive ? items.filter(item => DIMS.every(d => d.key === dim || passesDim(item, d.key))) : items, dim);
    const row = document.createElement("div");
    row.className = "facet-row";
    row.setAttribute("role", "group");
    const labelId = `facet-${dim}-label`;
    row.setAttribute("aria-labelledby", labelId);
    const head = document.createElement("span");
    head.className = "facet-label";
    head.id = labelId;
    head.textContent = label;
    const chips = document.createElement("div");
    chips.className = "facet-chips";
    chips.dataset.dim = dim;
    const opts = dim === "status" ? options(dim).map((o) => o.key) : [...options(dim).map((o) => o.key), NONE];
    for (const value of opts) {
      const n = counts.get(value) ?? 0;
      const pressed = selected[dim].has(value);
      if (!present.has(value) && !pressed) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "facet-chip";
      b.dataset.facet = dim;
      b.dataset.value = value;
      b.setAttribute("aria-pressed", String(pressed));
      const name = labelOf(dim, value);
      b.setAttribute("aria-label", `${name},${n} 本`);
      if (!n && !pressed) b.setAttribute("aria-disabled", "true");
      const text = document.createElement("span");
      text.textContent = name;
      const count = document.createElement("span");
      count.className = "facet-n";
      count.textContent = String(n);
      count.setAttribute("aria-hidden", "true");
      b.append(text, count);
      b.onclick = () => {
        if (b.getAttribute("aria-disabled") === "true") return;
        toggle(dim, value);
        onChange();
      };
      chips.append(b);
    }
    if (!chips.childElementCount) continue;
    row.append(head, chips);
    container.append(row);
  }
  if (filterActive()) {
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "chip-btn facet-clear";
    clear.textContent = "清除筛选";
    clear.dataset.facet = "clear";
    clear.dataset.value = "";
    clear.onclick = () => {
      clearFilter();
      onChange();
    };
    container.append(clear);
  }
  container.hidden = false;
  for (const [dim, left] of offsets) {
    const chips = container.querySelector(`.facet-chips[data-dim="${dim}"]`);
    if (left && chips) chips.scrollLeft = left;
  }
  if (focusFacet) {
    const { dim, value } = focusFacet;
    const target = dim === "clear"
      ? container.querySelector(".facet-clear") ?? container.querySelector(".facet-chip")
      : container.querySelector(`[data-facet="${CSS.escape(dim)}"][data-value="${CSS.escape(value)}"]`);
    (target ?? container.querySelector(".facet-chip"))?.focus({ preventScroll: true });
  }
}
