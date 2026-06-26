import { initThemeToggle } from "./theme.js";

const $ = (id) => document.getElementById(id);

const ADMIN_SESSION_KEY = "pia.adminSession";
const LEGACY_ADMIN_SESSION_KEY = "pia.adminToken";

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
function showStatus(message, sticky = false) {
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
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/* ── 概览 ── */
async function loadOverview() {
  const o = await req("/api/admin/overview");
  const stats = [
    [o.scriptCount, "缓存剧本"],
    [o.annotationCount, "标注缓存"],
    [o.analysisCount, "分析缓存"],
    [o.userCount, "用户数"],
    [o.providerCount ?? 0, "AI 供应商"],
    [o.presetCount, "AI 模型"],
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
  // 各任务当前模型
  const mtb = $("overview-models").querySelector("tbody");
  mtb.textContent = "";
  for (const m of o.models ?? []) {
    const tr = document.createElement("tr");
    for (const v of [m.label, m.preset, m.model, PROVIDER_LABEL(m.provider)]) {
      const td = document.createElement("td");
      td.textContent = v;
      tr.append(td);
    }
    const tdState = document.createElement("td");
    tdState.innerHTML = m.configured
      ? '<span class="tag-on">就绪</span>'
      : '<span class="flag-danger">缺凭据</span>';
    tr.append(tdState);
    mtb.append(tr);
  }
  // 今日用量
  const tbody = $("usage-table").querySelector("tbody");
  tbody.textContent = "";
  if (o.todayUsage.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="hint">今日暂无用量</td></tr>';
  }
  const cell = (q) => (q ? `${q.used} / ${q.limit > 0 ? q.limit : "不限"}` : "0 / -");
  for (const u of o.todayUsage) {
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
  p === "anthropic" ? "Anthropic" : p === "codex" ? "Codex 订阅" : p === "openai" ? "OpenAI 兼容" : "未配置";

// 常用供应商快捷填充:点一下填好协议 + Base URL,只剩 API Key 要补
const COMMON_PROVIDERS = [
  { label: "DeepSeek", name: "DeepSeek", provider: "openai", baseUrl: "https://api.deepseek.com" },
  { label: "MiMo(小米)", name: "MiMo", provider: "openai", baseUrl: "https://api.xiaomimimo.com/v1" },
  { label: "Kimi(月之暗面)", name: "Kimi", provider: "openai", baseUrl: "https://api.moonshot.cn/v1" },
  { label: "智谱 GLM", name: "智谱 GLM", provider: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
  { label: "硅基流动", name: "硅基流动", provider: "openai", baseUrl: "https://api.siliconflow.cn/v1" },
  { label: "通义千问", name: "通义千问", provider: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { label: "OpenRouter", name: "OpenRouter", provider: "openai", baseUrl: "https://openrouter.ai/api/v1" },
  { label: "Anthropic 官方", name: "Claude", provider: "anthropic", baseUrl: "" },
  { label: "Codex 订阅", name: "Codex 订阅", provider: "codex", baseUrl: "" },
];

let settingsCache = null;

async function loadSettings() {
  const s = await req("/api/admin/settings");
  settingsCache = s;
  renderProviderGroups(s);
  renderDefaultPreset(s);
  renderAssignments(s);
  $("provider-count").textContent = `${(s.providers ?? []).length} 个供应商 · ${s.presets.length} 个模型`;
  $("s-daily").value = s.defaultDailyLimit ?? "";
  $("s-daily").placeholder = `留空 = .env(当前 ${s.envDefaults.dailyLimit === 0 ? "不限" : s.envDefaults.dailyLimit})`;
  $("s-chunk").value = s.chunkSize ?? "";
  $("s-chunk").placeholder = `留空 = .env(当前 ${s.envDefaults.chunkSize})`;
  $("s-upload-limit").value = s.uploadLimit ?? "";
  $("s-upload-limit").placeholder = `留空 = .env(当前 ${s.envDefaults.uploadLimit === 0 ? "不限" : s.envDefaults.uploadLimit})`;
  $("s-analysis-limit").value = s.analysisLimit ?? "";
  $("s-analysis-limit").placeholder = `留空 = .env(当前 ${s.envDefaults.analysisLimit === 0 ? "不限" : s.envDefaults.analysisLimit})`;
  $("s-moderate").checked = s.moderateUploads !== false;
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
  $("vendor-provider").value = cp.provider;
  syncProviderFields();
  if (!$("vendor-name").value.trim()) $("vendor-name").value = cp.name;
  if (cp.provider !== "codex") $("vendor-baseurl").value = cp.baseUrl;
  setProbeResult("");
  (cp.provider === "codex" ? $("vendor-name") : $("vendor-apikey")).focus();
}

/* 顶部供应商表单的「测试连接」结果条 */
// ok: true=绿(✓)、false=红(✗)、null=中性(Codex 这类未真正联网测试的结果)
function setProbeResult(msg, ok) {
  const el = $("provider-test-result");
  if (!el) return;
  el.textContent = msg || "";
  el.className = "probe-result" + (ok === true ? " ok" : ok === false ? " err" : "");
}

async function testProviderForm() {
  const provider = $("vendor-provider").value;
  const btn = $("btn-test-provider");
  setProbeResult("测试中…", true);
  btn.disabled = true;
  try {
    const r = await req("/api/admin/provider-probe", {
      method: "POST",
      body: {
        id: $("vendor-id").value || undefined,
        provider,
        baseUrl: $("vendor-baseurl").value.trim(),
        apiKey: $("vendor-apikey").value.trim(),
      },
    });
    if (provider === "codex") setProbeResult(r.message, null);
    else setProbeResult((r.ok ? "✓ " : "✗ ") + r.message, r.ok);
  } catch (err) {
    setProbeResult("✗ " + err.message, false);
  } finally {
    btn.disabled = false;
  }
}

function presetOptions(s, selected, emptyLabel) {
  const opts = [`<option value="">${emptyLabel}</option>`];
  for (const p of s.presets) {
    const sel = p.id === selected ? " selected" : "";
    opts.push(
      `<option value="${escapeHtml(p.id)}"${sel}>${escapeHtml(p.name)} · ${escapeHtml(p.model)} · ${escapeHtml(p.providerName)}</option>`,
    );
  }
  return opts.join("");
}

function renderDefaultPreset(s) {
  $("default-preset").innerHTML = presetOptions(s, s.defaultPreset ?? "", ".env 默认(回落服务器配置)");
}

function renderAssignments(s) {
  const tb = $("assign-table").querySelector("tbody");
  tb.textContent = "";
  if (!s.presets.length) {
    tb.innerHTML = '<tr><td colspan="2" class="hint">还没有模型,先去「AI 模型」标签添加供应商与模型。</td></tr>';
    return;
  }
  for (const t of s.tasks) {
    const tr = document.createElement("tr");
    const tdName = document.createElement("td");
    tdName.textContent = t.label;
    const tdSel = document.createElement("td");
    const sel = document.createElement("select");
    sel.innerHTML = presetOptions(s, s.assignments?.[t.key] ?? "", "跟随默认");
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
  const eff = (key) => s.assignments?.[key] ?? s.defaultPreset ?? null;
  return (s.tasks ?? []).filter((t) => eff(t.key) === presetId).map((t) => t.label);
}

/* 供应商分组:每个供应商一张卡,旗下模型嵌在卡内,卡内直接加/改模型 */
function renderProviderGroups(s) {
  const wrap = $("provider-groups");
  wrap.textContent = "";
  const providers = s.providers ?? [];
  if (!providers.length) {
    wrap.innerHTML = '<p class="vmodel-empty">还没有供应商,先在上方添加一个。</p>';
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
  badge.textContent = PROVIDER_LABEL(provider.provider);
  const host = document.createElement("span");
  host.className = "vgroup-host";
  host.textContent = provider.baseUrl || (provider.provider === "codex" ? "ChatGPT OAuth" : "官方默认");
  const key = document.createElement("span");
  key.className = "vgroup-key" + (provider.hasKey ? "" : " flag-danger");
  key.textContent = provider.hasKey ? provider.apiKeyMasked : "未配置 Key";
  title.append(name, badge, host, key);

  const ops = document.createElement("div");
  ops.className = "vgroup-ops";
  const probeLine = document.createElement("div");
  probeLine.className = "vgroup-probe";
  probeLine.hidden = true;
  const btnTest = miniGhost("测试");
  btnTest.onclick = async () => {
    probeLine.hidden = false;
    probeLine.className = "vgroup-probe";
    probeLine.textContent = "测试中…";
    try {
      const r = await req("/api/admin/provider-probe", {
        method: "POST",
        body: { id: provider.id, provider: provider.provider },
      });
      const codex = provider.provider === "codex";
      probeLine.className = "vgroup-probe" + (codex ? "" : r.ok ? " ok" : " err");
      probeLine.textContent = (codex ? "" : r.ok ? "✓ " : "✗ ") + r.message;
      if (r.models?.length) setDatalist(dl, r.models);
    } catch (err) {
      probeLine.className = "vgroup-probe err";
      probeLine.textContent = "✗ " + err.message;
    }
  };
  const btnEdit = miniGhost("编辑供应商");
  btnEdit.onclick = () => editProvider(provider);
  const btnDel = miniGhost("删除");
  btnDel.onclick = () => removeProvider(provider);
  const btnAdd = miniGhost("+ 加模型");
  btnAdd.classList.add("accent");
  btnAdd.onclick = () => form.open(null);
  ops.append(btnTest, btnEdit, btnDel, btnAdd);
  head.append(title, ops);

  // 模型列表
  const list = document.createElement("div");
  list.className = "vmodels";
  if (!models.length) {
    const empty = document.createElement("div");
    empty.className = "vmodel-empty";
    empty.textContent = "还没有模型,点右上「+ 加模型」添加。";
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
  const btnTest = miniGhost("测试");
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
  btnEdit.onclick = onEdit;
  const btnDel = miniGhost("删除");
  btnDel.onclick = () => removePreset(m);
  rowOps.append(btnTest, btnEdit, btnDel);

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
  idInput.setAttribute("list", dl.id);
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "显示名称(留空 = 用模型 ID)";
  fields.append(idInput, nameInput);

  const actions = document.createElement("div");
  actions.className = "vmodel-form-actions";
  const btnSave = document.createElement("button");
  btnSave.type = "button";
  btnSave.className = "mini";
  btnSave.textContent = "保存模型";
  const btnFetch = miniGhost("拉取模型");
  const btnCancel = miniGhost("取消");
  const status = document.createElement("span");
  status.className = "probe-result";
  actions.append(btnSave, btnFetch, btnCancel, status);

  let editingId = "";

  btnFetch.onclick = async () => {
    if (provider.provider === "codex") {
      status.className = "probe-result";
      status.textContent = "Codex 无模型列表,请手动填写";
      return;
    }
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
      loadSettings();
      loadOverview();
    } catch (err) {
      status.className = "probe-result err";
      status.textContent = err.message;
    }
  };

  el.append(heading, fields, actions);

  function open(preset) {
    editingId = preset?.id ?? "";
    idInput.value = preset?.model ?? "";
    nameInput.value = preset && preset.name !== preset.model ? preset.name : "";
    heading.textContent = preset ? `编辑模型 · ${provider.name}` : `给「${provider.name}」加模型`;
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
  $("vendor-provider").value = "openai";
  $("vendor-baseurl").value = "";
  $("vendor-apikey").value = "";
  $("vendor-apikey").placeholder = "编辑时留空 = 沿用原 Key";
  $("provider-form-title").textContent = "添加供应商";
  setProbeResult("");
  syncProviderFields();
}

function syncProviderFields() {
  const codex = $("vendor-provider").value === "codex";
  $("vendor-baseurl").disabled = codex;
  $("vendor-apikey").disabled = codex;
  $("vendor-baseurl-wrap").classList.toggle("muted", codex);
  $("vendor-apikey-wrap").classList.toggle("muted", codex);
  if (codex) {
    $("vendor-baseurl").value = "";
    $("vendor-apikey").value = "";
    if (!$("vendor-name").value.trim()) $("vendor-name").value = "Codex 订阅";
  }
}

function editProvider(p) {
  $("vendor-id").value = p.id;
  $("vendor-name").value = p.name;
  $("vendor-provider").value = p.provider;
  $("vendor-baseurl").value = p.baseUrl;
  $("vendor-apikey").value = "";
  $("vendor-apikey").placeholder = p.hasKey ? `留空 = 沿用原 Key(${p.apiKeyMasked})` : "请填写 API Key";
  syncProviderFields();
  setProbeResult("");
  $("provider-form-title").textContent = `编辑供应商:${p.name}`;
  $("vendor-name").scrollIntoView({ block: "center" });
}

async function saveProvider() {
  const name = $("vendor-name").value.trim();
  if (!name) return showStatus("请填写供应商名称");
  try {
    await req("/api/admin/providers", {
      method: "POST",
      body: {
        id: $("vendor-id").value || undefined,
        name,
        provider: $("vendor-provider").value,
        baseUrl: $("vendor-baseurl").value.trim(),
        apiKey: $("vendor-apikey").value.trim(),
      },
    });
    showStatus("供应商已保存");
    clearProviderForm();
    loadSettings();
    loadOverview();
  } catch (err) {
    showStatus(`保存失败:${err.message}`, true);
  }
}

async function removeProvider(p) {
  const suffix = p.modelCount ? `\n它下面的 ${p.modelCount} 个模型也会一起删除,用到它的任务会回落默认 / .env。` : "";
  if (!confirm(`删除供应商《${p.name}》?${suffix}`)) return;
  try {
    await req(`/api/admin/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" });
    showStatus("已删除供应商");
    loadSettings();
    loadOverview();
  } catch (err) {
    showStatus(`删除失败:${err.message}`, true);
  }
}

async function removePreset(p) {
  if (!confirm(`删除模型《${p.name}》?用到它的任务会回落默认 / .env。`)) return;
  try {
    await req(`/api/admin/presets/${encodeURIComponent(p.id)}`, { method: "DELETE" });
    showStatus("已删除");
    loadSettings();
    loadOverview();
  } catch (err) {
    showStatus(`删除失败:${err.message}`, true);
  }
}

async function saveDefaultPreset(id) {
  try {
    await req("/api/admin/default-preset", { method: "PUT", body: { id: id || null } });
    showStatus("默认模型已更新");
    loadSettings();
    loadOverview();
  } catch (err) {
    showStatus(`保存失败:${err.message}`, true);
  }
}

async function saveAssignment(task, id) {
  try {
    await req("/api/admin/assignments", { method: "PUT", body: { [task]: id || null } });
    showStatus("已更新该任务的模型");
    loadSettings();
    loadOverview();
  } catch (err) {
    showStatus(`保存失败:${err.message}`, true);
  }
}

async function saveGlobal() {
  try {
    await req("/api/admin/settings", {
      method: "PUT",
      body: {
        defaultDailyLimit: $("s-daily").value === "" ? null : Number($("s-daily").value),
        uploadLimit: $("s-upload-limit").value === "" ? null : Number($("s-upload-limit").value),
        analysisLimit: $("s-analysis-limit").value === "" ? null : Number($("s-analysis-limit").value),
        chunkSize: $("s-chunk").value === "" ? null : Number($("s-chunk").value),
        moderateUploads: $("s-moderate").checked,
      },
    });
    showStatus("全局设置已保存");
    loadSettings();
  } catch (err) {
    showStatus(`保存失败:${err.message}`, true);
  }
}

/* ── 用户管理 ── */
const randomPass = () => {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint8Array(10))].map((b) => chars[b % chars.length]).join("");
};

async function loadUsers() {
  const users = await req("/api/admin/users");
  const tbody = $("user-table").querySelector("tbody");
  tbody.textContent = "";
  if (users.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="hint">还没有用户;添加后把账号密码发给朋友</td></tr>';
    return;
  }
  for (const u of users) {
    const tr = document.createElement("tr");
    if (!u.enabled) tr.className = "disabled-row";

    const tdName = document.createElement("td");
    tdName.textContent = u.name + (u.isAdmin ? " 👑" : "");

    const tdUsed = document.createElement("td");
    tdUsed.textContent = String(u.usedToday);

    const tdLimit = document.createElement("td");
    const limitInput = document.createElement("input");
    limitInput.type = "number";
    limitInput.min = "0";
    limitInput.className = "inline-limit";
    limitInput.value = u.dailyLimit ?? "";
    limitInput.placeholder = `默认(${u.effectiveLimit === 0 ? "不限" : u.effectiveLimit})`;
    limitInput.onchange = async () => {
      await req(`/api/admin/users/${u.slug}`, {
        method: "PUT",
        body: { dailyLimit: limitInput.value === "" ? null : Number(limitInput.value) },
      });
      showStatus(`${u.name} 的每日上限已更新`);
      loadUsers();
    };
    tdLimit.append(limitInput);

    const tdState = document.createElement("td");
    tdState.textContent = u.enabled ? "启用" : "停用";

    const tdOps = document.createElement("td");
    const btnToggle = document.createElement("button");
    btnToggle.className = "ghost mini";
    btnToggle.textContent = u.enabled ? "停用" : "启用";
    btnToggle.onclick = async () => {
      await req(`/api/admin/users/${u.slug}`, { method: "PUT", body: { enabled: !u.enabled } });
      loadUsers();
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
    btnDel.className = "ghost mini";
    btnDel.textContent = "删除";
    btnDel.onclick = async () => {
      if (!confirm(`删除用户 ${u.name}?`)) return;
      await req(`/api/admin/users/${u.slug}`, { method: "DELETE" });
      loadUsers();
      loadOverview();
    };
    tdOps.append(btnToggle, btnPass, btnDel);

    tr.append(tdName, tdUsed, tdLimit, tdState, tdOps);
    tbody.append(tr);
  }
}

async function addUser() {
  const name = $("new-user-name").value.trim();
  const password = $("new-user-pass").value.trim();
  if (!name) return showStatus("请输入账号");
  if (password.length < 6) return showStatus("密码至少 6 位(可点 🎲 随机生成)");
  try {
    const user = await req("/api/admin/users", {
      method: "POST",
      body: {
        name,
        password,
        isAdmin: $("new-user-admin").checked,
        dailyLimit: $("new-user-limit").value === "" ? null : Number($("new-user-limit").value),
      },
    });
    $("new-user-name").value = "";
    $("new-user-pass").value = "";
    $("new-user-limit").value = "";
    $("new-user-admin").checked = false;
    showStatus(`已创建 ${user.name},账号:${user.name} 密码:${password}(请发给对方)`, true);
    loadUsers();
    loadOverview();
  } catch (err) {
    showStatus(`创建失败:${err.message}`, true);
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
  document
    .querySelector('.nav-item[data-tab="security"]')
    ?.classList.toggle("has-alert", securityRows.some((r) => r.flagged));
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
    actions.map((a) => `<option value="${escapeHtml(a)}">${ACTION_LABEL[a] || a}</option>`).join("");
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
  String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);

/* ── 剧本审阅(全局缓存池) ── */
const SOURCE_LABEL = {
  "public-fetch": "公开抓取",
  "cookie-fetch": "Cookie代抓",
  bookmarklet: "书签导入",
  upload: "文件导入",
};

async function loadScripts() {
  const list = await req("/api/admin/scripts");
  $("admin-script-count").textContent = `共 ${list.length} 个`;
  const tbody = $("admin-script-table").querySelector("tbody");
  tbody.textContent = "";
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="hint">暂无缓存剧本</td></tr>';
    return;
  }
  for (const s of list) {
    const tr = document.createElement("tr");

    const tdTitle = document.createElement("td");
    const link = document.createElement("a");
    link.href = `/#${encodeURIComponent(s.id)}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = (s.hasAnnotations ? "✨ " : "") + s.title;
    tdTitle.append(link);

    const tdId = document.createElement("td");
    tdId.textContent = s.id;

    const tdDlg = document.createElement("td");
    tdDlg.textContent = `${s.dialogueCount} 句` + (s.maybeTruncated ? " ·可能不完整" : "");

    const tdSrc = document.createElement("td");
    tdSrc.textContent = SOURCE_LABEL[s.source] ?? s.source;

    const tdTime = document.createElement("td");
    tdTime.style.fontSize = "12px";
    tdTime.textContent = fmtTime(s.fetchedAt);

    const tdOps = document.createElement("td");
    const btnDel = document.createElement("button");
    btnDel.className = "ghost mini";
    btnDel.textContent = "彻底删除";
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

    tr.append(tdTitle, tdId, tdDlg, tdSrc, tdTime, tdOps);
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
async function showPanels() {
  $("login-gate").hidden = true;
  $("panels").hidden = false;
  // 明示当前后台会话属于哪个账号,避免与阅读器登录的账号混淆
  req("/api/me")
    .then((me) => ($("admin-who").textContent = `当前管理员:${me.name}`))
    .catch(() => {});
  await Promise.all([
    loadOverview(),
    loadScripts(),
    loadSettings(),
    loadUsers(),
    loadSecurity(),
    loadAudit(),
  ]);
}

/** 用已存管理员会话恢复 */
async function tryRestore() {
  const err = $("login-error");
  err.textContent = "";
  try {
    await req("/api/admin/overview");
    await showPanels();
  } catch (e) {
    if (e instanceof TypeError) err.textContent = "无法连接服务器,请确认服务已启动";
    $("login-gate").hidden = false;
    $("panels").hidden = true;
  }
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

function init() {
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
    syncProviderFields();
    setProbeResult("");
  };
  $("default-preset").onchange = () => saveDefaultPreset($("default-preset").value);
  $("btn-save-global").onclick = saveGlobal;
  $("btn-add-user").onclick = addUser;
  renderQuickfill();
  syncProviderFields();

  // 标签页切换
  const navItems = document.querySelectorAll(".nav-item");
  const tabPanels = document.querySelectorAll(".tab-panel");
  navItems.forEach((item) => {
    item.onclick = () => {
      const tab = item.dataset.tab;
      navItems.forEach((x) => x.classList.toggle("active", x === item));
      tabPanels.forEach((p) => (p.hidden = p.dataset.tab !== tab));
      window.scrollTo(0, 0);
    };
  });

  // 已存管理员会话自动进入,否则停在登录门
  tryRestore();
}

init();
