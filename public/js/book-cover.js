const loaded = new Set();
const failed = new Map();
const MAX_TRACKED = 500;
const FAIL_COOLDOWN_MS = 60_000;

export function clearFailedCovers() {
  failed.clear();
}

function safeCoverSrc(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  try {
    const url = new URL(value, location.href);
    if (url.origin === location.origin && !url.pathname.startsWith("/api/")) return value;
    if (url.protocol !== "https:") return "";
    return /^https:\/\/static\.aipiaxi\.com\//i.test(value) && !/[?#]/.test(value)
      ? value + "?imageView2/2/w/360/format/webp/q/80" : value;
  } catch {
    return "";
  }
}

export function updateCover(face, item) {
  if (!face || item.source === "upload" || !item.cover) return;
  const src = safeCoverSrc(item.cover);
  if (!src) return;
  const failedAt = failed.get(src);
  if (failedAt && Date.now() - failedAt < FAIL_COOLDOWN_MS) return;
  if (face.querySelector("img")?.src === src) return;
  const img = document.createElement("img");
  img.referrerPolicy = "no-referrer";
  img.loading = "lazy";
  img.decoding = "async";
  img.alt = "";
  img.classList.toggle("loaded", loaded.has(src));
  img.onload = () => {
    failed.delete(src);
    loaded.add(src);
    if (loaded.size > MAX_TRACKED) loaded.delete(loaded.values().next().value);
    img.classList.add("loaded");
    face.classList.remove("plain");
  };
  img.onerror = () => {
    failed.set(src, Date.now());
    if (failed.size > MAX_TRACKED) failed.delete(failed.keys().next().value);
    img.remove();
    face.classList.add("plain");
  };
  face.append(img);
  img.src = src;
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

export function bookFace(item, { mini = false, progress = 0 } = {}) {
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
  updateCover(face, item);
  return face;
}
