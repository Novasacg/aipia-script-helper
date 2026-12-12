const loaded = new Set();
const failed = new Map();
const MAX_TRACKED = 500;
const FAIL_COOLDOWN_MS = 60_000;

export function clearFailedCovers() {
  failed.clear();
}

function safeCoverSrc(raw, { mini = false } = {}) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  try {
    const url = new URL(value, location.href);
    if (url.username || url.password || !["http:", "https:"].includes(url.protocol)) return "";
    if (url.origin === location.origin) return /^\/api(?:\/|$)/i.test(url.pathname) ? "" : url.href;
    if (!["https://static.aipiaxi.com", "https://img.baidu.com"].includes(url.origin)) return "";
    const width = mini ? 120 : 360;
    return /^https:\/\/static\.aipiaxi\.com\//i.test(value) && !/[?#]/.test(value)
      ? `${value}?imageView2/2/w/${width}/format/webp/q/80` : value;
  } catch {
    return "";
  }
}

export function updateCover(face, item, { mini = false, eager = false, highPriority = false } = {}) {
  if (!face || item.source === "upload" || !item.cover) return;
  const src = safeCoverSrc(item.cover, { mini });
  if (!src) return;
  const failedAt = failed.get(src);
  if (failedAt && Date.now() - failedAt < FAIL_COOLDOWN_MS) return;
  if (face.querySelector("img")?.src === src) return;
  const img = document.createElement("img");
  img.referrerPolicy = "no-referrer";
  img.loading = eager ? "eager" : "lazy";
  if (highPriority) img.fetchPriority = "high";
  img.decoding = "async";
  img.alt = "";
  img.classList.toggle("loaded", loaded.has(src));
  const markLoaded = () => {
    failed.delete(src);
    loaded.add(src);
    if (loaded.size > MAX_TRACKED) loaded.delete(loaded.values().next().value);
    img.classList.add("loaded");
    face.classList.remove("plain");
  };
  img.onload = markLoaded;
  img.onerror = () => {
    failed.set(src, Date.now());
    if (failed.size > MAX_TRACKED) failed.delete(failed.keys().next().value);
    img.remove();
    face.classList.add("plain");
  };
  face.append(img);
  img.src = src;
  // 命中浏览器缓存时立即展示,省去 250ms 淡入等待
  if (img.complete && img.naturalWidth > 0) markLoaded();
}

export function appendStatusBadges(parent, item, compact = false) {
  if (item.hasAnnotations) {
    const mark = document.createElement("span");
    mark.className = "ann-mark";
    mark.title = mark.textContent = "已标注";
    parent.append(mark);
  }
  if (item.maybeTruncated) {
    const warn = document.createElement("span");
    warn.className = "meta-warn";
    warn.title = "可能不完整";
    warn.textContent = compact ? "不完整" : warn.title;
    parent.append(warn);
  }
}

export function bookFace(item, { mini = false, progress = 0, eager = false, highPriority = false } = {}) {
  let hash = 0;
  for (const ch of String(item.id)) hash += ch.codePointAt(0);
  const face = document.createElement("span");
  face.className = `cover plain tint-${hash % 6}`;
  face.setAttribute("aria-hidden", "true");
  if (!mini) {
    const title = document.createElement("span");
    title.className = "plain-title";
    title.dataset.title = item.title;
    face.append(title);
    if (item.hasAnnotations || item.maybeTruncated) {
      const badges = document.createElement("span");
      badges.className = "cover-badges";
      appendStatusBadges(badges, item, true);
      face.append(badges);
    }
    if (progress >= 3 && progress < 97) {
      const bar = document.createElement("span");
      bar.className = "bar";
      const fill = document.createElement("i");
      fill.style.width = `${progress}%`;
      bar.append(fill);
      face.append(bar);
    }
  }
  updateCover(face, item, { mini, eager, highPriority });
  return face;
}
