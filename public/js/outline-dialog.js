import { closeModal, openModal, wireModalDialog } from "./dialog.js?v=6";

const flashTimers = new WeakMap();
const PAGE_SIZE = 120;

function jumpToParagraphIndex(index) {
  const reader = document.getElementById("reader");
  const target = reader?.querySelector(`[data-paragraph-index="${index}"]`);
  if (!target) return;
  const fold = target.closest("details.clutter-fold");
  if (fold && !fold.open) fold.open = true;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const far = Math.abs(target.getBoundingClientRect().top) > innerHeight * 2;
  target.scrollIntoView({ block: "start", behavior: reduced || far ? "auto" : "smooth" });
  // 长正文有 content-visibility:auto,首次跳转可能因上方估算高度偏差落偏,下一帧再校验一次
  if (reduced || far) {
    requestAnimationFrame(() => {
      if (!target.isConnected) return;
      const barBottom = document.getElementById("reader-bar")?.getBoundingClientRect().bottom ?? 52;
      if (Math.abs(target.getBoundingClientRect().top - (barBottom + 14)) > 24) {
        target.scrollIntoView({ block: "start", behavior: "auto" });
      }
    });
  }
  const focusTarget = target.querySelector(".dialogue.ann-foldable") ?? target;
  if (!focusTarget.hasAttribute("tabindex") && !focusTarget.matches("a[href], button, input, select, textarea, summary")) {
    focusTarget.tabIndex = -1;
  }
  focusTarget.focus({ preventScroll: true });
  clearTimeout(flashTimers.get(target));
  target.classList.remove("evidence-target");
  const _width = target.offsetWidth; // 强制完成移除动画类后的布局，使连续跳转也能重新播放。
  target.classList.add("evidence-target");
  flashTimers.set(target, setTimeout(() => {
    target.classList.remove("evidence-target");
    flashTimers.delete(target);
  }, 2400));
}

function appendHighlightedSnippet(container, rawText, query) {
  const clean = String(rawText ?? "").replace(/\s+/g, " ").trim();
  if (!query) {
    container.textContent = clean;
    return;
  }
  const lower = clean.toLowerCase();
  const hit = lower.indexOf(query);
  if (hit < 0) {
    container.textContent = clean;
    return;
  }
  const start = hit > 24 ? Math.max(0, hit - 16) : 0;
  const end = Math.min(clean.length, hit + query.length + 40);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  const before = clean.slice(start, hit);
  const match = clean.slice(hit, hit + query.length);
  const after = clean.slice(hit + query.length, end);
  if (prefix || before) container.append(document.createTextNode(prefix + before));
  const mark = document.createElement("mark");
  mark.className = "outline-hit";
  mark.textContent = match;
  container.append(mark);
  if (after || suffix) container.append(document.createTextNode(after + suffix));
}

/** 剧本目录与正文查找弹窗(快捷键 Ctrl/Cmd+K) */
export function openOutlineDialog(doc) {
  if (!doc || document.getElementById("outline-dialog")) return;
  const dialog = document.createElement("dialog");
  dialog.id = "outline-dialog";
  dialog.className = "pia-modal-dialog outline-dialog";
  dialog.setAttribute("aria-label", "目录与查找");
  dialog.innerHTML = `
    <div class="pia-modal">
      <div class="pia-modal-head">
        <h3>目录与查找</h3>
        <button class="pia-modal-x" type="button" title="关闭" aria-label="关闭" data-close>✕</button>
      </div>
      <div class="pia-modal-body">
        <input class="outline-search" type="search" placeholder="搜索台词、角色名或场景…" aria-label="在当前剧本中查找">
        <p class="outline-summary" data-outline-status role="status" aria-live="polite"></p>
        <ul class="outline-list"></ul>
      </div>
    </div>`;

  const input = dialog.querySelector(".outline-search");
  const statusEl = dialog.querySelector("[data-outline-status]");
  const list = dialog.querySelector(".outline-list");
  const KIND_LABEL = { heading: "场次", prelude: "幕", bgm: "BGM", sound: "音效", narration: "旁白", cast: "人物", lyrics: "歌词", announce: "提示" };
  const tocItems = doc.paragraphs.filter((p) => ["heading", "prelude", "bgm"].includes(p.type) && String(p.text ?? "").trim());
  let limit = PAGE_SIZE;

  const renderRows = ({ resetLimit = true, focusOffset = -1 } = {}) => {
    if (resetLimit) limit = PAGE_SIZE;
    const q = input.value.trim().toLowerCase();
    list.textContent = "";
    const allRows = q
      ? doc.paragraphs.filter((p) => {
          const text = String(p.text ?? "").toLowerCase();
          const role = String(p.role ?? "").toLowerCase();
          return (text && text.includes(q)) || (role && role.includes(q));
        })
      : tocItems;
    const rows = q ? allRows.slice(0, limit) : allRows;
    if (statusEl) {
      statusEl.classList.toggle("visually-hidden", !q || !allRows.length);
      if (!q) {
        statusEl.textContent = "";
      } else if (!allRows.length) {
        statusEl.textContent = "没有找到匹配的台词或段落";
      } else {
        statusEl.textContent = allRows.length > rows.length
          ? `找到 ${allRows.length} 条匹配，当前显示前 ${rows.length} 条`
          : `找到 ${allRows.length} 条匹配结果`;
      }
    }
    if (!rows.length) {
      const empty = document.createElement("li");
      empty.className = "outline-empty";
      if (q) empty.setAttribute("aria-hidden", "true");
      empty.textContent = q ? "没有找到匹配的台词或段落" : "这本没有分场或 BGM 标记,可以直接输入关键词查找";
      list.append(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const p of rows) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "outline-item";
      const kind = document.createElement("span");
      kind.className = `outline-kind${p.type === "bgm" ? " bgm" : ""}`;
      kind.textContent = p.type === "dialogue" ? (p.role || "台词") : (KIND_LABEL[p.type] || "正文");
      const text = document.createElement("span");
      text.className = "outline-text";
      appendHighlightedSnippet(text, p.text, q);
      btn.append(kind, text);
      btn.onclick = () => {
        jumpIndex = p.index;
        closeModal(dialog);
      };
      li.append(btn);
      frag.append(li);
    }
    if (q && allRows.length > rows.length) {
      const li = document.createElement("li");
      const more = document.createElement("button");
      more.type = "button";
      more.className = "outline-more";
      const remaining = allRows.length - rows.length;
      more.textContent = `显示更多（还有 ${remaining} 条）`;
      more.onclick = () => {
        const prevCount = rows.length;
        limit += PAGE_SIZE;
        renderRows({ resetLimit: false, focusOffset: prevCount });
      };
      li.append(more);
      frag.append(li);
    }
    list.append(frag);
    if (focusOffset >= 0) {
      const buttons = list.querySelectorAll(".outline-item");
      buttons[focusOffset]?.focus();
    }
  };
  input.addEventListener("input", () => renderRows({ resetLimit: true }));
  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      const first = list.querySelector(".outline-item, .outline-more");
      if (first) {
        event.preventDefault();
        first.focus();
      }
    } else if (event.key === "Enter") {
      const first = list.querySelector(".outline-item");
      if (first) {
        event.preventDefault();
        first.click();
      }
    }
  });
  list.addEventListener("keydown", (event) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = [...list.querySelectorAll(".outline-item, .outline-more")];
    const idx = buttons.indexOf(document.activeElement);
    if (idx < 0) return;
    event.preventDefault();
    if (event.key === "ArrowDown") {
      buttons[Math.min(buttons.length - 1, idx + 1)]?.focus();
    } else if (event.key === "ArrowUp") {
      if (idx === 0) input.focus();
      else buttons[idx - 1]?.focus();
    } else if (event.key === "Home") {
      buttons[0]?.focus();
    } else if (event.key === "End") {
      buttons[buttons.length - 1]?.focus();
    }
  });
  renderRows({ resetLimit: true });

  let jumpIndex = null;
  wireModalDialog(dialog, { onClose() {
    dialog.remove();
    if (jumpIndex !== null) jumpToParagraphIndex(jumpIndex);
  }, restoreFocus: true });
  dialog.querySelector("[data-close]").onclick = () => closeModal(dialog);
  openModal(dialog, { focusEl: input });
}
