import { annotateSSE, api, uploadFileSSE } from "./api.js?v=2";
import { applyAnnotations, initAnnotationControls } from "./annotations.js?v=1";
import { bookmarkletHref } from "./bookmarklet.js";
import { applyMyRoles, renderScript } from "./reader.js?v=3";
import { renderRoleChips, roleColor } from "./roles.js";
import { getMyRoles, getToken, setMyRoles, setToken } from "./settings.js";
import { initThemeToggle } from "./theme.js";
import { initReaderFontSize, initReaderBold } from "./reader-font.js?v=2";
import { openPrintExport } from "./print-export.js?v=7";
import { askHint } from "./prompt-dialog.js?v=1";

const $ = (id) => document.getElementById(id);

/** 容错绑定:元素缺失(如浏览器缓存了旧版页面)时跳过而不是让整个初始化崩掉 */
const on = (id, event, handler) => {
  const el = $(id);
  if (el) el[event] = handler;
  else console.warn(`元素缺失,跳过绑定: #${id}(页面可能是旧缓存,请强制刷新)`);
};

let current = null; // { doc, lineEls }
let annotating = false;
let annotateController = null; // 进行中标注的 AbortController(暂停用)
let annStatus = "none"; // none(未标) | partial(部分,可续标) | complete(已完成)
let analysisState = { score: null, aiprob: null, overview: null };
let generatingPart = {};

/* ── 状态提示 ── */
let statusTimer;
function showStatus(message, sticky = false) {
  const el = $("status");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(statusTimer);
  if (!sticky) statusTimer = setTimeout(() => (el.hidden = true), 5000);
}

/* ── 剧本列表 ── */
async function refreshList() {
  try {
    const list = await api.listScripts();
    const ul = $("script-list");
    ul.textContent = "";
    if (list.length === 0) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = "书架为空,抓取或导入剧本后会出现在这里";
      ul.appendChild(li);
      return;
    }
    for (const item of list) {
      const li = document.createElement("li");
      li.dataset.id = item.id;
      if (current?.doc.id === item.id) li.classList.add("active");

      const grow = document.createElement("div");
      grow.className = "grow";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = (item.hasAnnotations ? "✨ " : "") + item.title;
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent =
        `本号 ${item.id} · ${item.dialogueCount}句台词 · ${sourceLabel(item.source)}` +
        (item.maybeTruncated ? " · 可能不完整" : "");
      grow.append(name, meta);

      const del = document.createElement("button");
      del.className = "del";
      del.textContent = "✕";
      del.title = "移出我的书架";
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`把《${item.title}》移出我的书架?(不影响他人,重新打开链接即可找回)`)) return;
        await api.deleteScript(item.id);
        if (current?.doc.id === item.id) {
          current = null;
          $("reader-header").hidden = true;
          $("analysis-panel").hidden = true;
          $("reader").innerHTML = '<div class="empty-state">从左侧添加或选择一个剧本开始</div>';
        }
        refreshList();
      };

      li.append(grow, del);
      li.onclick = () => {
        openScript(item.id);
        closeSidebar();
      };
      ul.appendChild(li);
    }
  } catch (err) {
    showStatus(`加载列表失败:${err.message}`);
  }
}

const sourceLabel = (s) =>
  ({ "public-fetch": "公开抓取", "cookie-fetch": "Cookie代抓", bookmarklet: "书签导入", upload: "文件导入" })[s] ?? s;

/* ── 打开剧本 ── */
async function openScript(id) {
  // 三个请求并行发起:标注/分析只依赖 id,不必等正文返回再串行请求
  // (云端逐个往返是"加载缓慢"的主因;并行后总耗时≈单次往返)
  const scriptP = api.getScript(id);
  const annP = api.getAnnotations(id).catch(() => null);
  const anaP = api.getAnalysis(id).catch(() => null);
  try {
    const doc = await scriptP;
    showDoc(doc);
    // 打开成功后把地址栏同步到 #本号(便于复制分享、刷新保持、浏览器后退);
    // 用 pushState 不会触发 hashchange、不会二次加载,且仅在 hash 实际变化时入栈——
    // 后退/前进触发的打开(此时 location.hash 已等于目标)不再入栈,天然防循环。
    const hash = "#" + encodeURIComponent(id);
    if (location.hash !== hash) history.pushState(null, "", hash);
    annStatus = "none"; // 新剧本先重置,标注缓存到了再更新
    renderAnnButtons();
    refreshList();
    const ann = await annP;
    if (ann && ann.items && Object.keys(ann.items).length) {
      applyAnnotations(current.lineEls, ann.items);
      annStatus = ann.complete === false ? "partial" : "complete";
    } else {
      annStatus = "none";
    }
    renderAnnButtons();
    const a = await anaP;
    if (a) {
      analysisState = { score: a.score ?? null, aiprob: a.aiprob ?? null, overview: a.overview ?? null };
    }
    renderAnalysisPanel(); // 面板已在 showDoc 常驻显示,这里只更新已生成的内容
  } catch (err) {
    showStatus(`打开失败:${err.message}`);
  }
}

function showDoc(doc) {
  const { lineEls } = renderScript($("reader"), doc);
  current = { doc, lineEls };

  $("reader-header").hidden = false;
  analysisState = { score: null, aiprob: null, overview: null };
  generatingPart = {};
  showAnalysis(); // 分析面板常驻:打开剧本即显示三块,各块按需生成
  $("reader-title").textContent = doc.title;
  $("reader-desc").textContent = doc.description;
  const badge = $("source-badge");
  badge.textContent = sourceLabel(doc.source) + (doc.maybeTruncated ? " · 可能不完整,建议用书签导入全文" : "");
  badge.className = "badge" + (doc.maybeTruncated ? " warn" : "");

  showDocChips(doc);
  applyMyRoles($("reader"), getMyRoles(doc.id));
  document.title = `${doc.title} - 爱Pia戏剧本辅助`;
}

function showDocChips(doc) {
  const realRoles = doc.roles.filter((r) => !r.voiceEffect); // 干音角色是音效,不上"我的角色"
  renderRoleChips($("role-chips"), realRoles, getMyRoles(doc.id), (roleName) => {
    const cur = getMyRoles(doc.id);
    const next = cur.includes(roleName) ? cur.filter((r) => r !== roleName) : [...cur, roleName];
    setMyRoles(doc.id, next);
    applyMyRoles($("reader"), next);
    showDocChips(doc);
  });
}

/* ── 抓取 ── */
async function fetchScript() {
  const input = $("script-url").value.trim();
  if (!input) return showStatus("请输入剧本链接或数字 ID");
  const btn = $("btn-fetch");
  btn.disabled = true;
  try {
    const doc = await api.addScript(input);
    showDoc(doc);
    $("script-url").value = "";
    refreshList();
    closeSidebar();
    showStatus(doc.fromCache ? "已从缓存打开" : "抓取成功");
    openScript(doc.id);
  } catch (err) {
    showStatus(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

/* ── 上传文件 AI 导入(流式进度) ── */
async function uploadFile() {
  const input = $("file-input");
  const file = input.files && input.files[0];
  if (!file) return showStatus("请先选择要导入的文件");
  const btn = $("btn-upload");
  btn.disabled = true;
  showStatus(`正在处理《${file.name}》…`, true);
  let result = null;
  let errMsg = null;
  try {
    await uploadFileSSE(file, (event, data) => {
      if (event === "stage") {
        showStatus(data.message, true);
      } else if (event === "progress") {
        showStatus(`AI 整理中 ${data.done}/${data.total} 段…`, true);
      } else if (event === "done") {
        result = data;
      } else if (event === "error") {
        errMsg = data?.message ?? "导入失败";
      }
    });
    if (errMsg) {
      showStatus(`导入失败:${errMsg}`, true);
    } else if (result) {
      input.value = "";
      refreshList();
      closeSidebar();
      showStatus(`已导入《${result.title}》(${result.dialogueCount} 句台词)`);
      openScript(result.id);
    } else {
      showStatus("导入未完成,请重试", true);
    }
  } catch (err) {
    showStatus(`导入失败:${err.message}`, true);
  } finally {
    btn.disabled = false;
  }
}

/* ── AI 标注:可暂停 / 续标 / 重标 ── */

/** 按 annotating + annStatus 渲染标注按钮的形态 */
function renderAnnButtons() {
  const annBtn = $("btn-annotate"), reBtn = $("btn-reannotate");
  if (!annBtn || !reBtn) return;
  annBtn.disabled = false;
  if (annotating) {
    annBtn.hidden = false; annBtn.textContent = "⏸ 暂停";
    reBtn.hidden = true;
  } else if (annStatus === "complete") {
    annBtn.hidden = true;
    reBtn.hidden = false; reBtn.textContent = "重新标注";
  } else if (annStatus === "partial") {
    annBtn.hidden = false; annBtn.textContent = "▶ 继续标注";
    reBtn.hidden = false; reBtn.textContent = "重新标注";
  } else {
    annBtn.hidden = false; annBtn.textContent = "✨ 生成 AI 标注";
    reBtn.hidden = true;
  }
}

/** 清空屏幕上的旧标注(重新标注前用) */
function clearAnnotations() {
  if (!current) return;
  for (const lineEl of current.lineEls.values()) {
    lineEl.classList.remove("has-ann");
    const bar = lineEl.nextElementSibling;
    if (bar && bar.classList.contains("ann-bar")) bar.remove();
  }
}

/** 暂停:中断标注流(已标部分已落盘,可续标) */
function pauseAnnotate() {
  if (annotateController) annotateController.abort();
}

async function annotate(force, hint) {
  if (!current || annotating) return;
  if (force) clearAnnotations(); // 重新标注:先清空屏幕旧标注
  annotating = true;
  annotateController = new AbortController();
  renderAnnButtons();
  const progress = $("ann-progress");
  progress.hidden = false;
  progress.textContent = "排队中…";
  try {
    await annotateSSE(current.doc.id, {
      force,
      hint,
      signal: annotateController.signal,
      onEvent: (event, data) => {
        if (event === "progress") {
          progress.textContent = `模型阅读剧本中…(共 ${data.total} 行)`;
        } else if (event === "item") {
          applyAnnotations(current.lineEls, { [data.id]: data.item });
          progress.textContent = `标注中 ${data.done}/${data.total} 行…`;
        } else if (event === "done") {
          applyAnnotations(current.lineEls, data.doc.items);
          annStatus = data.doc.complete === false ? "partial" : "complete";
          const skipped = data.doc.skipped?.length ? `,${data.doc.skipped.length} 行未生成` : "";
          progress.textContent = data.fromCache ? "已加载共享缓存 ✓" : `完成 ✓${skipped}`;
          refreshList();
        } else if (event === "error") {
          progress.textContent = "";
          showStatus(data?.message ?? "标注失败", true);
        }
      },
    });
  } catch (err) {
    if (err?.name === "AbortError") {
      annStatus = "partial"; // 暂停:已标部分保留,可继续
      progress.textContent = "已暂停,点「继续标注」接着标";
    } else {
      progress.textContent = "";
      showStatus(`标注失败:${err.message}`, true);
    }
  } finally {
    annotating = false;
    annotateController = null;
    renderAnnButtons();
    setTimeout(() => (progress.hidden = true), 8000);
  }
}

/* ── 剧本分析:评分 / AI率 / 简介 三块各自独立生成 ── */
/** 仅这些分析块在「重新生成」时收集改进建议;评分/AI率是客观判断,不收集(避免迎合用户而失真) */
const HINT_PLACEHOLDER = {
  overview: "例如:简介别剧透结局 / 人物小传再细一点",
};
const ANALYSIS_PARTS = [
  { key: "score", title: "剧本评分" },
  { key: "aiprob", title: "AI率" },
  { key: "overview", title: "剧本简介与人物" },
];

/** 显示分析面板并渲染三块(常驻;各块按需各自生成) */
function showAnalysis() {
  if (!current) return;
  $("analysis-panel").hidden = false;
  renderAnalysisPanel();
}

function renderAnalysisPanel() {
  const body = $("analysis-body");
  body.textContent = "";
  for (const part of ANALYSIS_PARTS) body.append(buildAnalysisBlock(part.key, part.title));
}

function buildAnalysisBlock(key, title) {
  const data = analysisState[key];
  const busy = Boolean(generatingPart[key]);
  const wrap = document.createElement("div");
  wrap.className = "analysis-block";

  const head = document.createElement("div");
  head.className = "analysis-block-head";
  const h = document.createElement("h4");
  h.textContent = title;
  const btn = document.createElement("button");
  btn.className = "ghost mini";
  btn.disabled = busy;
  btn.textContent = busy ? "生成中…" : data ? "重新生成" : "生成";
  btn.onclick = async () => {
    if (!data) return generatePart(key, false); // 首次生成
    // 评分/AI率是客观判断,重新生成不收集主观建议;仅简介支持带建议重写
    if (!(key in HINT_PLACEHOLDER)) {
      if (confirm("忽略已有结果,重新生成?")) generatePart(key, true);
      return;
    }
    const hint = await askHint({
      title: `重新生成 · ${title}`,
      desc: "不满意?补充改进建议,AI 会参考(可留空直接重生成)",
      placeholder: HINT_PLACEHOLDER[key],
    });
    if (hint !== null) generatePart(key, true, hint);
  };
  head.append(h, btn);
  wrap.append(head);

  const content = document.createElement("div");
  content.className = "analysis-block-body";
  if (busy && !data) {
    content.innerHTML = `<p class="hint" data-gen="${key}">生成中… 0s</p>`;
  } else if (!data) {
    content.innerHTML = '<p class="hint">尚未生成</p>';
  } else {
    renderBlockContent(key, data, content);
  }
  wrap.append(content);
  return wrap;
}

function statBox(value, label, color, hint) {
  const box = document.createElement("div");
  box.className = "ai-stat";
  if (hint) box.title = hint;
  const num = document.createElement("div");
  num.className = "ai-num";
  num.style.color = color;
  num.textContent = value;
  const lbl = document.createElement("div");
  lbl.className = "ai-lbl";
  lbl.textContent = label + (hint ? " ⓘ" : "");
  box.append(num, lbl);
  return box;
}

function truncNote() {
  const p = document.createElement("p");
  p.className = "ai-meta";
  p.textContent = "⚠ 仅基于可见片段(疑似截断/付费预览),仅供参考";
  return p;
}

function appendAiEvidence(content, title, items) {
  if (!Array.isArray(items) || items.length === 0) return;
  const wrap = document.createElement("div");
  wrap.className = "ai-evidence";
  const head = document.createElement("div");
  head.className = "ai-evidence-title";
  head.textContent = title;
  wrap.append(head);
  const list = document.createElement("ul");
  for (const item of items) {
    const li = document.createElement("li");
    const refs = Array.isArray(item.indices) ? item.indices.map((index) => `#${index}`).join("、") : "";
    li.textContent = refs ? `${refs}：${item.reason}` : item.reason;
    list.append(li);
  }
  wrap.append(list);
  content.append(wrap);
}

function renderBlockContent(key, data, content) {
  if (key === "score") {
    const scoreColor = (value) =>
      value >= 80 ? "var(--success)" : value >= 60 ? "var(--perf)" : "var(--danger)";
    const m = document.createElement("div");
    m.className = "ai-metrics";
    m.append(statBox(data.aiScore, "综合评分", scoreColor(data.aiScore)));
    if (Number.isFinite(data.artScore)) m.append(statBox(data.artScore, "艺术分", scoreColor(data.artScore)));
    if (Number.isFinite(data.playScore)) m.append(statBox(data.playScore, "体验分", scoreColor(data.playScore)));
    content.append(m);
    if (data.scoreComment) {
      const c = document.createElement("p");
      c.className = "ai-comment";
      c.textContent = data.scoreComment;
      content.append(c);
    }
    if (data.truncated) content.append(truncNote());
  } else if (key === "aiprob") {
    // v33:模型内部按早期疑似度规则权衡 AI / 非 AI 证据;页面只保留一个结果与可核对的 AI 证据。
    // 颜色按后端档位色调;旧缓存无 aiBand/aiTone 时按分数兜底推导。
    const score = data.aiProbability;
    const TONE_COLOR = {
      human: "var(--success)",
      "lean-human": "var(--success)",
      mixed: "var(--perf)",
      "lean-ai": "var(--danger)",
      ai: "var(--danger)",
    };
    const tone =
      data.aiTone ||
      (score >= 81 ? "ai" : score >= 61 ? "lean-ai" : score >= 41 ? "mixed" : score >= 21 ? "lean-human" : "human");
    const band =
      data.aiBand ||
      (score >= 81 ? "AI痕迹很强" : score >= 61 ? "AI痕迹明显" : score >= 41 ? "两可" : score >= 21 ? "痕迹较弱" : "未见明显痕迹");
    const color = TONE_COLOR[tone] || "var(--perf)";

    const m = document.createElement("div");
    m.className = "ai-metrics";
    m.append(statBox(score + "%", band, color));
    content.append(m);

    appendAiEvidence(content, "AI 证据", data.aiSignals);
    if (!Array.isArray(data.aiSignals) || data.aiSignals.length === 0) {
      const empty = document.createElement("p");
      empty.className = "ai-comment";
      empty.textContent = "未检出可列举的系统性 AI 证据。";
      content.append(empty);
    }
    const disc = document.createElement("p");
    disc.className = "ai-meta";
    disc.textContent = "内容不一定准确，仅供参考。";
    content.append(disc);
    if (data.truncated) content.append(truncNote());
  } else {
    const op = document.createElement("p");
    op.textContent = data.overview;
    content.append(op);
    const colorOf = new Map((current?.doc.roles ?? []).map((r) => [r.name, roleColor(r.colorIndex)]));
    for (const ch of data.characters ?? []) {
      const card = document.createElement("div");
      card.className = "char-card";
      const name = document.createElement("h4");
      name.textContent = ch.name;
      name.style.color = colorOf.get(ch.name) ?? "var(--ink)";
      const profile = document.createElement("p");
      profile.textContent = ch.profile;
      card.append(name, profile);
      content.append(card);
    }
  }
}

async function generatePart(key, force, hint) {
  if (!current || generatingPart[key]) return;
  const docId = current.doc.id; // 锁定发起时的剧本;切本后回包不得落到新剧本面板
  const stale = () => !current || current.doc.id !== docId;
  generatingPart[key] = true;
  renderAnalysisPanel();
  const t0 = Date.now();
  const timer = setInterval(() => {
    if (stale()) return; // 已切到别的剧本,别改新剧本的计时占位
    const el = document.querySelector(`p[data-gen="${key}"]`);
    if (el) el.textContent = `生成中… ${Math.round((Date.now() - t0) / 1000)}s`;
  }, 1000);
  try {
    const result = await api.generateAnalysisPart(docId, key, force, hint);
    if (stale()) return; // 回包到达时已切本→丢弃,避免把 A 的分数渲染进 B
    analysisState[key] = result;
    showStatus(result.fromCache ? "已加载缓存" : "生成完成");
  } catch (err) {
    if (stale()) return;
    showStatus(`生成失败:${err.message}`, true);
  } finally {
    clearInterval(timer);
    if (!stale()) {
      generatingPart[key] = false;
      renderAnalysisPanel();
    }
  }
}

/* ── 我的身份与今日用量 ── */
async function refreshMe() {
  const el = $("me-status");
  if (!el) return;
  try {
    const me = await api.me();
    el.textContent =
      `${me.name} · 今日标注 ${me.used}${me.limit > 0 ? `/${me.limit}` : ""} 次` +
      (me.limit > 0 && me.used >= me.limit ? "(已用完,明天再来)" : "");
  } catch {
    el.textContent = "口令未验证或无效";
  }
}

/* ── 登录门:口令验证通过才进入应用 ── */
/** 支持 piaxi.fun/#本号 直接打开剧本(分享链接 / 管理后台「打开」按钮) */
function openFromHash() {
  const id = decodeURIComponent((location.hash || "").replace(/^#/, "")).trim();
  if (id) openScript(id);
}

function unlock(me) {
  $("login-gate").hidden = true;
  if ($("bookmarklet")) $("bookmarklet").href = bookmarkletHref(getToken());
  const el = $("me-status");
  if (el) {
    el.textContent =
      `${me.name} · 今日标注 ${me.used}${me.limit > 0 ? `/${me.limit}` : ""} 次`;
  }
  refreshList();
  openFromHash();
}

/** 用已存会话令牌恢复登录 */
async function tryRestore() {
  const err = $("login-error");
  err.textContent = "";
  let me;
  try {
    me = await api.me();
  } catch (e) {
    if (e instanceof TypeError) err.textContent = "无法连接服务器,请确认服务已启动";
    $("login-gate").hidden = false;
    return;
  }
  // 身份已确认:即使后续界面初始化出错也先放行,不困在登录门
  try {
    unlock(me);
  } catch (e) {
    console.error("界面初始化异常", e);
    $("login-gate").hidden = true;
    showStatus(`界面初始化出错:${e?.message || e}(请强制刷新 Cmd+Shift+R)`, true);
  }
}

/** 账号密码登录 → 存会话令牌 → 整页刷新(由 tryRestore 接管,绕开任何残留前端状态) */
async function doLogin() {
  const err = $("login-error");
  err.textContent = "登录中…";
  try {
    const result = await api.login($("login-username").value.trim(), $("login-password").value);
    setToken(result.token);
    err.textContent = "登录成功,正在进入…";
    location.reload();
  } catch (e) {
    console.error("登录失败", e);
    err.textContent =
      e instanceof TypeError ? "无法连接服务器" : e?.message || `登录异常:${String(e)}`;
  }
}

/* ── 移动端侧栏 ── */
const openSidebar = () => document.body.classList.add("sidebar-open");
const closeSidebar = () => document.body.classList.remove("sidebar-open");

/* ── 初始化 ── */
function init() {
  initAnnotationControls();
  const themeBtn = $("theme-toggle");
  if (themeBtn) initThemeToggle(themeBtn);
  const fsDec = $("font-dec"), fsInc = $("font-inc");
  if (fsDec && fsInc) initReaderFontSize(fsDec, fsInc, $("font-val"));
  const fsBold = $("font-bold");
  if (fsBold) initReaderBold(fsBold);

  // 登录门
  on("login-submit", "onclick", doLogin);
  on("login-password", "onkeydown", (e) => {
    if (e.key === "Enter") doLogin();
  });
  on("login-username", "onkeydown", (e) => {
    if (e.key === "Enter") $("login-password").focus();
  });
  on("btn-logout", "onclick", async () => {
    if (!confirm("退出登录?")) return;
    await api.logout();
    setToken("");
    localStorage.removeItem("pia.adminSession"); // 管理后台的独立会话一并清掉
    localStorage.removeItem("pia.adminToken"); // 清理旧版本遗留键
    location.reload();
  });

  on("bookmarklet", "onclick", (e) => {
    e.preventDefault();
    showStatus("请把这个按钮【拖动】到浏览器书签栏,然后到爱Pia戏剧本页点击它");
  });

  on("btn-fetch", "onclick", fetchScript);
  on("btn-upload", "onclick", uploadFile);
  on("script-url", "onkeydown", (e) => {
    if (e.key === "Enter") fetchScript();
  });
  on("btn-refresh-list", "onclick", refreshList);
  on("btn-annotate", "onclick", () => {
    if (annotating) pauseAnnotate();
    else annotate(false); // 未标→生成;部分→继续(续标)
  });
  on("btn-print", "onclick", () =>
    openPrintExport(() => ({ doc: current?.doc, analysis: analysisState })),
  );
  on("btn-reannotate", "onclick", async () => {
    const hint = await askHint({
      title: "重新生成标注",
      desc: "不满意?补充改进建议,AI 会参考(可留空直接重生成)",
      placeholder: "例如:语气更口语 / 潜台词挖深一点 / 少些套话",
    });
    if (hint !== null) annotate(true, hint);
  });

  on("sidebar-toggle", "onclick", () =>
    document.body.classList.contains("sidebar-open") ? closeSidebar() : openSidebar(),
  );
  on("sidebar-mask", "onclick", closeSidebar);
  window.addEventListener("hashchange", openFromHash);

  // 已存会话自动登录,否则停在登录门
  tryRestore();
}

init();
