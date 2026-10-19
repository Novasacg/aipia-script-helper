import { initThemeToggle } from "./theme.js?v=3";
import { openTagDialog } from "./tag-dialog.js?v=1";

const $ = (id) => document.getElementById(id);

const ADMIN_SESSION_KEY = "pia.adminSession";
const LEGACY_ADMIN_SESSION_KEY = "pia.adminToken";

class HttpError extends Error {
  constructor(status, message, code = "") {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function isAdminAuthError(error) {
  return error instanceof HttpError && (error.status === 401 || error.status === 403);
}

/** 旧版本把管理员账号会话误命名为 adminToken；首次读取时无损迁移。 */
function getAdminSession() {
  const current = localStorage.getItem(ADMIN_SESSION_KEY);
  if (current) return current;
  const legacy = localStorage.getItem(LEGACY_ADMIN_SESSION_KEY) ?? "";
  if (legacy) {
    localStorage.setItem(ADMIN_SESSION_KEY, legacy);
    localStorage.removeItem(LEGACY_ADMIN_SESSION_KEY);
  }
  return legacy;
}

function setAdminSession(token) {
  if (token) localStorage.setItem(ADMIN_SESSION_KEY, token);
  else localStorage.removeItem(ADMIN_SESSION_KEY);
  localStorage.removeItem(LEGACY_ADMIN_SESSION_KEY);
}

let statusTimer;
/* 站点设置与标注参数是两份独立草稿:各自保存,互不覆盖;刷新数据时不冲掉未保存的修改 */
const drafts = {
  global: { form: "global-settings", state: "global-save-state", clean: "所有设置已保存", draft: 0, saved: 0 },
  tuning: { form: "tuning-settings", state: "tuning-save-state", clean: "所有参数已保存", draft: 0, saved: 0 },
};
const isDirty = (key) => drafts[key].draft !== drafts[key].saved;
const dialogTriggers = new WeakMap();
const dialogSessions = new WeakMap();

function setDialogBusy(dialog, busy) {
  dialog.querySelectorAll(".dialog-body input, .dialog-body select, #btn-save-provider, #btn-test-provider, #btn-clear-provider, #btn-add-user, #btn-gen-pass")
    .forEach((control) => { control.disabled = busy; });
  dialog.setAttribute("aria-busy", String(busy));
}

function currentDialogSession(id) {
  const dialog = $(id);
  return { dialog, token: dialogSessions.get(dialog) };
}

const ownsDialog = ({ dialog, token }) => dialog.open && dialogSessions.get(dialog) === token;

function closeAdminDialog(dialog) {
  dialogSessions.delete(dialog);
  setDialogBusy(dialog, false);
  dialog.querySelectorAll('input[type="password"], #new-user-pass').forEach((input) => { input.value = ""; });
  dialog.close();
}

function openAdminDialog(id, focusId) {
  const dialog = $(id);
  dialogTriggers.set(dialog, document.activeElement);
  dialogSessions.set(dialog, Symbol(id));
  setDialogBusy(dialog, false);
  const status = dialog.querySelector(".dialog-status");
  status.hidden = true;
  status.textContent = "";
  if (!dialog.open) dialog.showModal();
  $(focusId)?.focus();
}

function updateSaveState(key) {
  const { state, clean } = drafts[key];
  const dirty = isDirty(key);
  $(state).textContent = dirty ? "有未保存的修改" : clean;
  $(state).classList.toggle("is-dirty", dirty);
}

/* 配额输入:留空 = 跟随默认,「不限」或 0 = 不限次数,其余必须是非负整数 */
const formatLimitValue = (n) => (n === 0 ? "不限" : n ?? "");
function parseLimitText(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (/^(?:不限|无限|无限制|∞)$/.test(text)) return 0;
  return /^\d+$/.test(text) ? Number(text) : NaN;
}
function validateLimitInput(input) {
  const ok = !Number.isNaN(parseLimitText(input.value));
  input.setCustomValidity(ok ? "" : "请填写不小于 0 的整数,或「不限」");
  return ok;
}
function showStatus(message, sticky = false, { dialog = null } = {}) {
  if (dialog) {
    const status = dialog.querySelector(".dialog-status");
    status.textContent = message;
    status.hidden = false;
    return;
  }
  const el = $("admin-status");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(statusTimer);
  if (!sticky) statusTimer = setTimeout(() => (el.hidden = true), 5000);
}

async function req(path, opts = {}) {
  const headers = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const token = getAdminSession();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(path, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new HttpError(res.status, data.error || `HTTP ${res.status}`, typeof data.code === "string" ? data.code : "");
    // 没带令牌被拒只是"未登录",回登录门但不提示"会话已失效"
    if (path !== "/api/login" && isAdminAuthError(error)) enterAdminAuthRequired(token ? undefined : "");
    throw error;
  }
  return data;
}

/* ── 概览 ── */
async function loadOverview() {
  const o = await req("/api/admin/overview");
  const totals = (o.todayUsage ?? []).reduce((total, user) => {
    total[0] += user.annotate?.used ?? 0;
    total[1] += user.analyze?.used ?? 0;
    total[2] += user.upload?.used ?? 0;
    return total;
  }, [0, 0, 0]);
  const stats = [
    [o.scriptCount, "剧本"],
    [o.annotationCount, "已标注剧本"],
    [o.analysisCount, "已分析剧本"],
    [o.userCount, "用户"],
    [totals[0] + totals[1] + totals[2], "今日 AI 调用"],
  ];
  const wrap = $("overview");
  wrap.textContent = "";
  for (const [num, lbl] of stats) {
    const div = document.createElement("div");
    div.className = "stat";
    const n = document.createElement("div");
    n.className = "num";
    n.textContent = String(num);
    const l = document.createElement("div");
    l.className = "lbl";
    l.textContent = lbl;
    div.append(n, l);
    wrap.append(div);
  }
  const missing = (o.models ?? []).filter((model) => !model.configured);
  $("overview-health").hidden = !missing.length;
  $("overview-health-title").textContent = `${missing.length} 个任务还没有可用的 API Key`;
  $("overview-health-desc").textContent = missing.map((model) => model.label).join("、") + " 暂时无法使用,请先配置供应商与模型。";
  $("overview-usage-summary").textContent = `今日共标注 ${totals[0]} 次 · 分析 ${totals[1]} 次 · 导入 ${totals[2]} 次`;
  // 各任务当前模型
  const mtb = $("overview-models").querySelector("tbody");
  mtb.textContent = "";
  for (const m of o.models ?? []) {
    const tr = document.createElement("tr");
    const tdTask = document.createElement("td");
    tdTask.textContent = m.label;
    const tdModel = document.createElement("td");
    tdModel.textContent = m.preset === "默认 / .env" ? `服务器默认 · ${m.model}` : m.preset;
    tdModel.title = `${m.model} · ${PROVIDER_FORMAT_LABEL(m.provider, m.openaiFormat)}`;
    tr.append(tdTask, tdModel);
    const tdState = document.createElement("td");
    tdState.className = "nowrap";
    tdState.innerHTML = m.configured
      ? '<span class="tag-on">就绪</span>'
      : '<span class="flag-danger">缺 Key</span>';
    tr.append(tdState);
    mtb.append(tr);
  }
  // 今日用量
  const tbody = $("usage-table").querySelector("tbody");
  tbody.textContent = "";
  const active = (o.todayUsage ?? []).filter((u) => (u.annotate?.used ?? 0) + (u.analyze?.used ?? 0) + (u.upload?.used ?? 0) > 0);
  if (active.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="hint">今天还没有人使用</td></tr>';
  }
  const cell = (q) => (q ? `${q.used} / ${q.limit > 0 ? q.limit : "不限"}` : "0 / -");
  for (const u of active) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td></td><td></td><td></td><td></td>`;
    tr.children[0].textContent = u.name + (u.enabled ? "" : "(已停用)");
    tr.children[1].textContent = cell(u.annotate);
    tr.children[2].textContent = cell(u.analyze);
    tr.children[3].textContent = cell(u.upload);
    tbody.append(tr);
  }
}

/* ── 供应商 + 模型 + 任务分配 + 全局设置 ── */
const PROVIDER_LABEL = (p) =>
  p === "anthropic" ? "Anthropic" : p === "openai" ? "OpenAI 兼容" : "未配置";
const PROVIDER_FORMAT_LABEL = (provider, format) =>
  provider === "openai"
    ? format === "gemini"
      ? "Google Gemini API"
      : format === "responses"
        ? "OpenAI Responses"
        : "OpenAI 兼容(Chat)"
    : PROVIDER_LABEL(provider);
const protocolValue = (provider, format) =>
  provider === "anthropic"
    ? "anthropic"
    : format === "gemini"
      ? "openai-gemini"
      : format === "responses"
        ? "openai-responses"
        : "openai-chat";
function parseProtocolValue(value) {
  if (value === "anthropic") return { provider: "anthropic", openaiFormat: "chat" };
  if (value === "openai-gemini") return { provider: "openai", openaiFormat: "gemini" };
  if (value === "openai-responses") return { provider: "openai", openaiFormat: "responses" };
  return { provider: "openai", openaiFormat: "chat" };
}

// 常用供应商快捷填充:点一下填好协议 + Base URL,只剩 API Key 要补
const COMMON_PROVIDERS = [
  {
    label: "Piaxi 中转",
    name: "Piaxi 中转",
    provider: "openai",
    openaiFormat: "responses",
    baseUrl: "https://sub2api.piaxi.fun/v1",
  },
  {
    label: "Piaxi Gemini",
    name: "Piaxi Gemini",
    provider: "openai",
    openaiFormat: "gemini",
    baseUrl: "https://sub2api.piaxi.fun/v1beta",
  },
  {
    label: "Antigravity",
    name: "Antigravity",
    provider: "openai",
    openaiFormat: "gemini",
    baseUrl: "https://sub2api.piaxi.fun/antigravity/v1beta",
  },
  { label: "DeepSeek", name: "DeepSeek", provider: "openai", openaiFormat: "chat", baseUrl: "https://api.deepseek.com" },
  {
    label: "MiMo(小米)",
    name: "MiMo",
    provider: "openai",
    openaiFormat: "chat",
    baseUrl: "https://api.xiaomimimo.com/v1",
  },
  { label: "Kimi(月之暗面)", name: "Kimi", provider: "openai", openaiFormat: "chat", baseUrl: "https://api.moonshot.cn/v1" },
  {
    label: "智谱 GLM",
    name: "智谱 GLM",
    provider: "openai",
    openaiFormat: "chat",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
  },
  { label: "硅基流动", name: "硅基流动", provider: "openai", openaiFormat: "chat", baseUrl: "https://api.siliconflow.cn/v1" },
  {
    label: "通义千问",
    name: "通义千问",
    provider: "openai",
    openaiFormat: "chat",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  },
  { label: "OpenRouter", name: "OpenRouter", provider: "openai", openaiFormat: "chat", baseUrl: "https://openrouter.ai/api/v1" },
  { label: "Anthropic 官方", name: "Claude", provider: "anthropic", openaiFormat: "chat", baseUrl: "" },
];

async function loadSettings({ includeGlobal = true } = {}) {
  const s = await req("/api/admin/settings");
  renderProviderGroups(s);
  renderDefaultPreset(s);
  renderAssignments(s);
  $("provider-count").textContent = `${(s.providers ?? []).length} 个供应商 · ${s.presets.length} 个模型`;
  if (!includeGlobal) return;
  envDefaults = s.envDefaults;
  if (!isDirty("global")) {
    for (const [id, value, env] of [
      ["s-daily", s.defaultDailyLimit, s.envDefaults.dailyLimit],
      ["s-analysis-limit", s.analysisLimit, s.envDefaults.analysisLimit],
      ["s-upload-limit", s.uploadLimit, s.envDefaults.uploadLimit],
    ]) {
      $(id).value = formatLimitValue(value);
      $(id).placeholder = `服务器默认 ${formatLimit(env)}`;
      validateLimitInput($(id));
    }
    $("s-moderate").checked = s.moderateUploads !== false;
    $("s-bookmarklet-import").checked = s.bookmarkletImportEnabled !== false;
    updateSaveState("global");
  }
  if (!isDirty("tuning")) {
    for (const [id, value, env] of [
      ["s-starter-chunk", s.annotationStarterChunkSize, s.envDefaults.annotationStarterChunkSize],
      ["s-followup-chunk", s.annotationFollowupChunkSize, s.envDefaults.annotationFollowupChunkSize],
      ["s-chunk", s.chunkSize, s.envDefaults.chunkSize],
      ["s-prefetch", s.annotationPrefetchConcurrency, s.envDefaults.annotationPrefetchConcurrency],
    ]) {
      $(id).value = value ?? "";
      $(id).placeholder = `服务器默认 ${env}`;
    }
    $("s-reasoning").value = s.openaiReasoningEffort ?? "";
    $("s-reasoning").querySelector("option[value='']").textContent = `使用服务器默认(${s.envDefaults.openaiReasoningEffort})`;
    updateSaveState("tuning");
  }
  renderTuningEffective();
}

let envDefaults = null;

/** 用与服务端 buildAnnotationChunks 相同的规则,把三个分组参数翻译成一句「实际会怎么分」 */
function renderTuningEffective() {
  const note = $("tuning-effective");
  if (!note || !envDefaults) return;
  const num = (id, fallback) => {
    const value = Number($(id).value);
    return $(id).value !== "" && Number.isSafeInteger(value) && value >= 1 ? value : fallback;
  };
  const size = num("s-chunk", envDefaults.chunkSize);
  const starter = num("s-starter-chunk", envDefaults.annotationStarterChunkSize);
  const followupCap = Math.max(starter, num("s-followup-chunk", envDefaults.annotationFollowupChunkSize));
  if (size < starter) {
    note.textContent = `实际效果:每组 ${size} 行(单组上限小于首组行数,首组设置不生效)。`;
    return;
  }
  const followup = Math.max(starter, Math.min(followupCap, size));
  note.textContent = `实际效果:首组 ${starter} 行,之后每组 ${followup} 行;台词不超过 ${size} 行的剧本整本一组。`;
}

/* 快捷填充芯片(协议 + Base URL 预设) */
function renderQuickfill() {
  const wrap = $("provider-quickfill");
  if (!wrap) return;
  wrap.textContent = "";
  const lab = document.createElement("span");
  lab.className = "quickfill-label";
  lab.textContent = "快捷填充";
  wrap.append(lab);
  for (const cp of COMMON_PROVIDERS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = cp.label;
    b.onclick = () => applyQuickfill(cp);
    wrap.append(b);
  }
}

function applyQuickfill(cp) {
  $("vendor-provider").value = protocolValue(cp.provider, cp.openaiFormat);
  if (!$("vendor-name").value.trim()) $("vendor-name").value = cp.name;
  $("vendor-baseurl").value = cp.baseUrl;
  setProbeResult("");
  $("vendor-apikey").focus();
}

/* 顶部供应商表单的「测试连接」结果条 */
// ok: true=绿(✓)、false=红(✗)、null=中性
function setProbeResult(msg, ok) {
  const el = $("provider-test-result");
  if (!el) return;
  el.textContent = msg || "";
  el.className = "probe-result" + (ok === true ? " ok" : ok === false ? " err" : "");
}

async function testProviderForm() {
  const session = currentDialogSession("provider-dialog");
  const signature = () => ["vendor-id", "vendor-provider", "vendor-baseurl", "vendor-apikey"].map((id) => $(id).value).join("\n");
  const tested = signature();
  const { provider, openaiFormat } = parseProtocolValue($("vendor-provider").value);
  const btn = $("btn-test-provider");
  setProbeResult("测试中…", true);
  btn.disabled = true;
  try {
    const r = await req("/api/admin/provider-probe", {
      method: "POST",
      body: {
        id: $("vendor-id").value || undefined,
        provider,
        openaiFormat,
        baseUrl: $("vendor-baseurl").value.trim(),
        apiKey: $("vendor-apikey").value.trim(),
      },
    });
    if (ownsDialog(session) && signature() === tested) setProbeResult((r.ok ? "✓ " : "✗ ") + r.message, r.ok);
  } catch (err) {
    if (ownsDialog(session) && signature() === tested) setProbeResult("✗ " + err.message, false);
  } finally {
    if (ownsDialog(session)) btn.disabled = false;
  }
}

function presetOptions(s, selected, emptyLabel) {
  const opts = [`<option value="">${emptyLabel}</option>`];
  for (const p of s.presets) {
    const sel = p.id === selected ? " selected" : "";
    opts.push(
      `<option value="${escapeHtml(p.id)}"${sel}>${escapeHtml(modelLabel(p))} · ${escapeHtml(p.providerName)}</option>`,
    );
  }
  return opts.join("");
}

/** 显示名与模型 ID 不同才附上 ID,避免「deepseek-v4-flash · deepseek-v4-flash」 */
const modelLabel = (p) => (p.model && p.model !== p.name ? `${p.name}(${p.model})` : p.name);

function renderDefaultPreset(s) {
  $("default-preset").innerHTML = presetOptions(s, s.defaultPreset ?? "", "使用服务器默认模型");
}

function renderAssignments(s) {
  const tb = $("assign-table").querySelector("tbody");
  tb.textContent = "";
  if (!s.presets.length) {
    tb.innerHTML = '<tr><td colspan="2" class="hint">暂未添加自定义模型，任务将使用服务器默认配置。<button class="text-action" data-go="presets/providers">添加供应商与模型 →</button></td></tr>';
    return;
  }
  for (const t of s.tasks) {
    const tr = document.createElement("tr");
    const tdName = document.createElement("td");
    tdName.textContent = t.label;
    const tdSel = document.createElement("td");
    const sel = document.createElement("select");
    sel.setAttribute("aria-label", `${t.label}使用的模型`);
    const fallbackLabel = t.fallback ? `跟随${s.tasks.find((x) => x.key === t.fallback)?.label ?? "默认"}` : "跟随默认";
    sel.innerHTML = presetOptions(s, s.assignments?.[t.key] ?? "", fallbackLabel);
    sel.onchange = () => saveAssignment(t.key, sel.value);
    tdSel.append(sel);
    tr.append(tdName, tdSel);
    tb.append(tr);
  }
}

/* 小工具:ghost mini 按钮 / 填充 datalist / 某模型当前被哪些任务使用 */
function miniGhost(text) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "ghost mini";
  b.textContent = text;
  return b;
}

function setDatalist(dl, models) {
  dl.textContent = "";
  for (const id of models) {
    const o = document.createElement("option");
    o.value = id;
    dl.append(o);
  }
}

function usedByLabels(s, presetId) {
  const eff = (t) => s.assignments?.[t.key] ?? (t.fallback ? s.assignments?.[t.fallback] : null) ?? s.defaultPreset ?? null;
  return (s.tasks ?? []).filter((t) => eff(t) === presetId).map((t) => t.label);
}

/* 供应商分组:每个供应商一张卡,旗下模型嵌在卡内,卡内直接加/改模型 */
function renderProviderGroups(s) {
  const wrap = $("provider-groups");
  wrap.textContent = "";
  const providers = s.providers ?? [];
  if (!providers.length) {
    wrap.innerHTML = '<div class="admin-empty"><strong>连接第一个 AI 供应商</strong><p>保存接口与密钥，添加可用模型，再回到「任务分配」选择它。</p><button class="ghost" data-new-provider>添加供应商</button></div>';
    return;
  }
  for (const p of providers) wrap.append(buildProviderCard(s, p));
}

function buildProviderCard(s, provider) {
  const models = s.presets.filter((m) => m.providerId === provider.id);
  const card = document.createElement("div");
  card.className = "vgroup";

  // 共享 datalist(拉取模型后填进去,本卡的「加模型」输入框可下拉选)
  const dl = document.createElement("datalist");
  dl.id = `dl-${provider.id}`;
  const form = buildModelForm(provider, dl);

  // 头部:名称 · 协议 · 地址 · 凭据 + 操作
  const head = document.createElement("div");
  head.className = "vgroup-head";

  const title = document.createElement("div");
  title.className = "vgroup-title";
  const name = document.createElement("span");
  name.className = "vgroup-name";
  name.textContent = provider.name;
  const badge = document.createElement("span");
  badge.className = `proto-badge proto-${provider.provider}`;
  badge.textContent = PROVIDER_FORMAT_LABEL(provider.provider, provider.openaiFormat);
  const host = document.createElement("span");
  host.className = "vgroup-host";
  host.textContent = provider.baseUrl || "官方默认";
  const key = document.createElement("span");
  key.className = "vgroup-key" + (provider.hasKey ? "" : " flag-danger");
  key.textContent = provider.hasKey ? provider.apiKeyMasked : "未配置 Key";
  title.append(name, badge, host, key);

  const ops = document.createElement("div");
  ops.className = "vgroup-ops";
  const probeLine = document.createElement("div");
  probeLine.className = "vgroup-probe";
  probeLine.hidden = true;
  const btnTest = miniGhost("测试连接");
  btnTest.setAttribute("aria-label", `测试「${provider.name}」的连接`);
  btnTest.onclick = async () => {
    probeLine.hidden = false;
    probeLine.className = "vgroup-probe";
    probeLine.textContent = "测试中…";
    try {
      const r = await req("/api/admin/provider-probe", {
        method: "POST",
        body: { id: provider.id, provider: provider.provider },
      });
      probeLine.className = "vgroup-probe" + (r.ok ? " ok" : " err");
      probeLine.textContent = (r.ok ? "✓ " : "✗ ") + r.message;
      if (r.models?.length) setDatalist(dl, r.models);
    } catch (err) {
      probeLine.className = "vgroup-probe err";
      probeLine.textContent = "✗ " + err.message;
    }
  };
  const btnEdit = miniGhost("编辑");
  btnEdit.setAttribute("aria-label", "编辑供应商");
  btnEdit.title = "修改名称、地址、密钥,或删除此供应商";
  btnEdit.onclick = () => editProvider(provider);
  const btnAdd = miniGhost("+ 添加模型");
  btnAdd.classList.add("accent");
  btnAdd.onclick = () => form.open(null);
  ops.append(btnTest, btnEdit, btnAdd);
  head.append(title, ops);

  // 模型列表
  const list = document.createElement("div");
  list.className = "vmodels";
  if (!models.length) {
    const empty = document.createElement("div");
    empty.className = "vmodel-empty";
    empty.textContent = "还没有模型,点右上「+ 添加模型」。";
    list.append(empty);
  } else {
    for (const m of models) list.append(buildModelRow(s, m, () => form.open(m)));
  }

  card.append(head, probeLine, list, dl, form.el);
  return card;
}

function buildModelRow(s, m, onEdit) {
  const row = document.createElement("div");
  row.className = "vmodel";

  const main = document.createElement("div");
  main.className = "vmodel-main";
  const nm = document.createElement("span");
  nm.className = "vmodel-name";
  nm.textContent = m.name;
  main.append(nm);
  if (m.model !== m.name) {
    const code = document.createElement("code");
    code.className = "vmodel-id";
    code.textContent = m.model;
    main.append(code);
  }

  const tags = document.createElement("div");
  tags.className = "vmodel-tags";
  if (m.id === s.defaultPreset) {
    const star = document.createElement("span");
    star.className = "default-star";
    star.textContent = "★ 默认";
    tags.append(star);
  } else {
    const setDef = miniGhost("设为默认");
    setDef.classList.add("set-default-btn");
    setDef.onclick = () => saveDefaultPreset(m.id);
    tags.append(setDef);
  }
  const used = usedByLabels(s, m.id);
  if (used.length) {
    const u = document.createElement("span");
    u.className = "used-tag";
    u.textContent = "用于 " + used.join("·");
    tags.append(u);
  }

  const rowOps = document.createElement("div");
  rowOps.className = "vmodel-ops";
  // 测试结果行(整行换行显示在本模型行下方)
  const probeLine = document.createElement("span");
  probeLine.className = "vmodel-probe";
  probeLine.hidden = true;
  const btnTest = miniGhost("试调用");
  btnTest.title = "向该模型发一次极小的请求,确认真的能用";
  btnTest.onclick = async () => {
    probeLine.hidden = false;
    probeLine.className = "vmodel-probe";
    probeLine.textContent = "测试中…(会向该模型发一次极小请求)";
    btnTest.disabled = true;
    try {
      const r = await req("/api/admin/preset-probe", { method: "POST", body: { id: m.id } });
      probeLine.className = "vmodel-probe " + (r.ok ? "ok" : "err");
      probeLine.textContent = (r.ok ? "✓ " : "✗ ") + r.message;
    } catch (err) {
      probeLine.className = "vmodel-probe err";
      probeLine.textContent = "✗ " + err.message;
    } finally {
      btnTest.disabled = false;
    }
  };
  const btnEdit = miniGhost("编辑");
  btnEdit.title = "修改或删除此模型";
  btnEdit.onclick = onEdit;
  rowOps.append(btnTest, btnEdit);

  row.append(main, tags, rowOps, probeLine);
  return row;
}

/* 卡内内联表单:加模型 / 改模型(供应商固定为本卡),含「拉取模型」 */
function buildModelForm(provider, dl) {
  const el = document.createElement("div");
  el.className = "vmodel-form";
  el.hidden = true;

  const heading = document.createElement("div");
  heading.className = "vmodel-form-title";

  const fields = document.createElement("div");
  fields.className = "vmodel-form-row";
  const idInput = document.createElement("input");
  idInput.type = "text";
  idInput.placeholder = "模型 ID,如 deepseek-chat";
  idInput.setAttribute("aria-label", `${provider.name}的模型 ID`);
  idInput.setAttribute("list", dl.id);
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "显示名称(留空 = 用模型 ID)";
  nameInput.setAttribute("aria-label", `${provider.name}的模型显示名称`);
  fields.append(idInput, nameInput);

  const actions = document.createElement("div");
  actions.className = "vmodel-form-actions";
  const btnSave = document.createElement("button");
  btnSave.type = "button";
  btnSave.className = "mini";
  btnSave.textContent = "保存模型";
  const btnFetch = miniGhost("拉取模型");
  const btnCancel = miniGhost("取消");
  const btnDelete = miniGhost("删除此模型");
  btnDelete.classList.add("danger-action", "form-delete");
  btnDelete.hidden = true;
  const status = document.createElement("span");
  status.className = "probe-result";
  actions.append(btnSave, btnFetch, btnCancel, status, btnDelete);

  let editingId = "";
  let editingPreset = null;
  btnDelete.onclick = () => {
    if (editingPreset) void removePreset(editingPreset);
  };

  btnFetch.onclick = async () => {
    status.className = "probe-result";
    status.textContent = "拉取中…";
    btnFetch.disabled = true;
    try {
      const r = await req("/api/admin/provider-probe", {
        method: "POST",
        body: { id: provider.id, provider: provider.provider },
      });
      if (r.models?.length) {
        setDatalist(dl, r.models);
        status.className = "probe-result ok";
        status.textContent = `已拉取 ${r.models.length} 个,点输入框可下拉选`;
        idInput.focus();
      } else {
        status.className = "probe-result err";
        status.textContent = r.ok ? "该接口未返回模型列表" : r.message;
      }
    } catch (err) {
      status.className = "probe-result err";
      status.textContent = err.message;
    } finally {
      btnFetch.disabled = false;
    }
  };

  btnCancel.onclick = () => {
    el.hidden = true;
  };

  btnSave.onclick = async () => {
    const model = idInput.value.trim();
    const name = nameInput.value.trim() || model;
    if (!model) {
      status.className = "probe-result err";
      status.textContent = "请填写模型 ID";
      return;
    }
    try {
      await req("/api/admin/presets", {
        method: "POST",
        body: { id: editingId || undefined, providerId: provider.id, model, name },
      });
      showStatus("模型已保存");
      loadSettings({ includeGlobal: false });
      loadOverview();
    } catch (err) {
      status.className = "probe-result err";
      status.textContent = err.message;
    }
  };

  el.append(heading, fields, actions);

  function open(preset) {
    editingId = preset?.id ?? "";
    editingPreset = preset ?? null;
    btnDelete.hidden = !preset;
    idInput.value = preset?.model ?? "";
    nameInput.value = preset && preset.name !== preset.model ? preset.name : "";
    heading.textContent = preset ? `编辑模型 · ${provider.name}` : `给「${provider.name}」添加模型`;
    status.textContent = "";
    status.className = "probe-result";
    el.hidden = false;
    el.scrollIntoView({ block: "nearest" });
    idInput.focus();
  }

  return { el, open };
}

function clearProviderForm() {
  $("vendor-id").value = "";
  $("vendor-name").value = "";
  $("vendor-provider").value = "openai-chat";
  $("vendor-baseurl").value = "";
  $("vendor-apikey").value = "";
  $("vendor-apikey").placeholder = "填写供应商提供的 API Key";
  $("provider-form-title").textContent = "添加供应商";
  $("btn-delete-provider").hidden = true;
  editingProvider = null;
  setProbeResult("");
}

let editingProvider = null;

function editProvider(p) {
  $("vendor-id").value = p.id;
  $("vendor-name").value = p.name;
  $("vendor-provider").value = protocolValue(p.provider, p.openaiFormat);
  $("vendor-baseurl").value = p.baseUrl;
  $("vendor-apikey").value = "";
  $("vendor-apikey").placeholder = p.hasKey ? `留空 = 沿用原 Key(${p.apiKeyMasked})` : "请填写 API Key";
  setProbeResult("");
  $("provider-form-title").textContent = `编辑供应商:${p.name}`;
  editingProvider = p;
  $("btn-delete-provider").hidden = false;
  openAdminDialog("provider-dialog", "vendor-name");
}

async function saveProvider() {
  const session = currentDialogSession("provider-dialog");
  const name = $("vendor-name").value.trim();
  if (!name) return showStatus("请填写供应商名称", true, { dialog: session.dialog });
  const protocol = parseProtocolValue($("vendor-provider").value);
  setDialogBusy(session.dialog, true);
  try {
    await req("/api/admin/providers", {
      method: "POST",
      body: {
        id: $("vendor-id").value || undefined,
        name,
        provider: protocol.provider,
        openaiFormat: protocol.openaiFormat,
        baseUrl: $("vendor-baseurl").value.trim(),
        apiKey: $("vendor-apikey").value.trim(),
      },
    });
    if (ownsDialog(session)) {
      closeAdminDialog(session.dialog);
      clearProviderForm();
    }
    showStatus("供应商已保存", false, { dialog: null });
    loadSettings({ includeGlobal: false });
    loadOverview();
  } catch (err) {
    showStatus(`保存失败:${err.message}`, true, { dialog: ownsDialog(session) ? session.dialog : null });
  } finally {
    if (ownsDialog(session)) setDialogBusy(session.dialog, false);
  }
}

async function removeProvider(p) {
  const suffix = p.modelCount ? `\n它下面的 ${p.modelCount} 个模型也会一起删除,用到它的任务会改用默认模型。` : "";
  if (!confirm(`删除供应商《${p.name}》?${suffix}`)) return;
  try {
    await req(`/api/admin/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" });
    const dialog = $("provider-dialog");
    if (dialog.open) {
      closeAdminDialog(dialog);
      clearProviderForm();
    }
    showStatus("已删除供应商");
    loadSettings({ includeGlobal: false });
    loadOverview();
  } catch (err) {
    showStatus(`删除失败:${err.message}`, true);
  }
}

async function removePreset(p) {
  if (!confirm(`删除模型《${p.name}》?用到它的任务会改用默认模型。`)) return;
  try {
    await req(`/api/admin/presets/${encodeURIComponent(p.id)}`, { method: "DELETE" });
    showStatus("已删除");
    loadSettings({ includeGlobal: false });
    loadOverview();
  } catch (err) {
    showStatus(`删除失败:${err.message}`, true);
  }
}

async function saveDefaultPreset(id) {
  try {
    await req("/api/admin/default-preset", { method: "PUT", body: { id: id || null } });
    showStatus("默认模型已更新");
    loadSettings({ includeGlobal: false });
    loadOverview();
  } catch (err) {
    showStatus(`保存失败:${err.message}`, true);
  }
}

let assignmentSaveTail = Promise.resolve();
let assignmentSaveRevision = 0;

function saveAssignment(task, id) {
  const revision = ++assignmentSaveRevision;
  assignmentSaveTail = assignmentSaveTail.then(async () => {
    try {
      await req("/api/admin/assignments", { method: "PUT", body: { [task]: id || null } });
      if (revision === assignmentSaveRevision) {
        await Promise.allSettled([loadSettings({ includeGlobal: false }), loadOverview()]);
        showStatus("任务模型分配已保存");
      }
    } catch (err) {
      showStatus(`保存失败:${err.message}`, true);
      if (revision === assignmentSaveRevision) await loadSettings({ includeGlobal: false }).catch(() => {});
    }
  });
  return assignmentSaveTail;
}

async function saveDraft(key, button, buildBody, successText) {
  const form = $(drafts[key].form);
  form.querySelectorAll(".limit-input").forEach(validateLimitInput);
  const invalid = [...form.querySelectorAll("input")].find((input) => !input.checkValidity());
  if (invalid) {
    invalid.reportValidity();
    return;
  }
  const revision = drafts[key].draft;
  $(button).disabled = true;
  try {
    await req("/api/admin/settings", { method: "PUT", body: buildBody() });
    showStatus(successText);
    drafts[key].saved = revision;
    updateSaveState(key);
    await loadSettings();
  } catch (err) {
    showStatus(`保存失败:${err.message}`, true);
  } finally {
    $(button).disabled = false;
  }
}

const intOrNull = (id) => ($(id).value === "" ? null : Number($(id).value));

function saveGlobal() {
  return saveDraft("global", "btn-save-global", () => ({
    defaultDailyLimit: parseLimitText($("s-daily").value),
    uploadLimit: parseLimitText($("s-upload-limit").value),
    analysisLimit: parseLimitText($("s-analysis-limit").value),
    moderateUploads: $("s-moderate").checked,
    bookmarkletImportEnabled: $("s-bookmarklet-import").checked,
  }), "站点设置已保存");
}

function saveTuning() {
  return saveDraft("tuning", "btn-save-tuning", () => ({
    chunkSize: intOrNull("s-chunk"),
    openaiReasoningEffort: $("s-reasoning").value || null,
    annotationStarterChunkSize: intOrNull("s-starter-chunk"),
    annotationFollowupChunkSize: intOrNull("s-followup-chunk"),
    annotationPrefetchConcurrency: intOrNull("s-prefetch"),
  }), "标注参数已保存");
}

/* ── 用户管理 ── */
const randomPass = () => {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint8Array(10))].map((b) => chars[b % chars.length]).join("");
};
const parseLimitInput = (el) => parseLimitText(el.value);
const formatLimit = (n) => (n === 0 ? "不限" : n);

function makeUserLimitInput(user, field, effectiveField, label) {
  const input = document.createElement("input");
  input.type = "text";
  input.inputMode = "numeric";
  input.autocomplete = "off";
  input.className = "inline-limit limit-input";
  input.value = formatLimitValue(user[field]);
  // 未单独设置时,占位文字显示「默认 N」,和手填的值一眼区分
  input.placeholder = `默认 ${formatLimit(user[effectiveField])}`;
  input.title = `${label}每日上限;留空跟随站点默认,填「不限」或 0 为不限`;
  input.setAttribute("aria-label", `${user.name}的${label}每日上限`);
  input.oninput = () => validateLimitInput(input);
  input.onchange = async () => {
    if (!validateLimitInput(input) || !input.reportValidity()) return;
    try {
      await req(`/api/admin/users/${user.slug}`, {
        method: "PUT",
        body: { [field]: parseLimitInput(input) },
      });
      showStatus(`${user.name} 的${label}上限已更新`);
      await loadUsers();
    } catch (err) {
      showStatus(`更新失败:${err.message}`, true);
      loadUsers().catch(() => {});
    }
  };
  return input;
}

let userRows = [];

async function loadUsers() {
  userRows = await req("/api/admin/users");
  renderUsers();
}

function renderUsers() {
  const query = $("user-search").value.trim().toLowerCase();
  const status = $("user-status").value;
  const users = userRows.filter((user) => (!query || user.name.toLowerCase().includes(query)) &&
    (!status || (status === "admin" ? user.isAdmin : status === "enabled" ? user.enabled : !user.enabled)));
  $("user-count").textContent = `${users.length} / ${userRows.length} 人`;
  const tbody = $("user-table").querySelector("tbody");
  tbody.textContent = "";
  if (users.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="hint">${userRows.length ? "没有匹配的用户，请调整搜索或筛选条件。" : "还没有用户，点击「添加用户」创建账号。"}</td></tr>`;
    return;
  }
  for (const u of users) {
    const tr = document.createElement("tr");
    if (!u.enabled) tr.className = "disabled-row";

    const tdName = document.createElement("td");
    tdName.textContent = u.name;
    if (u.isAdmin) {
      const role = document.createElement("span");
      role.className = "user-role badge";
      role.textContent = "管理员";
      tdName.append(role);
    }
    const quotaCell = (used, field, effective, label) => {
      const td = document.createElement("td");
      const cell = document.createElement("div");
      cell.className = "quota-cell";
      const count = document.createElement("span");
      count.className = "quota-used";
      count.textContent = `${used ?? 0} /`;
      cell.append(count, makeUserLimitInput(u, field, effective, label));
      td.append(cell);
      return td;
    };
    const tdLimit = quotaCell(u.usedToday, "dailyLimit", "effectiveLimit", "标注");
    const tdAnalysisLimit = quotaCell(u.usedAnalysisToday, "analysisLimit", "effectiveAnalysisLimit", "分析");
    const tdUploadLimit = quotaCell(u.usedUploadToday, "uploadLimit", "effectiveUploadLimit", "导入");

    const tdState = document.createElement("td");
    const state = document.createElement("span");
    state.className = u.enabled ? "tag-on" : "tag-off";
    state.textContent = u.enabled ? "启用" : "停用";
    tdState.append(state);

    const tdOps = document.createElement("td");
    const btnToggle = document.createElement("button");
    btnToggle.className = "ghost mini";
    btnToggle.textContent = u.enabled ? "停用" : "启用";
    btnToggle.onclick = async () => {
      try {
        await req(`/api/admin/users/${u.slug}`, { method: "PUT", body: { enabled: !u.enabled } });
        await loadUsers();
      } catch (err) {
        showStatus(`操作失败:${err.message}`, true);
        loadUsers().catch(() => {});
      }
    };
    const btnPass = document.createElement("button");
    btnPass.className = "ghost mini";
    btnPass.textContent = "重置密码";
    btnPass.onclick = async () => {
      const suggested = randomPass();
      const password = prompt(`为 ${u.name} 设置新密码(≥6位),旧密码与已登录会话将立即失效:`, suggested);
      if (!password) return;
      try {
        await req(`/api/admin/users/${u.slug}`, { method: "PUT", body: { password } });
        showStatus(`${u.name} 的新密码:${password}(请发给对方)`, true);
      } catch (err) {
        showStatus(`重置失败:${err.message}`, true);
      }
    };
    const btnDel = document.createElement("button");
    btnDel.className = "ghost mini danger-action";
    btnDel.textContent = "删除";
    btnDel.onclick = async () => {
      if (!confirm(`删除用户 ${u.name}?`)) return;
      try {
        await req(`/api/admin/users/${u.slug}`, { method: "DELETE" });
        await loadUsers();
        loadOverview().catch(() => {});
      } catch (err) {
        showStatus(`删除失败:${err.message}`, true);
        loadUsers().catch(() => {});
      }
    };
    tdOps.append(btnToggle, btnPass, btnDel);

    tr.append(tdName, tdLimit, tdAnalysisLimit, tdUploadLimit, tdState, tdOps);
    tbody.append(tr);
  }
}

async function addUser() {
  const session = currentDialogSession("user-dialog");
  const name = $("new-user-name").value.trim();
  const password = $("new-user-pass").value.trim();
  if (!name) return showStatus("请输入账号", true, { dialog: session.dialog });
  if (password.length < 6) return showStatus("密码至少 6 位，可点「随机」生成", true, { dialog: session.dialog });
  if (["new-user-limit", "new-user-analysis-limit", "new-user-upload-limit"]
    .some((id) => !validateLimitInput($(id)) || !$(id).reportValidity())) return;
  setDialogBusy(session.dialog, true);
  try {
    const user = await req("/api/admin/users", {
      method: "POST",
      body: {
        name,
        password,
        isAdmin: $("new-user-admin").checked,
        dailyLimit: parseLimitInput($("new-user-limit")),
        analysisLimit: parseLimitInput($("new-user-analysis-limit")),
        uploadLimit: parseLimitInput($("new-user-upload-limit")),
      },
    });
    if (ownsDialog(session)) closeAdminDialog(session.dialog);
    showStatus(`已创建 ${user.name},账号:${user.name} 密码:${password}(请发给对方)`, true, { dialog: null });
    loadUsers();
    loadOverview();
  } catch (err) {
    showStatus(`创建失败:${err.message}`, true, { dialog: ownsDialog(session) ? session.dialog : null });
  } finally {
    if (ownsDialog(session)) setDialogBusy(session.dialog, false);
  }
}

/* ── 账号安全 + 行为日志 ── */
const ACTION_LABEL = {
  login: "登录",
  "add-script": "添加剧本",
  "delete-script": "删除剧本",
  annotate: "生成标注",
  analyze: "剧本分析",
  upload: "上传导入",
  "import-bookmarklet": "书签导入",
  "edit-tags": "编辑标签",
};
const fmtTime = (iso) => {
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
};

/* 账号安全:load 拉取缓存,render 按筛选/排序重绘 */
let securityRows = [];
let securitySortDir = "desc"; // 按登录地区数

function renderSecurity() {
  const q = $("sec-search").value.trim().toLowerCase();
  const flaggedOnly = $("sec-flagged-only").checked;
  const rows = securityRows
    .filter((r) => (!flaggedOnly || r.flagged) && (!q || (r.name || "").toLowerCase().includes(q)))
    .sort((a, b) => (securitySortDir === "desc" ? b.regionCount - a.regionCount : a.regionCount - b.regionCount));
  const tb = $("security-table").querySelector("tbody");
  tb.textContent = "";
  if (!rows.length) {
    tb.innerHTML = `<tr><td colspan="3" class="hint">${securityRows.length ? "无匹配账号" : "暂无登录记录"}</td></tr>`;
    return;
  }
  for (const r of rows) {
    const tr = document.createElement("tr");
    if (r.flagged) tr.className = "row-danger";
    const tdName = document.createElement("td");
    tdName.innerHTML = escapeHtml(r.name) + (r.flagged ? ' <span class="flag-danger">⚠ 疑似共享</span>' : "");
    const tdCount = document.createElement("td");
    tdCount.textContent = String(r.regionCount);
    if (r.flagged) tdCount.className = "flag-danger";
    const tdRegions = document.createElement("td");
    tdRegions.style.fontSize = "12px";
    tdRegions.innerHTML = r.regions
      .map((x) => `${escapeHtml(x.region)}(${escapeHtml(x.lastIp)} · ${fmtTime(x.lastAt)} · ${x.count}次)`)
      .join("<br>");
    tr.append(tdName, tdCount, tdRegions);
    tb.append(tr);
  }
}

async function loadSecurity() {
  securityRows = await req("/api/admin/security");
  // 导航栏小红点:有疑似共享就亮
  const flagged = securityRows.some((r) => r.flagged);
  document.querySelector('.nav-item[data-tab="users"]')?.classList.toggle("has-alert", flagged);
  document.querySelector('[data-user-view="security"]')?.classList.toggle("has-alert", flagged);
  renderSecurity();
}

/* 行为日志:load 拉取缓存,render 按筛选/排序重绘 */
let auditEvents = [];
let auditSortDir = "desc"; // 按时间

function populateAuditFilters() {
  const actionSel = $("audit-action");
  const userSel = $("audit-user");
  const actions = [...new Set(auditEvents.map((e) => e.action))];
  const users = [...new Set(auditEvents.map((e) => e.name))].sort((a, b) => a.localeCompare(b, "zh"));
  const curA = actionSel.value;
  const curU = userSel.value;
  actionSel.innerHTML =
    '<option value="">全部动作</option>' +
    actions.map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(ACTION_LABEL[a] || a)}</option>`).join("");
  userSel.innerHTML =
    '<option value="">全部账号</option>' +
    users.map((u) => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join("");
  actionSel.value = curA;
  userSel.value = curU;
}

function renderAudit() {
  const q = $("audit-search").value.trim().toLowerCase();
  const action = $("audit-action").value;
  const user = $("audit-user").value;
  const rows = auditEvents
    .filter((e) => {
      if (action && e.action !== action) return false;
      if (user && e.name !== user) return false;
      if (q && !((e.name || "").toLowerCase().includes(q) || (e.target || "").toLowerCase().includes(q)))
        return false;
      return true;
    })
    .sort((a, b) => (a.ts < b.ts ? 1 : -1) * (auditSortDir === "desc" ? 1 : -1));
  $("audit-count").textContent = `${rows.length} 条`;
  const tb = $("audit-table").querySelector("tbody");
  tb.textContent = "";
  if (!rows.length) {
    tb.innerHTML = `<tr><td colspan="6" class="hint">${auditEvents.length ? "无匹配记录" : "暂无日志"}</td></tr>`;
    return;
  }
  for (const e of rows) {
    const tr = document.createElement("tr");
    const cells = [
      fmtTime(e.ts),
      e.name,
      ACTION_LABEL[e.action] || e.action,
      e.target || "",
      e.region || "",
      e.ip || "",
    ];
    for (const v of cells) {
      const td = document.createElement("td");
      td.style.fontSize = "12px";
      td.textContent = v;
      tr.append(td);
    }
    tb.append(tr);
  }
}

async function loadAudit() {
  auditEvents = await req("/api/admin/audit?limit=200");
  populateAuditFilters();
  renderAudit();
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

/* ── 剧本审阅(全局缓存池) ── */
const SOURCE_LABEL = {
  "public-fetch": "公开抓取",
  "cookie-fetch": "Cookie代抓",
  bookmarklet: "书签导入",
  upload: "文件导入",
};

let scriptRows = [];

let tagVocab = null;

async function loadScripts() {
  const [rows] = await Promise.all([req("/api/admin/scripts"), loadTagVocab(), loadTagSuggestions()]);
  scriptRows = rows;
  renderScripts();
}

async function loadTagVocab() {
  if (tagVocab) return tagVocab;
  try {
    const vocab = await req("/api/tags/vocabulary");
    if (!Array.isArray(vocab?.eras) || !Array.isArray(vocab?.genres)) return null;
    tagVocab = vocab;
  } catch {
    return null;
  }
  const fill = (select, items) => {
    for (const item of [...items, { key: "none", label: "未分类" }]) {
      const option = document.createElement("option");
      option.value = item.key;
      option.textContent = item.label;
      select.append(option);
    }
  };
  fill($("script-era"), tagVocab.eras);
  fill($("script-genre"), tagVocab.genres);
  return tagVocab;
}

function tagLabel(tags) {
  if (!tags) return "";
  if (!tagVocab) return [tags.era, ...(tags.genres ?? [])].filter(Boolean).join(" · ");
  const find = (list, key) => list.find((x) => x.key === key)?.label ?? key;
  const era = tags.subEra === "fantasy-other"
    ? find(tagVocab.subEras, tags.subEra)
    : tags.era ? find(tagVocab.eras, tags.era) + (tags.subEra ? `(${find(tagVocab.subEras, tags.subEra)})` : "") : "时代未知";
  return [era, ...(tags.genres ?? []).map((g) => find(tagVocab.genres, g))].join(" · ");
}

function tagFilterPass(script) {
  const era = $("script-era").value;
  const genre = $("script-genre").value;
  const tags = script.tags;
  if (era === "none" && tags?.era) return false;
  if (era && era !== "none" && tags?.era !== era) return false;
  if (genre === "none" && tags?.genres?.length) return false;
  if (genre && genre !== "none" && !tags?.genres?.includes(genre)) return false;
  return true;
}

async function editScriptTags(script) {
  const vocab = await loadTagVocab();
  if (!vocab) return showStatus("标签词表加载失败", true);
  const value = await openTagDialog({ vocab, title: script.title, current: script.tags, mode: "edit" });
  if (!value) return;
  try {
    const { note: _note, ...tags } = value;
    const res = await req(`/api/admin/scripts/${encodeURIComponent(script.id)}/tags`, { method: "PUT", body: tags });
    script.tags = res.tags;
    showStatus(`已保存《${script.title}》的标签`);
    renderScripts();
  } catch (err) {
    showStatus(`保存失败:${err.message}`, true);
  }
}

let tagSuggestions = [];

async function loadTagSuggestions() {
  try {
    tagSuggestions = (await req("/api/admin/tag-suggestions")).items ?? [];
  } catch (err) {
    tagSuggestions = [];
    renderTagSuggestions(`标签建议加载失败:${err.message}`);
    return;
  }
  renderTagSuggestions();
}

async function reviewTagSuggestion(item, decision, force = false) {
  const path = `/api/admin/tag-suggestions/${encodeURIComponent(item.scriptId)}/${encodeURIComponent(item.sugId)}/${decision}${force ? "?force=1" : ""}`;
  try {
    await req(path, { method: "POST" });
    showStatus(decision === "accept" ? `已采纳《${item.title ?? item.scriptId}》的标签建议` : "已驳回该建议");
  } catch (err) {
    if (err.code === "tags_changed" && !force) {
      if (confirm(`《${item.title ?? item.scriptId}》的标签在用户提交建议之后被人工改过。\n仍要用这条建议覆盖吗?`)) {
        return reviewTagSuggestion(item, decision, true);
      }
      return;
    }
    showStatus(`操作失败:${err.message}`, true);
    if (err.status !== 404) return;
  }
  await loadTagSuggestions();
  if (decision === "accept") {
    scriptRows = await req("/api/admin/scripts").catch(() => scriptRows);
    renderScripts();
  }
}

function renderTagSuggestions(error = "") {
  $("tag-sug-count").textContent = tagSuggestions.length ? `${tagSuggestions.length} 条待审` : "";
  const tbody = $("tag-sug-table").querySelector("tbody");
  tbody.textContent = "";
  if (!tagSuggestions.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 7;
    td.className = "hint";
    td.textContent = error || "暂无待审核的标签建议。";
    tr.append(td);
    tbody.append(tr);
    return;
  }
  for (const item of tagSuggestions) {
    const tr = document.createElement("tr");
    const cell = (text) => {
      const td = document.createElement("td");
      td.textContent = text;
      return td;
    };
    const tdTitle = document.createElement("td");
    if (item.deleted) tdTitle.textContent = `${item.scriptId}(已删除)`;
    else {
      const link = document.createElement("a");
      link.href = `/#${encodeURIComponent(item.scriptId)}`;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = item.title ?? item.scriptId;
      tdTitle.append(link);
    }
    const tdOps = document.createElement("td");
    const accept = document.createElement("button");
    accept.className = "mini";
    accept.textContent = "采纳";
    accept.setAttribute("aria-label", `采纳《${item.title ?? item.scriptId}》的标签建议`);
    accept.disabled = item.deleted;
    accept.onclick = () => reviewTagSuggestion(item, "accept");
    const reject = document.createElement("button");
    reject.className = "ghost mini";
    reject.textContent = "驳回";
    reject.setAttribute("aria-label", `驳回《${item.title ?? item.scriptId}》的标签建议`);
    reject.disabled = item.deleted;
    reject.onclick = () => reviewTagSuggestion(item, "reject");
    tdOps.append(accept, " ", reject);
    tr.append(
      tdTitle,
      cell(item.userName),
      cell(item.current ? tagLabel(item.current) : "未分类"),
      cell(tagLabel(item.suggested)),
      cell(item.note || "—"),
      cell(fmtTime(item.updatedAt)),
      tdOps,
    );
    tbody.append(tr);
  }
}

function renderScripts() {
  const query = $("script-search").value.trim().toLowerCase();
  const source = $("script-source").value;
  const list = scriptRows.filter((script) => (!source || script.source === source) && tagFilterPass(script) &&
    (!query || script.title.toLowerCase().includes(query) || String(script.id).toLowerCase().includes(query)));
  $("admin-script-count").textContent = `${list.length} / ${scriptRows.length} 个`;
  const tbody = $("admin-script-table").querySelector("tbody");
  tbody.textContent = "";
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="hint">${scriptRows.length ? "没有匹配的剧本，请调整搜索或筛选条件。" : "暂无剧本，用户导入后会显示在这里。"}</td></tr>`;
    return;
  }
  for (const s of list) {
    const tr = document.createElement("tr");

    const tdTitle = document.createElement("td");
    const link = document.createElement("a");
    link.href = `/#${encodeURIComponent(s.id)}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = s.title;
    tdTitle.append(link);

    const tdId = document.createElement("td");
    tdId.textContent = s.id;

    const tdDlg = document.createElement("td");
    tdDlg.textContent = `${s.dialogueCount} 句` + (s.maybeTruncated ? " ·可能不完整" : "");

    const tdAnn = document.createElement("td");
    tdAnn.innerHTML = s.hasAnnotations ? '<span class="tag-on">已标注</span>' : '<span class="muted">—</span>';
    const tdTags = document.createElement("td");
    tdTags.className = "tags-cell";
    const tagText = document.createElement("span");
    tagText.textContent = s.tags ? tagLabel(s.tags) : "未分类";
    if (!s.tags) tagText.className = "muted";
    const btnTags = document.createElement("button");
    btnTags.className = "ghost mini";
    btnTags.textContent = "编辑";
    btnTags.setAttribute("aria-label", `编辑《${s.title}》的标签`);
    btnTags.onclick = () => editScriptTags(s);
    tdTags.append(tagText, " ", btnTags);
    const tdSrc = document.createElement("td");
    tdSrc.textContent = SOURCE_LABEL[s.source] ?? s.source;

    const tdTime = document.createElement("td");
    tdTime.style.fontSize = "12px";
    tdTime.textContent = fmtTime(s.fetchedAt);

    const tdOps = document.createElement("td");
    const btnDel = document.createElement("button");
    btnDel.className = "ghost mini danger-action";
    btnDel.textContent = "删除";
    btnDel.setAttribute("aria-label", `彻底删除《${s.title}》`);
    btnDel.onclick = async () => {
      if (!confirm(`彻底删除《${s.title}》?\n会一并删除原文、标注与分析缓存,并从所有用户书架移除,不可恢复。`)) return;
      try {
        await req(`/api/admin/scripts/${encodeURIComponent(s.id)}`, { method: "DELETE" });
        showStatus(`已删除《${s.title}》`);
        loadScripts();
        loadOverview();
      } catch (err) {
        showStatus(`删除失败:${err.message}`, true);
      }
    };
    tdOps.append(btnDel);

    tr.append(tdTitle, tdId, tdDlg, tdAnn, tdTags, tdSrc, tdTime, tdOps);
    tbody.append(tr);
  }
}

async function migrateLibrary() {
  if (!confirm("把当前所有缓存剧本复制进每个用户的书架?(可重复执行,已在架的会跳过)")) return;
  try {
    const r = await req("/api/admin/migrate-library", { method: "POST" });
    showStatus(`迁移完成:${r.users} 个用户 × ${r.scripts} 个剧本,新增 ${r.added} 条书架记录`, true);
  } catch (err) {
    showStatus(`迁移失败:${err.message}`, true);
  }
}

/* ── 登录门与初始化 ── */
const loginFocusableSelector = "button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])";

function trapAdminLoginFocus(event) {
  if (event.key !== "Tab") return;
  const gate = $("login-gate");
  const controls = [...gate.querySelectorAll(loginFocusableSelector)]
    .filter((element) => element.getClientRects().length > 0);
  if (!controls.length) return;
  const first = controls[0];
  const last = controls[controls.length - 1];
  const activeInside = gate.contains(document.activeElement);
  if (event.shiftKey && (!activeInside || document.activeElement === first)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (!activeInside || document.activeElement === last)) {
    event.preventDefault();
    first.focus();
  }
}

function prepareAdminLoginGate() {
  const gate = $("login-gate");
  gate.hidden = false;
  gate.addEventListener("cancel", (event) => event.preventDefault());
  gate.addEventListener("keydown", trapAdminLoginFocus);
  if (gate.open) gate.close();
  gate.showModal();
}

function showAdminLoginGate({ focus = false } = {}) {
  const gate = $("login-gate");
  gate.hidden = false;
  if (!gate.open) gate.showModal();
  if (focus) requestAnimationFrame(() => $("login-username")?.focus());
}

function hideAdminLoginGate() {
  const gate = $("login-gate");
  if (gate.open) gate.close();
  gate.hidden = true;
}

function enterAdminAuthRequired(message = "管理员会话已失效,请重新登录") {
  setAdminSession("");
  $("panels").hidden = true;
  document.querySelectorAll(".admin-dialog[open]").forEach(closeAdminDialog);
  $("login-error").textContent = message;
  showAdminLoginGate({ focus: true });
}

const ADMIN_PANEL_LOADERS = [
  { key: "overview", label: "工作台", tabs: ["overview"], load: loadOverview },
  { key: "scripts", label: "剧本管理", tabs: ["scripts"], load: loadScripts },
  { key: "settings", label: "AI 模型与站点设置", tabs: ["presets", "settings"], load: loadSettings },
  { key: "users", label: "用户管理", tabs: ["users"], load: loadUsers },
  { key: "security", label: "登录地区", tabs: ["users"], load: loadSecurity },
  { key: "audit", label: "操作日志", tabs: ["audit"], load: loadAudit },
];

function clearPanelLoadError(definition) {
  for (const tab of definition.tabs) {
    document
      .querySelector(`.tab-panel[data-tab="${tab}"] [data-panel-error="${definition.key}"]`)
      ?.remove();
  }
}

function renderPanelLoadError(definition, error) {
  clearPanelLoadError(definition);
  for (const tab of definition.tabs) {
    const panel = document.querySelector(`.tab-panel[data-tab="${tab}"]`);
    if (!panel) continue;
    const alert = document.createElement("div");
    alert.className = "status";
    alert.dataset.panelError = definition.key;
    alert.setAttribute("role", "alert");
    alert.style.marginBottom = "14px";

    const message = document.createElement("span");
    message.textContent = `${definition.label}加载失败:${error?.message || String(error)}`;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "ghost mini";
    retry.dataset.retryPanel = definition.key;
    retry.textContent = "重试";
    retry.style.marginLeft = "8px";
    retry.onclick = () => void loadAdminPanel(definition, true);
    alert.append(message, retry);

    panel.querySelector(".page-heading").after(alert);
  }
}

async function loadAdminPanel(definition, announce = false) {
  clearPanelLoadError(definition);
  try {
    await definition.load();
    if (announce) showStatus(`${definition.label}已重新加载`);
    return true;
  } catch (error) {
    if (isAdminAuthError(error)) throw error;
    renderPanelLoadError(definition, error);
    return false;
  }
}

async function showPanels(me = null) {
  hideAdminLoginGate();
  $("panels").hidden = false;
  $("admin-who").textContent = me?.name ? `当前管理员:${me.name}` : "管理员身份信息暂不可用";
  const results = await Promise.allSettled(ADMIN_PANEL_LOADERS.map((definition) => loadAdminPanel(definition)));
  const authFailure = results.find((result) => result.status === "rejected" && isAdminAuthError(result.reason));
  if (authFailure) {
    enterAdminAuthRequired();
    return false;
  }
  const failed = ADMIN_PANEL_LOADERS.filter((_, index) => {
    const result = results[index];
    return result.status === "fulfilled" && !result.value;
  });
  if (failed.length) {
    showStatus(`部分数据加载失败:${failed.map((item) => item.label).join("、")};可在对应页面重试`, true);
  }
  return true;
}

/** 用已存管理员会话恢复 */
async function tryRestore() {
  const err = $("login-error");
  err.textContent = "";
  // 新访客没有会话:直接显示登录表单,不请求 /api/me,也不提示"会话已失效"
  if (!getAdminSession()) {
    showAdminLoginGate({ focus: true });
    return;
  }
  let me;
  try {
    me = await req("/api/me");
  } catch (e) {
    if (isAdminAuthError(e)) {
      enterAdminAuthRequired();
      return;
    }
    const detail = e instanceof TypeError
      ? "无法连接服务器,请确认服务已启动"
      : e instanceof HttpError && e.status >= 500
        ? "服务暂时不可用,请稍后再试"
        : e?.message || String(e);
    const panelsAvailable = await showPanels();
    if (panelsAvailable) showStatus(`管理员身份信息加载失败:${detail};已继续加载可用面板`, true);
    return;
  }
  if (me?.isAdmin === false) {
    enterAdminAuthRequired("该账号不是管理员");
    return;
  }
  if (me?.isAdmin !== true) {
    const panelsAvailable = await showPanels();
    if (panelsAvailable) showStatus("管理员身份信息响应异常;已继续加载可用面板", true);
    return;
  }
  await showPanels(me);
}

/** 管理员账号密码登录 → 存会话令牌 → 整页刷新(由 tryRestore 接管) */
async function doLogin() {
  const err = $("login-error");
  err.textContent = "登录中…";
  try {
    const result = await req("/api/login", {
      method: "POST",
      body: { username: $("login-username").value.trim(), password: $("login-password").value },
    });
    if (!result.isAdmin) {
      err.textContent = "该账号不是管理员";
      return;
    }
    setAdminSession(result.token);
    err.textContent = "登录成功,正在进入…";
    location.reload();
  } catch (e) {
    console.error("登录失败", e);
    err.textContent =
      e instanceof TypeError ? "无法连接服务器" : e?.message || `登录异常:${String(e)}`;
  }
}

const ADMIN_ROUTES = {
  overview: "工作台", scripts: "剧本管理", users: "用户管理",
  presets: "AI 模型", settings: "站点设置", audit: "操作日志",
};
const SUB_ROUTES = { "presets/providers": true, "presets/tuning": true, "users/security": true };
/* 旧书签里的地址:站点设置原来叫 models,登录地区原来是独立的 security 分区 */
const LEGACY_ROUTES = { models: "settings", security: "users/security" };
let activeTab;

function renderAdminRoute({ focus = false } = {}) {
  let route = location.hash.slice(1);
  if (Object.hasOwn(LEGACY_ROUTES, route)) {
    route = LEGACY_ROUTES[route];
    history.replaceState(null, "", `${location.pathname}${location.search}#${route}`);
  }
  const valid = Object.hasOwn(ADMIN_ROUTES, route) || Object.hasOwn(SUB_ROUTES, route);
  const normalized = valid ? route : "overview";
  if (!valid) history.replaceState(null, "", `${location.pathname}${location.search}#overview`);
  const [tab, sub] = normalized.split("/");
  const aiView = tab === "presets" && sub ? sub : "assignments";
  const userView = tab === "users" && sub ? sub : "list";
  const changed = activeTab !== tab;
  document.querySelectorAll(".nav-item").forEach((item) => {
    const active = item.dataset.tab === tab;
    item.classList.toggle("active", active);
    if (active) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => { panel.hidden = panel.dataset.tab !== tab; });
  const syncViews = (panelAttr, buttonAttr, view) => {
    document.querySelectorAll(`[${panelAttr}]`).forEach((panel) => {
      panel.hidden = panel.getAttribute(panelAttr) !== view;
    });
    document.querySelectorAll(`[${buttonAttr}]`).forEach((item) => {
      if (item.getAttribute(buttonAttr) === view) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    });
  };
  syncViews("data-ai-panel", "data-ai-view", aiView);
  syncViews("data-user-panel", "data-user-view", userView);
  $("btn-new-user").hidden = userView !== "list";
  $("admin-section-select").value = tab;
  document.title = `${ADMIN_ROUTES[tab]} - 爱Pia戏管理后台`;
  if (focus && changed && !$("panels").hidden) {
    document.querySelector(`.tab-panel[data-tab="${tab}"] .page-title`)?.focus({ preventScroll: true });
  }
  activeTab = tab;
  window.scrollTo(0, 0);
}

/** 点击时立即切换分区(不等异步的 hashchange);浏览器前进/后退由 popstate/hashchange 接手 */
function goToAdminRoute(route) {
  if (location.hash !== `#${route}`) history.pushState(null, "", `${location.pathname}${location.search}#${route}`);
  renderAdminRoute({ focus: true });
}

function newProvider() {
  clearProviderForm();
  openAdminDialog("provider-dialog", "vendor-name");
}

function init() {
  prepareAdminLoginGate();
  const themeBtn = $("theme-toggle");
  if (themeBtn) initThemeToggle(themeBtn, true);
  $("login-submit").onclick = doLogin;
  $("login-password").onkeydown = (e) => {
    if (e.key === "Enter") doLogin();
  };
  $("login-username").onkeydown = (e) => {
    if (e.key === "Enter") $("login-password").focus();
  };
  $("btn-admin-logout").onclick = async (e) => {
    e.preventDefault();
    if (!confirm("退出管理后台?")) return;
    await req("/api/logout", { method: "POST" }).catch(() => {});
    setAdminSession("");
    location.reload();
  };
  $("btn-refresh-sec").onclick = () => loadSecurity().catch((e) => showStatus(e.message, true));
  $("btn-refresh-audit").onclick = () => loadAudit().catch((e) => showStatus(e.message, true));
  // 行为日志:筛选与排序
  $("audit-search").oninput = renderAudit;
  $("audit-action").onchange = renderAudit;
  $("audit-user").onchange = renderAudit;
  $("audit-sort").onclick = () => {
    auditSortDir = auditSortDir === "desc" ? "asc" : "desc";
    $("audit-sort").textContent = `时间 ${auditSortDir === "desc" ? "↓" : "↑"}`;
    renderAudit();
  };
  // 账号安全:筛选与排序
  $("sec-search").oninput = renderSecurity;
  $("sec-flagged-only").onchange = renderSecurity;
  $("sec-sort").onclick = () => {
    securitySortDir = securitySortDir === "desc" ? "asc" : "desc";
    $("sec-sort").textContent = `地区数 ${securitySortDir === "desc" ? "↓" : "↑"}`;
    renderSecurity();
  };
  $("btn-refresh-scripts").onclick = () => loadScripts().catch((e) => showStatus(e.message, true));
  $("btn-migrate-lib").onclick = migrateLibrary;
  $("btn-gen-pass").onclick = () => {
    $("new-user-pass").value = randomPass();
  };
  $("btn-save-provider").onclick = saveProvider;
  $("btn-test-provider").onclick = testProviderForm;
  $("btn-clear-provider").onclick = clearProviderForm;
  $("vendor-provider").onchange = () => {
    setProbeResult("");
  };
  $("provider-dialog").addEventListener("input", () => setProbeResult(""));
  $("default-preset").onchange = () => saveDefaultPreset($("default-preset").value);
  $("btn-save-global").onclick = saveGlobal;
  $("btn-save-tuning").onclick = saveTuning;
  $("btn-delete-provider").onclick = () => {
    if (editingProvider) void removeProvider(editingProvider);
  };
  $("btn-add-user").onclick = addUser;
  $("btn-new-provider").onclick = newProvider;
  $("btn-new-user").onclick = () => {
    for (const id of ["new-user-name", "new-user-pass", "new-user-limit", "new-user-analysis-limit", "new-user-upload-limit"]) $(id).value = "";
    $("new-user-admin").checked = false;
    openAdminDialog("user-dialog", "new-user-name");
  };
  $("user-search").oninput = renderUsers;
  $("user-status").onchange = renderUsers;
  $("script-search").oninput = renderScripts;
  $("script-source").onchange = renderScripts;
  $("script-era").onchange = renderScripts;
  $("script-genre").onchange = renderScripts;
  for (const key of Object.keys(drafts)) {
    $(drafts[key].form).addEventListener("input", (event) => {
      if (event.target.classList?.contains("limit-input")) validateLimitInput(event.target);
      drafts[key].draft += 1;
      updateSaveState(key);
      if (key === "tuning") renderTuningEffective();
    });
  }
  for (const id of ["new-user-limit", "new-user-analysis-limit", "new-user-upload-limit"]) {
    $(id).addEventListener("input", () => validateLimitInput($(id)));
  }
  document.querySelectorAll(".admin-dialog").forEach((dialog) => {
    dialog.querySelectorAll("[data-close-dialog]").forEach((button) => {
      button.onclick = () => closeAdminDialog(dialog);
    });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeAdminDialog(dialog);
    });
    dialog.addEventListener("close", () => {
      if (dialog.open) return;
      const trigger = dialogTriggers.get(dialog);
      if (!$("panels").hidden && trigger?.isConnected) trigger.focus();
    });
  });
  renderQuickfill();

  // URL 保存当前分区，刷新与浏览器前进/后退均可恢复。
  document.querySelectorAll(".nav-item").forEach((item) => {
    item.onclick = () => goToAdminRoute(item.dataset.tab);
  });
  $("admin-section-select").onchange = () => goToAdminRoute($("admin-section-select").value);
  document.querySelectorAll("[data-ai-view]").forEach((item) => {
    item.onclick = () => goToAdminRoute(item.dataset.aiView === "assignments" ? "presets" : `presets/${item.dataset.aiView}`);
  });
  document.querySelectorAll("[data-user-view]").forEach((item) => {
    item.onclick = () => goToAdminRoute(item.dataset.userView === "list" ? "users" : `users/${item.dataset.userView}`);
  });
  $("panels").addEventListener("click", (event) => {
    const link = event.target.closest("[data-go]");
    if (link) goToAdminRoute(link.dataset.go);
    if (event.target.closest("[data-new-provider]")) newProvider();
  });
  window.addEventListener("hashchange", () => renderAdminRoute({ focus: true }));
  window.addEventListener("popstate", () => renderAdminRoute({ focus: true }));
  renderAdminRoute();

  // 已存管理员会话自动进入,否则停在登录门
  tryRestore();
}

init();
