import { askChoice, askConfirm, closeModal, openModal, wireModalDialog } from "./dialog.js?v=6";
import { cleanDescription } from "./http.js?v=2";
import { getAnnPrefs } from "./settings.js?v=10";
import { roleColor } from "./roles.js?v=4";
import { paginateContent } from "./pdf-pagination.js?v=2";
import { safeScriptImageSrc } from "./reader.js?v=20";

/**
 * 导出 PDF
 * 下载版由后台线程根据剧本数据排版。字库未覆盖的字符可使用图片版。
 * 兜底:系统打印 → 另存为 PDF(真文字可选可搜)。
 */

const PREF_KEY = "pia.printPrefs";

const SOURCE_LABEL = {
  "public-fetch": "公开抓取",
  "cookie-fetch": "Cookie代抓",
  bookmarklet: "书签导入",
  upload: "文件导入",
};

const LAYOUT_HINT = {
  a4: "标准 A4 纵向 · 适合打印或在电脑、平板上阅读",
  mobile: "窄页大字 · 适合在手机上滑动阅读",
};

const PAGE = {
  a4: { format: "a4", widthMm: 210, heightMm: 297, marginX: 15, marginY: 11 },
  mobile: { format: [96, 170], widthMm: 96, heightMm: 170, marginX: 7, marginY: 6 },
};

const DEFAULTS = {
  layout: "a4",
  color: "color",
  cover: true,
  analysis: false,
  highlightMine: false,
  performance: true,
  scene: true,
  subtext: true,
  credits: false,
};

/** 制作信息折叠：默认不导出;勾选时去掉「制作信息 · N 段」那一行，原文按普通段落排版 */
function applyCreditsPref(root, include) {
  for (const fold of root.querySelectorAll("details.clutter-fold")) {
    if (!include) {
      fold.remove();
      continue;
    }
    fold.querySelector(":scope > summary")?.remove();
    fold.replaceWith(...fold.childNodes);
  }
}

function loadPrefs() {
  const ann = getAnnPrefs();
  const base = {
    ...DEFAULTS,
    performance: ann.performance,
    scene: ann.scene,
    subtext: ann.subtext,
  };
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(PREF_KEY) || "null");
  } catch {
    saved = null;
  }
  const merged = saved && typeof saved === "object" ? { ...base, ...saved } : base;
  return {
    ...merged,
    layout: merged.layout === "mobile" ? "mobile" : "a4",
    color: merged.color === "mono" ? "mono" : "color",
  };
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function sanitizeFilename(name) {
  const base = String(name || "剧本")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return base || "剧本";
}

function pageSpec(layout) {
  return layout === "mobile" ? PAGE.mobile : PAGE.a4;
}

let modalOpen = false;
let exportBusy = false;

class ExportCancelledError extends Error {
  constructor() {
    super("已取消导出");
    this.name = "ExportCancelledError";
  }
}

/**
 * @param {() => ({doc:any, analysis:any, annotations:any, myRoles:string[]})} getState
 */
export function openPrintExport(getState, { onBusy = null } = {}) {
  if (modalOpen) return;
  if (exportBusy) {
    onBusy?.();
    return;
  }
  const state = getState() || {};
  if (!state.doc) return;
  // Capture once, while the dialog still belongs to this reader. Lazy imports,
  // annotation streams and later navigation must not change an export in flight.
  const snapshot = captureExportState(state);

  const hasAnalysis = Boolean(snapshot.analysis);
  const hasMine = (Array.isArray(snapshot.myRoles) && snapshot.myRoles.length > 0)
    || Boolean(snapshot.reader?.querySelector(".dialogue.mine"));
  const savedPrefs = loadPrefs();
  const prefs = { ...savedPrefs };
  if (!hasAnalysis) prefs.analysis = false;
  if (!hasMine) prefs.highlightMine = false;
  const hasCredits = Boolean(snapshot.reader?.querySelector(".clutter-fold"));

  modalOpen = true;
  let dialog;
  try {
  dialog = el("dialog", "pia-modal-dialog");
  dialog.setAttribute("aria-label", "导出 PDF 设置");
  dialog.innerHTML = `
    <div class="pia-modal">
      <div class="pia-modal-head">
        <h3>导出 PDF</h3>
        <button class="pia-modal-x" type="button" title="关闭" aria-label="关闭" data-close>✕</button>
      </div>
      <div class="pia-modal-body">
        <p class="pia-hint pia-hint-top">下载版使用固定字体和分页，文字可复制、可搜索。需要纸质本时，可直接打印下载好的 PDF。</p>
        <fieldset class="pia-field">
          <legend class="pia-field-label">版式</legend>
          <div class="pia-seg" data-seg="layout">
            <label><input type="radio" name="pe-layout" value="a4"><span>A4 / 桌面</span></label>
            <label><input type="radio" name="pe-layout" value="mobile"><span>手机</span></label>
          </div>
          <p class="pia-hint" data-layout-hint></p>
        </fieldset>
        <fieldset class="pia-field">
          <legend class="pia-field-label">配色</legend>
          <div class="pia-seg" data-seg="color">
            <label><input type="radio" name="pe-color" value="color"><span>彩色</span></label>
            <label><input type="radio" name="pe-color" value="mono"><span>黑白省墨</span></label>
          </div>
        </fieldset>
        <fieldset class="pia-field">
          <legend class="pia-field-label">包含内容</legend>
          <label class="pia-check"><input type="checkbox" data-k="cover"> <span>封面页(标题 · 简介 · 角色表 · 日期)</span></label>
          <label class="pia-check"><input type="checkbox" data-k="analysis"> <span>剧本分析(简介 · 人物 · 演绎建议)</span><span class="pia-na" data-na-analysis hidden>未生成</span></label>
          <label class="pia-check"><input type="checkbox" data-k="highlightMine"> <span>高亮「我的角色」</span><span class="pia-na" data-na-mine hidden>未设置</span></label>
          <label class="pia-check" data-credits-row hidden><input type="checkbox" data-k="credits"> <span>制作信息(编剧、后期、版权等)</span></label>
        </fieldset>
        <fieldset class="pia-field">
          <legend class="pia-field-label">台词标注</legend>
          <label class="pia-check"><input type="checkbox" data-k="performance"> <span class="tag tag-perf">演</span> <span>表演指导</span></label>
          <label class="pia-check"><input type="checkbox" data-k="scene"> <span class="tag tag-scene">景</span> <span>场景沉浸</span></label>
          <label class="pia-check"><input type="checkbox" data-k="subtext"> <span class="tag tag-sub">心</span> <span>潜台词</span></label>
        </fieldset>
      </div>
      <div class="pia-modal-foot pia-modal-foot-export">
        <button class="pia-btn-ghost" type="button" data-close>取消</button>
        <button class="pia-btn-ghost" type="button" data-print title="浏览器打印,可选「另存为 PDF」;文字可选可搜">系统打印<small>可另存 PDF · 文字可选</small></button>
        <button class="pia-btn-go" type="button" data-go>下载 PDF<small>固定版式 · 文字可选</small></button>
      </div>
    </div>`;

  const q = (sel) => dialog.querySelector(sel);
  (q(`input[name="pe-layout"][value="${prefs.layout}"]`) ?? q('input[name="pe-layout"][value="a4"]')).checked = true;
  (q(`input[name="pe-color"][value="${prefs.color}"]`) ?? q('input[name="pe-color"][value="color"]')).checked = true;
  const layoutHint = q("[data-layout-hint]");
  const renderLayoutHint = () => {
    layoutHint.textContent = LAYOUT_HINT[dialog.querySelector('input[name="pe-layout"]:checked').value];
  };
  renderLayoutHint();
  dialog.querySelectorAll('input[name="pe-layout"]').forEach((r) => (r.onchange = renderLayoutHint));

  for (const key of ["cover", "analysis", "highlightMine", "performance", "scene", "subtext", "credits"]) {
    const input = q(`input[data-k="${key}"]`);
    input.checked = Boolean(prefs[key]);
  }
  if (!hasAnalysis) {
    q('input[data-k="analysis"]').disabled = true;
    q("[data-na-analysis]").hidden = false;
  }
  q("[data-credits-row]").hidden = !hasCredits;
  if (!hasMine) {
    q('input[data-k="highlightMine"]').disabled = true;
    q("[data-na-mine]").hidden = false;
  }

  let pending = null; // { mode: 'download'|'print', prefs }

  const readFormPrefs = () => ({
    layout: dialog.querySelector('input[name="pe-layout"]:checked').value,
    color: dialog.querySelector('input[name="pe-color"]:checked').value,
    cover: q('input[data-k="cover"]').checked,
    analysis: hasAnalysis && q('input[data-k="analysis"]').checked,
    highlightMine: hasMine && q('input[data-k="highlightMine"]').checked,
    performance: q('input[data-k="performance"]').checked,
    scene: q('input[data-k="scene"]').checked,
    subtext: q('input[data-k="subtext"]').checked,
    credits: hasCredits && q('input[data-k="credits"]').checked,
  });

  const finalize = () => {
    modalOpen = false;
    dialog.remove();
    if (!pending) return;
    const job = pending;
    pending = null;
    if (job.mode === "print") void runSystemPrint(snapshot, job.prefs);
    else void runTextDownload(snapshot, job.prefs);
  };

  const persistPrefs = (next) => {
    savePrefs({
      ...savedPrefs,
      ...next,
      analysis: hasAnalysis ? next.analysis : savedPrefs.analysis,
      highlightMine: hasMine ? next.highlightMine : savedPrefs.highlightMine,
      credits: hasCredits ? next.credits : savedPrefs.credits,
    });
  };

  wireModalDialog(dialog, { onClose: finalize });
  for (const control of dialog.querySelectorAll("[data-close]")) control.onclick = () => closeModal(dialog);
  q("[data-go]").onclick = () => {
    const next = readFormPrefs();
    persistPrefs(next);
    pending = { mode: "download", prefs: next };
    closeModal(dialog);
  };
  q("[data-print]").onclick = () => {
    const next = readFormPrefs();
    persistPrefs(next);
    pending = { mode: "print", prefs: next };
    closeModal(dialog);
  };

  openModal(dialog, { focusEl: q('input[name="pe-layout"]:checked') ?? q("[data-go]") });
  } catch (error) {
    dialog?.remove();
    modalOpen = false;
    throw error;
  }
}

/* ── 进度条 ── */

let progressTimer;
function showExportProgress(text, opts = 0) {
  const { dismissAfter = 0, onCancel = null } = typeof opts === "object" && opts ? opts : { dismissAfter: opts };
  clearTimeout(progressTimer);
  let node = document.getElementById("pia-export-progress");
  if (!node) {
    node = el("div", "pia-export-progress");
    node.id = "pia-export-progress";
    node.setAttribute("role", "status");
    node.setAttribute("aria-live", "polite");
    const msg = el("span", "pia-export-text");
    const cancel = el("button", "pia-export-cancel", "取消");
    cancel.type = "button";
    cancel.hidden = true;
    node.append(msg, cancel);
    document.body.append(node);
  }
  node.hidden = false;
  node.querySelector(".pia-export-text").textContent = text;
  const cancelBtn = node.querySelector(".pia-export-cancel");
  if (onCancel) {
    cancelBtn.hidden = false;
    cancelBtn.onclick = onCancel;
    node.classList.add("has-cancel");
  } else {
    cancelBtn.hidden = true;
    cancelBtn.onclick = null;
    node.classList.remove("has-cancel");
  }
  if (dismissAfter) progressTimer = setTimeout(hideExportProgress, dismissAfter);
}

function hideExportProgress() {
  clearTimeout(progressTimer);
  const node = document.getElementById("pia-export-progress");
  if (node) node.remove();
}

/** 由 analysis 数据直接生成干净的分析 DOM,保证文字 PDF、图片 PDF、系统打印三路一致(不受当前标签页/收起态影响) */
function buildAnalysisSection(analysis, doc, { withHeading = true } = {}) {
  const wrap = el("section", "export-analysis");
  if (withHeading) wrap.append(el("h2", "", "剧本分析"));
  if (analysis.truncated) {
    wrap.append(el("p", "ai-meta", "⚠ 仅基于可见片段(疑似截断/付费预览),仅供参考"));
  }
  if (analysis.overview) {
    const sec = el("section", "analysis-section");
    sec.append(el("h3", "", "剧情简介"), el("p", "", analysis.overview));
    wrap.append(sec);
  }
  if (Array.isArray(analysis.characters) && analysis.characters.length) {
    const sec = el("section", "analysis-section");
    sec.append(el("h3", "", "人物小传"));
    const colorOf = new Map((doc?.roles ?? []).map((r) => [r.name, roleColor(r.colorIndex)]));
    for (const ch of analysis.characters) {
      const card = el("div", "char-card");
      const name = el("h4", "", ch.name);
      name.style.color = colorOf.get(ch.name) ?? "var(--ink)";
      card.append(name, el("p", "", ch.profile));
      sec.append(card);
    }
    wrap.append(sec);
  }
  const tips = Array.isArray(analysis.performanceTips) ? analysis.performanceTips.filter(Boolean) : [];
  if (tips.length) {
    const sec = el("section", "analysis-section");
    sec.append(el("h3", "", "演绎建议"));
    const list = el("ol", "tip-list");
    for (const tip of tips) list.append(el("li", "", tip));
    sec.append(list);
    wrap.append(sec);
  }
  return wrap;
}

/* ── 离屏导出 DOM ── */

function exportDate() {
  const now = new Date();
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`;
}

function buildCover(doc) {
  const dialogueCount = (doc.paragraphs || []).filter((p) => p.type === "dialogue").length;
  const wrap = el("section", "print-cover");

  wrap.append(el("div", "pc-brand", "走本记 · 台本批注"));
  wrap.append(el("h1", "pc-title", doc.title || "未命名剧本"));

  const metaBits = [SOURCE_LABEL[doc.source] || doc.source, `本号 ${doc.id}`, `${dialogueCount} 句台词`].filter(
    Boolean,
  );
  wrap.append(el("div", "pc-meta", metaBits.join("　·　")));
  if (doc.maybeTruncated) wrap.append(el("div", "pc-warn", "⚠ 可能不完整(疑似截断 / 付费预览)"));
  const desc = cleanDescription(doc.description, doc.title);
  if (desc) wrap.append(el("p", "pc-desc", desc));

  if (doc.roles && doc.roles.length) {
    const box = el("div", "pc-roles");
    box.append(el("div", "pc-roles-h", "出场角色"));
    const grid = el("div", "pc-roles-grid");
    for (const r of doc.roles) {
      const item = el("div", "pc-role");
      const dot = el("span", "pc-dot");
      dot.style.background = roleColor(r.colorIndex);
      item.append(dot, el("span", "pc-role-name", r.name), el("span", "pc-role-cnt", `${r.lineCount} 句`));
      grid.append(item);
    }
    box.append(grid);
    wrap.append(box);
  }

  const foot = el("div", "pc-foot");
  foot.append(el("span", "pc-date", `导出于 ${exportDate()}`));
  wrap.append(foot);
  return wrap;
}

function captureExportState(state) {
  const { main: preMain, ...rest } = state;
  const main = preMain ?? document.getElementById("main")?.cloneNode(true) ?? null;
  const panel = main?.querySelector("#analysis-panel");
  return {
    ...structuredClone(rest),
    main,
    reader: main?.querySelector("#reader") ?? null,
    analysisPanel: panel && !panel.hidden ? panel : null,
  };
}

function buildExportRoot(snapshot, prefs) {
  const { doc } = snapshot;
  const page = pageSpec(prefs.layout);
  const contentWidthMm = page.widthMm - page.marginX * 2;
  const root = el("div", "pia-export-root");
  root.setAttribute("data-theme", "light");
  if (prefs.layout === "mobile") root.classList.add("export-layout-mobile");
  if (prefs.color === "mono") root.classList.add("export-mono");
  if (prefs.highlightMine) root.classList.add("export-mine");
  if (!prefs.performance) root.classList.add("export-no-perf");
  if (!prefs.scene) root.classList.add("export-no-scene");
  if (!prefs.subtext) root.classList.add("export-no-sub");
  root.style.width = `${contentWidthMm}mm`;

  if (prefs.cover) {
    const cover = buildCover(doc);
    cover.classList.add("export-cover");
    root.append(cover);
  } else {
    root.append(el("h2", "export-title", doc.title || "剧本"));
    const desc = cleanDescription(doc.description, doc.title);
    if (desc) root.append(el("p", "export-desc", desc));
  }

  if (prefs.analysis && snapshot.analysis) {
    root.append(buildAnalysisSection(snapshot.analysis, doc));
  }

  const reader = snapshot.reader;
  if (reader) {
    const clone = reader.cloneNode(true);
    clone.removeAttribute("id");
    clone.classList.add("export-reader");
    applyCreditsPref(clone, Boolean(prefs.credits));
    for (const toggle of clone.querySelectorAll(".ann-toggle, .ann-play")) toggle.remove();
    // 折叠态台词行是可点开关;导出纸面上只是普通文本
    for (const line of clone.querySelectorAll(".dialogue.ann-foldable")) {
      for (const name of ["role", "tabindex", "aria-expanded", "aria-controls", "aria-description", "title"]) line.removeAttribute(name);
      line.classList.remove("ann-foldable", "ann-open");
    }
    for (const bar of clone.querySelectorAll(".ann-bar")) {
      bar.classList.remove("pinned");
      bar.style.display = "";
    }
    // 用匿名 CORS 加载导出副本；系统打印仍使用阅读页原本的插图。
    for (const img of clone.querySelectorAll("img")) {
      img.crossOrigin = "anonymous";
      img.loading = "eager";
    }
    // content-visibility 会让截图丢内容
    for (const block of clone.querySelectorAll(".line-block, .para")) {
      block.style.contentVisibility = "visible";
    }
    root.append(clone);
  }

  return root;
}

function mountExportRoot(root) {
  const host = el("div", "pia-export-host");
  host.setAttribute("aria-hidden", "true");
  host.inert = true;
  host.append(root);
  document.body.append(host);
  return host;
}

// decode、字体和截图组件没有统一的原生取消接口。结束任一等待时立即注销计时与监听。
async function bounded(promise, signal, ms) {
  if (signal.aborted) throw new ExportCancelledError();
  let timer, cancel;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      cancel = () => reject(new ExportCancelledError());
      signal.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => reject(new Error("导出准备超时")), ms);
    })]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

async function waitForPaint(root, signal) {
  await Promise.all([...root.querySelectorAll("img")].map(async (img) => {
    try {
      await bounded(img.decode(), signal, 8000);
    } catch (error) {
      img.removeAttribute("src");
      if (signal.aborted) throw error;
      img.replaceWith(el("div", "export-img-ph", "[图片加载失败]"));
    }
  }));
  try {
    if (document.fonts?.ready) await bounded(document.fonts.ready, signal, 5000);
  } catch (error) {
    if (signal.aborted) throw error;
    // 字体超时后使用系统字体，继续排版。
  }
  await bounded(new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))), signal, 3000);
  await bounded(new Promise(resolve => setTimeout(resolve, 80)), signal, 1000);
}

async function readPicture(src, mono, signal) {
  const safeSrc = safeScriptImageSrc(src);
  if (!safeSrc) return null;
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.referrerPolicy = "no-referrer";
  img.src = safeSrc;
  const canvas = document.createElement("canvas");
  try {
    await bounded(img.decode(), signal, 8000);
    const ratio = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    if (mono) {
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < pixels.data.length; i += 4) {
        const gray = Math.round(0.299 * pixels.data[i] + 0.587 * pixels.data[i + 1] + 0.114 * pixels.data[i + 2]);
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = gray;
      }
      ctx.putImageData(pixels, 0, 0);
    }
    const data = canvas.toDataURL("image/jpeg", 0.9);
    return { width: img.naturalWidth, data };
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  } finally {
    img.removeAttribute("src");
    canvas.width = canvas.height = 0;
  }
}

async function typeset(job, { signal, onCancel } = {}) {
  if (signal?.aborted) throw new ExportCancelledError();
  const worker = new Worker(new URL("./pdf-worker.js?v=6", import.meta.url));
  let onAbort = null;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => {
        worker.terminate();
        reject(new ExportCancelledError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.onerror = () => reject(new Error("无法启动 PDF 排版组件"));
      worker.onmessageerror = () => reject(new Error("无法读取 PDF 导出结果"));
      worker.onmessage = ({ data }) => {
        if (signal?.aborted) return;
        if (data.progress) showExportProgress(data.progress, { onCancel });
        else if (data.error) reject(new Error(data.error));
        else resolve(data);
      };
      worker.postMessage(job);
    });
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    worker.terminate();
  }
}

function missingImageChoice(missing) {
  return askChoice({
    title: "PDF 导出", message: `有 ${missing} 张插图无法嵌入下载版。要改用系统打印吗？也可以继续下载带图片占位符的 PDF。`,
    confirmLabel: "使用系统打印", secondaryLabel: "继续下载",
  });
}

async function runTextDownload(snapshot, prefs) {
  if (exportBusy) return;
  exportBusy = true;
  const abort = new AbortController();
  const onCancel = () => abort.abort();
  try {
    const { doc, analysis, annotations, myRoles } = snapshot;
    const ranges = prefs.credits ? [] : doc.clutter?.ranges || [];
    const paragraphs = doc.paragraphs.filter((p) => !ranges.some((r) => r.start <= p.index && p.index <= r.end));
    const sources = [...new Set(paragraphs.filter((p) => p.type === "image" && p.src).map((p) => p.src))];
    const pictures = new Map();
    if (sources.length) showExportProgress("正在准备插图…", { onCancel });
    // Limit the number of decoded canvases held at once on phones.
    for (let i = 0; i < sources.length; i += 3) {
      if (abort.signal.aborted) throw new ExportCancelledError();
      await Promise.all(sources.slice(i, i + 3).map(async (src) => {
        pictures.set(src, await readPicture(src, prefs.color === "mono", abort.signal));
      }));
    }
    if (abort.signal.aborted) throw new ExportCancelledError();
    const missing = paragraphs.filter((p) => p.type === "image" && p.src && !pictures.get(p.src)).length;
    if (missing) {
      const choice = await missingImageChoice(missing);
      if (abort.signal.aborted) throw new ExportCancelledError();
      if (choice !== "secondary") {
        hideExportProgress();
        if (choice === "confirm") await runSystemPrint(snapshot, prefs);
        return;
      }
    }
    showExportProgress("正在准备 PDF 字体…", { onCancel });
    const { blob, missing: glyphs } = await typeset({
      doc: {
        ...doc, paragraphs,
        description: cleanDescription(doc.description, doc.title),
        dialogueCount: doc.paragraphs.filter((p) => p.type === "dialogue").length,
      },
      analysis, annotations, myRoles, prefs, pictures, page: pageSpec(prefs.layout),
      source: SOURCE_LABEL[doc.source] || doc.source, date: exportDate(),
    }, { signal: abort.signal, onCancel });
    if (abort.signal.aborted) throw new ExportCancelledError();
    if (glyphs) {
      hideExportProgress();
      if (await askConfirm({
        title: "PDF 导出", message: `固定字库缺少以下字符：${glyphs}。要改为下载保留这些字符的图片版 PDF 吗？`,
        confirmLabel: "下载图片版",
      })) {
        exportBusy = false;
        await runImageDownload(snapshot, prefs);
      }
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = el("a");
    link.href = url;
    link.download = sanitizeFilename(doc.title) + ".pdf";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showExportProgress("已开始下载", 1200);
  } catch (error) {
    if (error instanceof ExportCancelledError || abort.signal.aborted) {
      showExportProgress("已取消导出", 1400);
      return;
    }
    console.error("[export-pdf]", error);
    hideExportProgress();
    if (await askConfirm({
      title: "PDF 导出", message: `导出 PDF 失败：${error.message || error}。要改用系统打印吗？`,
      confirmLabel: "使用系统打印",
    })) await runSystemPrint(snapshot, prefs);
  } finally {
    exportBusy = false;
  }
}

/* ── 缺字时保留系统字体的图片 PDF ── */

async function loadPdfLibs() {
  // jspdf.browser.js 为 esbuild 自包含包(无 @babel/runtime 等裸导入);html2canvas 本身是纯 ESM。
  // 动态 import 带 ?v= 防浏览器把历史 404 缓存成失败的 module graph。
  const [{ jsPDF }, html2canvasMod] = await Promise.all([
    import("./vendor/jspdf.browser.js?v=1"),
    import("./vendor/html2canvas.esm.js?v=1"),
  ]);
  const html2canvas = html2canvasMod.default || html2canvasMod;
  if (typeof jsPDF !== "function" || typeof html2canvas !== "function") {
    throw new Error("PDF 组件加载失败");
  }
  return { jsPDF, html2canvas };
}

function pickScale(prefs, totalHeightPx) {
  const mobile = prefs.layout === "mobile" || window.innerWidth < 700;
  if (mobile) return totalHeightPx > 12000 ? 1.25 : 1.5;
  if (totalHeightPx > 20000) return 1.5;
  return 2;
}

function measurePageBands(root) {
  const rootTop = root.getBoundingClientRect().top;
  const band = (rect, inset = 0) => ({ top: rect.top - rootTop - inset, bottom: rect.bottom - rootTop + inset });
  const blocks = [...root.querySelectorAll(
    ".export-cover, .export-title, .export-desc, .line-block, .para, .ann-bar, .char-card, .pc-role",
  )].map((node) => band(node.getBoundingClientRect()));
  const lines = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (walker.nextNode()) {
    if (!walker.currentNode.textContent.trim()) continue;
    range.selectNodeContents(walker.currentNode);
    for (const rect of range.getClientRects()) {
      if (rect.width > 0 && rect.height > 0) lines.push(band(rect, 1));
    }
  }
  for (const img of root.querySelectorAll("img")) lines.push(band(img.getBoundingClientRect(), 1));
  const breaks = [];
  const cover = root.querySelector(".export-cover");
  if (cover) {
    const rect = cover.getBoundingClientRect();
    if (rect.height > 0) breaks.push(rect.bottom - rootTop);
  }
  return { blocks, lines, breaks };
}

async function runImageDownload(snapshot, prefs) {
  if (exportBusy) return;
  exportBusy = true;
  let host = null;
  const abort = new AbortController();
  const onCancel = () => abort.abort();
  try {
    showExportProgress("准备导出…", { onCancel });
    const root = buildExportRoot(snapshot, prefs);
    host = mountExportRoot(root);
    const { jsPDF, html2canvas } = await bounded(loadPdfLibs(), abort.signal, 20_000);
    if (abort.signal.aborted) throw new ExportCancelledError();

    const page = pageSpec(prefs.layout);
    const contentHeightMm = page.heightMm - page.marginY * 2;
    for (const img of root.querySelectorAll("img")) img.style.maxHeight = `${contentHeightMm - 1}mm`;
    await waitForPaint(root, abort.signal);
    if (abort.signal.aborted) throw new ExportCancelledError();
    const missingImages = root.querySelectorAll(".export-img-ph, .script-img-fallback").length;
    if (missingImages) {
      const choice = await missingImageChoice(missingImages);
      if (abort.signal.aborted) throw new ExportCancelledError();
      if (choice !== "secondary") {
        host.remove();
        hideExportProgress();
        if (choice === "confirm") await runSystemPrint(snapshot, prefs);
        return;
      }
    }
    const contentWidthPx = Math.max(1, root.scrollWidth);
    const totalHeightPx = Math.max(1, root.scrollHeight);
    const scale = pickScale(prefs, totalHeightPx);
    const contentWidthMm = page.widthMm - page.marginX * 2;
    const pxPerMm = contentWidthPx / contentWidthMm;
    const pageContentHpx = Math.max(1, Math.floor(contentHeightMm * pxPerMm));
    const pages = paginateContent(totalHeightPx, pageContentHpx, measurePageBands(root));
    const totalPages = pages.length;

    const pdf = new jsPDF({
      unit: "mm",
      format: page.format,
      compress: true,
      hotfixes: ["px_scaling"],
    });
    const imgW = contentWidthMm;

    const h2cOpts = {
      scale,
      backgroundColor: "#ffffff",
      useCORS: true,
      allowTaint: false,
      logging: false,
      imageTimeout: 8_000,
      ignoreElements(node) {
        if (node === host || host.contains(node)) return false;
        return !node.matches("head, body, style, link[rel=stylesheet], meta[charset]");
      },
      onclone: (clonedDoc) => {
        const clonedRoot = clonedDoc.querySelector(".pia-export-root");
        if (!clonedRoot) return;
        for (const block of clonedRoot.querySelectorAll(".line-block, .para, img")) {
          block.style.contentVisibility = "visible";
        }
      },
    };

    // 浏览器 canvas 边长上限约 16k~32k;整幅可渲则一次截图再切片(分页更稳),否则逐页渲。
    const maxEdge = 8192;
    const canOneShot =
      contentWidthPx * scale <= maxEdge && totalHeightPx * scale <= maxEdge;

    // html2canvas 异常时不会自行移除克隆 iframe。每次只回收这次调用创建的容器。
    const render = async (canvas, y, height) => {
      const before = new Set(document.querySelectorAll("iframe.html2canvas-container"));
      try {
        canvas.width = Math.max(1, Math.floor(contentWidthPx * scale));
        canvas.height = Math.max(1, Math.floor(height * scale));
        await bounded(html2canvas(root, {
          ...h2cOpts, canvas, x: 0, y, width: contentWidthPx, height,
          windowWidth: contentWidthPx, windowHeight: height,
          scrollX: 0, scrollY: -y,
        }), abort.signal, 45_000);
      } finally {
        for (const frame of document.querySelectorAll("iframe.html2canvas-container")) {
          if (!before.has(frame)) frame.remove();
        }
      }
    };
    const full = canOneShot ? document.createElement("canvas") : null;
    try {
      if (full) {
        showExportProgress("正在渲染整本…", { onCancel });
        await bounded(new Promise(resolve => requestAnimationFrame(resolve)), abort.signal, 3000);
        await render(full, 0, totalHeightPx);
      }
      for (let pageIndex = 0; pageIndex < totalPages; pageIndex++) {
        if (abort.signal.aborted) throw new ExportCancelledError();
        showExportProgress(`正在生成 PDF… ${pageIndex + 1}/${totalPages} 页`, { onCancel });
        const { y, height } = pages[pageIndex];
        const canvas = document.createElement("canvas");
        try {
          if (full) {
            canvas.width = full.width;
            canvas.height = Math.max(1, Math.floor(height * scale));
            const ctx = canvas.getContext("2d");
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(full, 0, -y * scale);
          } else await render(canvas, y, height);
          if (abort.signal.aborted) throw new ExportCancelledError();
          const data = canvas.toDataURL("image/jpeg", 0.88);
          if (pageIndex > 0) pdf.addPage(page.format);
          pdf.addImage(data, "JPEG", page.marginX, page.marginY, imgW, height * imgW / contentWidthPx, undefined, "FAST");
        } finally {
          canvas.width = canvas.height = 0;
        }
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    } finally {
      if (full) full.width = full.height = 0;
    }
    if (abort.signal.aborted) throw new ExportCancelledError();

    const filename = `${sanitizeFilename(snapshot.doc.title)}.pdf`;
    pdf.save(filename);
    showExportProgress("已开始下载", 1200);
  } catch (err) {
    if (err instanceof ExportCancelledError || abort.signal.aborted) {
      showExportProgress("已取消导出", 1400);
      return;
    }
    host?.remove();
    console.error("[export-pdf]", err);
    hideExportProgress();
    const msg = err instanceof Error ? err.message : String(err);
    const usePrint = await askConfirm({
      title: "PDF 导出", message: `导出 PDF 失败:${msg}\n\n是否改用系统打印(可选「另存为 PDF」)?`,
      confirmLabel: "使用系统打印",
    });
    if (usePrint) await runSystemPrint(snapshot, prefs);
  } finally {
    if (host) host.remove();
    exportBusy = false;
  }
}

/* ── 系统打印兜底(真文字) ── */

async function runSystemPrint(snapshot, prefs) {
  if (!snapshot?.main) return;
  const deferred = typeof Promise.withResolvers === "function"
    ? Promise.withResolvers()
    : (() => {
      let resolve;
      return { promise: new Promise((r) => { resolve = r; }), resolve };
    })();
  const { promise: finished, resolve: finish } = deferred;
  exportBusy = true;
  const added = [];
  let pageStyle = null;
  let host = null;
  const abort = new AbortController();
  let prevTitle, printUrl, printView;
  const printTitle = snapshot.doc.title || "剧本";
  let fallbackTimer;
  let done = false;
  const mql = typeof window.matchMedia === "function" ? window.matchMedia("print") : null;
  const cleanup = () => {
    if (done) return;
    done = true;
    added.forEach((name) => document.body.classList.remove(name));
    pageStyle?.remove();
    host?.remove();
    if (document.title === printTitle && location.href === printUrl &&
        document.documentElement.dataset.view === printView) document.title = prevTitle;
    window.removeEventListener("afterprint", cleanup);
    if (mql) mql.removeEventListener?.("change", onPrintMedia);
    clearTimeout(fallbackTimer);
    exportBusy = false;
    finish();
  };
  const onPrintMedia = (e) => {
    if (e && e.matches === false) cleanup();
  };
  try {
    fallbackTimer = setTimeout(() => abort.abort(), 20_000);
    const root = snapshot.main.cloneNode(true);
    applyCreditsPref(root, Boolean(prefs.credits));
    if (prefs.analysis && snapshot.analysis) {
      const panel = root.querySelector("#analysis-panel");
      if (panel) {
        panel.hidden = false;
        panel.inert = false;
        const body = panel.querySelector("#analysis-body");
        if (body) {
          body.hidden = false;
          body.replaceChildren(...buildAnalysisSection(snapshot.analysis, snapshot.doc, { withHeading: false }).childNodes);
        }
        const reviewBody = panel.querySelector("#review-body");
        if (reviewBody) reviewBody.hidden = true;
      }
    }
    for (const img of root.querySelectorAll("img")) img.loading = "eager";
    for (const block of root.querySelectorAll(".line-block, .para")) block.style.contentVisibility = "visible";
    for (const [enabled, name] of [
      [prefs.layout === "mobile", "print-layout-mobile"],
      [prefs.color === "mono", "print-mono"],
      [prefs.cover, "print-has-cover"],
      [prefs.analysis, "print-with-analysis"],
      [prefs.highlightMine, "print-mine"],
      [!prefs.performance, "print-no-perf"],
      [!prefs.scene, "print-no-scene"],
      [!prefs.subtext, "print-no-sub"],
    ]) {
      if (enabled && !document.body.classList.contains(name)) {
        document.body.classList.add(name);
        added.push(name);
      }
    }
    if (prefs.cover) {
      const cover = buildCover(snapshot.doc);
      cover.classList.add("print-only");
      root.prepend(cover);
    }
    host = mountExportRoot(root);
    host.id = "pia-print-host";
    pageStyle = el("style");
    pageStyle.id = "pia-print-page";
    pageStyle.textContent = (prefs.layout === "mobile"
        ? "@page { size: 96mm 170mm; margin: 6mm 7mm; }"
        : "@page { size: A4 portrait; margin: 11mm 15mm; }") + `
      @media print {
        body > :not(#pia-print-host) { display: none !important; }
        #pia-print-host { display: block !important; position: static; width: auto; z-index: auto; }
      }`;
    document.head.appendChild(pageStyle);
    showExportProgress("正在准备打印…", { onCancel: () => abort.abort() });
    await waitForPaint(root, abort.signal);
    hideExportProgress();
    clearTimeout(fallbackTimer);
    if (abort.signal.aborted) throw new ExportCancelledError();
    printUrl = location.href;
    printView = document.documentElement.dataset.view;
    prevTitle = document.title;
    document.title = printTitle;
    window.addEventListener("afterprint", cleanup);
    mql?.addEventListener?.("change", onPrintMedia);
    fallbackTimer = setTimeout(cleanup, 60_000);
    window.print();
    await finished;
  } catch (error) {
    hideExportProgress();
    cleanup();
    if (abort.signal.aborted) return showExportProgress("已取消打印", 1400);
    console.error("[system-print]", error);
    showExportProgress("系统打印失败,请重试", 3000);
  }
}
