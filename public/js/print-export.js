import { getAnnPrefs } from "./settings.js";
import { roleColor } from "./roles.js";

/**
 * 导出 PDF —— 在浏览器打印基础上做的增强,而非引第三方 PDF 库:
 * 这样中文宋体保真、文字可选可搜、零依赖,也不依赖服务端渲染(契合"平台无关、备迁 Workers")。
 *
 * 流程:点「导出 PDF」→ 弹「导出设置」让用户挑版式/封面/标注/分析/角色高亮/配色 →
 * 导出时给 <body> 打临时 class、动态注入 @page 尺寸、生成封面页,
 * window.print() 后由 afterprint 把这些全部还原,绝不污染屏幕状态。
 * 选择记忆到 localStorage(pia.printPrefs),下次沿用。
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

const DEFAULTS = {
  layout: "a4", // a4 | mobile
  color: "color", // color | mono
  cover: true,
  analysis: false,
  highlightMine: false,
  performance: true,
  scene: true,
  subtext: true,
};

/** 读取记忆的导出选择;标注三类首次默认跟随当前屏幕的显示开关 */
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
  return saved ? { ...base, ...saved } : base;
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch {
    /* localStorage 不可用时静默,导出仍可继续 */
  }
}

/** textContent 建元素:剧本来自外部抓取,正文/标题一律走 textContent 防 XSS */
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

let modalOpen = false;

/**
 * 打开导出设置弹窗。
 * @param {() => ({doc:any, analysis:any})} getState 读取当前剧本与分析状态
 */
export function openPrintExport(getState) {
  if (modalOpen) return;
  const state = getState() || {};
  const doc = state.doc;
  if (!doc) return; // 没打开剧本

  const analysis = state.analysis || {};
  const hasAnalysis = Boolean(analysis.score || analysis.aiprob || analysis.overview);
  const hasMine = document.body.classList.contains("has-mine");
  const prefs = loadPrefs();
  if (!hasAnalysis) prefs.analysis = false;
  if (!hasMine) prefs.highlightMine = false;

  modalOpen = true;
  const mask = el("div", "pia-modal-mask");
  mask.innerHTML = `
    <div class="pia-modal" role="dialog" aria-modal="true" aria-label="导出 PDF 设置">
      <div class="pia-modal-head">
        <h3>导出 PDF</h3>
        <button class="pia-modal-x" type="button" title="关闭" data-close>✕</button>
      </div>
      <div class="pia-modal-body">
        <div class="pia-field">
          <div class="pia-field-label">版式</div>
          <div class="pia-seg" data-seg="layout">
            <label><input type="radio" name="pe-layout" value="a4"><span>A4 / 桌面</span></label>
            <label><input type="radio" name="pe-layout" value="mobile"><span>手机</span></label>
          </div>
          <p class="pia-hint" data-layout-hint></p>
        </div>
        <div class="pia-field">
          <div class="pia-field-label">配色</div>
          <div class="pia-seg" data-seg="color">
            <label><input type="radio" name="pe-color" value="color"><span>彩色</span></label>
            <label><input type="radio" name="pe-color" value="mono"><span>黑白省墨</span></label>
          </div>
        </div>
        <div class="pia-field">
          <div class="pia-field-label">包含内容</div>
          <label class="pia-check"><input type="checkbox" data-k="cover"> <span>封面页(标题 · 简介 · 角色表 · 日期)</span></label>
          <label class="pia-check"><input type="checkbox" data-k="analysis"> <span>剧本分析(评分 · AI文本痕迹 · 简介)</span><span class="pia-na" data-na-analysis hidden>未生成</span></label>
          <label class="pia-check"><input type="checkbox" data-k="highlightMine"> <span>高亮「我的角色」</span><span class="pia-na" data-na-mine hidden>未设置</span></label>
        </div>
        <div class="pia-field">
          <div class="pia-field-label">台词标注</div>
          <label class="pia-check"><input type="checkbox" data-k="performance"> <span class="tag tag-perf">演</span> <span>表演指导</span></label>
          <label class="pia-check"><input type="checkbox" data-k="scene"> <span class="tag tag-scene">景</span> <span>场景沉浸</span></label>
          <label class="pia-check"><input type="checkbox" data-k="subtext"> <span class="tag tag-sub">心</span> <span>潜台词</span></label>
        </div>
        <p class="pia-hint">导出时在打印窗口选 <b>另存为 PDF</b>。若页面顶/底带了网址或日期,在「更多设置」里<b>取消勾选「页眉和页脚」</b>即可去掉(浏览器会记住设置)。</p>
      </div>
      <div class="pia-modal-foot">
        <button class="pia-btn-ghost" type="button" data-close>取消</button>
        <button class="pia-btn-go" type="button" data-go>开始导出</button>
      </div>
    </div>`;

  const q = (sel) => mask.querySelector(sel);
  // 版式 / 配色 单选
  q(`input[name="pe-layout"][value="${prefs.layout}"]`).checked = true;
  q(`input[name="pe-color"][value="${prefs.color}"]`).checked = true;
  const layoutHint = q("[data-layout-hint]");
  const renderLayoutHint = () => {
    layoutHint.textContent = LAYOUT_HINT[mask.querySelector('input[name="pe-layout"]:checked').value];
  };
  renderLayoutHint();
  mask.querySelectorAll('input[name="pe-layout"]').forEach((r) => (r.onchange = renderLayoutHint));

  // 复选项
  for (const key of ["cover", "analysis", "highlightMine", "performance", "scene", "subtext"]) {
    const input = q(`input[data-k="${key}"]`);
    input.checked = Boolean(prefs[key]);
  }
  // 不可用项:无分析 / 无"我的角色"时禁用并标注
  if (!hasAnalysis) {
    q('input[data-k="analysis"]').disabled = true;
    q("[data-na-analysis]").hidden = false;
  }
  if (!hasMine) {
    q('input[data-k="highlightMine"]').disabled = true;
    q("[data-na-mine]").hidden = false;
  }

  const close = () => {
    if (!modalOpen) return;
    modalOpen = false;
    document.removeEventListener("keydown", onKey);
    mask.remove();
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };

  mask.addEventListener("click", (e) => {
    if (e.target === mask) close(); // 点遮罩空白处关闭
    if (e.target.closest("[data-close]")) close();
  });
  q("[data-go]").onclick = () => {
    const next = {
      layout: mask.querySelector('input[name="pe-layout"]:checked').value,
      color: mask.querySelector('input[name="pe-color"]:checked').value,
      cover: q('input[data-k="cover"]').checked,
      analysis: hasAnalysis && q('input[data-k="analysis"]').checked,
      highlightMine: hasMine && q('input[data-k="highlightMine"]').checked,
      performance: q('input[data-k="performance"]').checked,
      scene: q('input[data-k="scene"]').checked,
      subtext: q('input[data-k="subtext"]').checked,
    };
    savePrefs(next);
    close();
    runExport(doc, next);
  };

  document.addEventListener("keydown", onKey);
  document.body.appendChild(mask);
  q("[data-go]").focus();
}

/** 按选项布置打印环境 → window.print() → afterprint 还原 */
function runExport(doc, prefs) {
  const body = document.body;
  const added = [];
  const add = (cls) => {
    body.classList.add(cls);
    added.push(cls);
  };

  if (prefs.layout === "mobile") add("print-layout-mobile");
  if (prefs.color === "mono") add("print-mono");
  if (prefs.cover) add("print-has-cover");
  if (prefs.analysis) add("print-with-analysis");
  if (prefs.highlightMine) add("print-mine");
  if (!prefs.performance) add("print-no-perf");
  if (!prefs.scene) add("print-no-scene");
  if (!prefs.subtext) add("print-no-sub");

  // @page 尺寸按版式注入(纯 CSS 无法按 body class 切换 @page,故动态写 style)
  const pageStyle = el("style");
  pageStyle.id = "pia-print-page";
  pageStyle.textContent =
    prefs.layout === "mobile"
      ? "@page { size: 96mm 170mm; margin: 6mm 7mm; }"
      : "@page { size: A4 portrait; margin: 11mm 15mm; }";
  document.head.appendChild(pageStyle);

  // 封面:插到 #main 最前(#content 之前),独立成页
  let cover = null;
  if (prefs.cover) {
    cover = buildCover(doc);
    const main = document.getElementById("main");
    if (main) main.insertBefore(cover, main.firstChild);
  }

  // 干净的默认文件名(Chrome「另存为 PDF」取 document.title)
  const prevTitle = document.title;
  document.title = doc.title || "剧本";

  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    added.forEach((c) => body.classList.remove(c));
    pageStyle.remove();
    if (cover) cover.remove();
    document.title = prevTitle;
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);

  // 等一帧让样式与封面落地再唤起打印
  requestAnimationFrame(() => requestAnimationFrame(() => window.print()));
}

/** 生成封面页 DOM(.print-only:屏幕隐藏,仅打印可见) */
function buildCover(doc) {
  const dialogueCount = (doc.paragraphs || []).filter((p) => p.type === "dialogue").length;
  const wrap = el("section", "print-cover print-only");

  wrap.append(el("div", "pc-brand", "爱Pia戏 · 剧本辅助"));
  wrap.append(el("h1", "pc-title", doc.title || "未命名剧本"));

  const metaBits = [SOURCE_LABEL[doc.source] || doc.source, `本号 ${doc.id}`, `${dialogueCount} 句台词`].filter(
    Boolean,
  );
  wrap.append(el("div", "pc-meta", metaBits.join("　·　")));
  if (doc.maybeTruncated) wrap.append(el("div", "pc-warn", "⚠ 可能不完整(疑似截断 / 付费预览)"));
  if (doc.description) wrap.append(el("p", "pc-desc", doc.description));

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

  const now = new Date();
  const ds = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日`;
  const foot = el("div", "pc-foot");
  foot.append(el("span", "pc-date", `导出于 ${ds}`));
  wrap.append(foot);
  return wrap;
}
