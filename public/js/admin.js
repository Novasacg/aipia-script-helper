import { combineSignals, timeoutSignal } from "./request-signal.js?v=1";
import { isSessionStorageKey, logoutAllSessions, getAdminToken, getStoredAdminSessionOnly, setAdminToken, setReaderToken } from "./session.js?v=4";
import { HttpError, readJsonResponse } from "./http.js?v=2";
import { initThemeToggle } from "./theme.js?v=7";
import { askConfirm, closeModal, trapFocus } from "./dialog.js?v=6";
import { changedFields, createAdminUi, escapeHtml, formatLimit, formatLimitValue, parseLimitText, validateLimitInput } from "./admin-ui.js?v=6";
import { createAdminScripts } from "./admin-scripts.js?v=8";
import { createAdminTts } from "./admin-tts.js?v=8";
import { createAdminUsers } from "./admin-users.js?v=6";

const $ = (id) => document.getElementById(id);

function isAdminAuthError(error) {
  return error instanceof HttpError && (error.status === 401 || error.status === 403);
}

const emptyWorkbench = $("admin-workbench").cloneNode(true);
let session = new AbortController();
let activeToken = "";
let restoringToken = "";
let restoreSeq = 0;

function revokeSession(token) {
  if (token) void fetch("/api/logout", {
    method: "POST", headers: { authorization: `Bearer ${token}` }, keepalive: true,
  }).catch(() => {});
}

// 工作台的 DOM、缓存和事件监听都属于一次登录，旧请求只能接触已卸载的控件。
function resetWorkbench() {
  activeToken = restoringToken = "";
  restoreSeq++;
  session.abort();
  session = new AbortController();
  for (const dialog of document.querySelectorAll("dialog[open]:not(#login-gate)")) closeModal(dialog);
  $("admin-workbench").replaceWith(emptyWorkbench.cloneNode(true));
  $("login-password").value = "";
  $("login-gate").querySelector("form").inert = false;
}

function enterAdminAuthRequired(message = "管理员会话已失效,请重新登录", { clearReader = false } = {}) {
  setAdminToken("");
  if (clearReader) setReaderToken("");
  resetWorkbench();
  $("login-error").setAttribute("role", "alert");
  $("login-error").classList.remove("is-pending");
  $("login-error").textContent = message;
  showAdminLoginGate({ focus: true });
}

async function request(path, opts = {}, signal = session.signal) {
  if (opts.signal) signal = combineSignals(signal, opts.signal);
  signal.throwIfAborted();
  const token = getAdminToken();
  const fromReader = !getStoredAdminSessionOnly();
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, {
    method: opts.method ?? "GET", signal, headers, body: JSON.stringify(opts.body),
  });
  const data = opts.audio && res.ok ? await res.blob() : await readJsonResponse(res);
  signal.throwIfAborted();
  if (!res.ok) {
    const error = new HttpError(res.status, data.error || data.message || `HTTP ${res.status}`, data.code || "");
    if (isAdminAuthError(error) && path !== "/api/login" && getAdminToken() === token) {
      enterAdminAuthRequired(undefined, { clearReader: fromReader });
    }
    throw error;
  }
  return data;
}

function prepareAdminLoginGate() {
  const gate = $("login-gate");
  gate.addEventListener("cancel", (event) => event.preventDefault());
  gate.addEventListener("keydown", (event) => trapFocus(gate, event));
}

function showAdminLoginGate({ focus = false } = {}) {
  const gate = $("login-gate");
  gate.hidden = false;
  if (!gate.open) gate.showModal();
  if (focus) $("login-username").focus();
}

function hideAdminLoginGate() {
  const gate = $("login-gate");
  if (gate.open) gate.close();
  gate.hidden = true;
}

async function tryRestore() {
  $("login-error").textContent = "";
  const seq = ++restoreSeq;
  const token = getAdminToken();
  restoringToken = token;
  if (!token) return showAdminLoginGate({ focus: true });
  const { signal } = session;
  $("login-gate").querySelector("form").inert = true;
  let me;
  let warning;
  try {
    me = await request("/api/me", {}, signal);
    if (seq !== restoreSeq || token !== getAdminToken()) return;
    if (me?.isAdmin === false) return enterAdminAuthRequired("该账号不是管理员");
    if (me?.isAdmin !== true) warning = "管理员身份信息响应异常;已继续加载可用面板";
  } catch (error) {
    if (signal.aborted || isAdminAuthError(error)) return;
    const detail = error instanceof TypeError ? "无法连接服务器,请确认服务已启动"
      : error.status >= 500 ? "服务暂时不可用,请稍后再试" : error.message;
    warning = `管理员身份信息加载失败:${detail};已继续加载可用面板`;
  }
  if (signal.aborted || seq !== restoreSeq || token !== getAdminToken()) return;
  restoringToken = "";
  activeToken = token;
  hideAdminLoginGate();
  await mountWorkbench($("admin-workbench"), me, signal, warning);
}

let loginBusy = false;
async function doLogin() {
  // 连点或回车连按只发一次:每次成功登录服务端都会建一个 90 天的会话
  if (loginBusy) return;
  const err = $("login-error");
  const name = $("login-username").value.trim();
  const pass = $("login-password").value;
  if (!name && !pass) {
    err.setAttribute("role", "alert");
    err.textContent = "请输入账号和密码";
    $("login-username").focus();
    return;
  }
  if (!name) {
    err.setAttribute("role", "alert");
    err.textContent = "请输入账号";
    $("login-username").focus();
    return;
  }
  if (!pass) {
    err.setAttribute("role", "alert");
    err.textContent = "请输入密码";
    $("login-password").focus();
    return;
  }
  loginBusy = true;
  const submit = $("login-submit");
  submit.disabled = true;
  err.setAttribute("role", "status");
  err.classList.add("is-pending");
  err.textContent = "登录中…";
  try {
    const result = await request("/api/login", {
      method: "POST",
      body: { username: name, password: pass },
      signal: timeoutSignal(20_000),
    });
    if (!result.isAdmin) {
      // 这个会话后台用不上:当场注销,不在服务端留一个没人用的 90 天令牌
      revokeSession(result.token);
      err.setAttribute("role", "alert");
      err.textContent = "该账号不是管理员";
      return;
    }
    resetWorkbench();
    setAdminToken(result.token);
  } catch (e) {
    err.setAttribute("role", "alert");
    err.textContent = e?.name === "TimeoutError" ? "登录请求超时，请检查网络后重试"
      : e instanceof TypeError ? "无法连接服务器" : e.message;
    return;
  } finally {
    err.classList.remove("is-pending");
    loginBusy = false;
    submit.disabled = false;
  }
  await tryRestore();
}

async function mountWorkbench(root, me, signal, warning) {
  const ui = createAdminUi(root, signal);
  const { $, handle, showStatus, openAdminDialog, closeAdminDialog, currentDialogSession, ownsDialog, setDialogBusy } = ui;
  let settingsLoaded = false;
  let siteEffectiveLimits = null;
  let lastQuickfillName = "";
  /* 站点设置与标注参数是两份独立草稿:各自保存,互不覆盖;刷新数据时不冲掉未保存的修改 */
  const drafts = {
    global: { form: "global-settings", state: "global-save-state", clean: "所有设置已保存" },
    tuning: { form: "tuning-settings", state: "tuning-save-state", clean: "所有参数已保存" },
    tts: { form: "tts-settings", state: "tts-save-state", clean: "示范朗读设置已保存" },
  };
  drafts.global.read = globalFields;
  drafts.tuning.read = tuningFields;
  const isDirty = (key) => Object.keys(changedFields(drafts[key])).length > 0;
  function updateSaveState(key) {
    const { state, clean } = drafts[key];
    const dirty = isDirty(key);
    $(state).textContent = dirty ? "有未保存的修改" : clean;
    $(state).classList.toggle("is-dirty", dirty);
  }
  function setDraftFormsReady(ready) {
    for (const draft of Object.values(drafts)) {
      const form = $(draft.form);
      form.inert = !ready;
      form.setAttribute("aria-busy", String(!ready));
      form.querySelectorAll("input, select, textarea").forEach((control) => { control.disabled = !ready; });
    }
    for (const id of ["btn-save-global", "btn-save-tuning", "btn-save-tts"]) {
      const btn = $(id);
      if (btn) btn.disabled = !ready;
    }
  }

  const req = (path, options) => request(path, options, signal);
  async function mutate(path, options, affected = []) {
    const result = await req(path, options);
    for (const key of ["overview", "audit", ...affected]) {
      refreshPanel(key)?.catch((error) => showStatus(`操作已完成，但面板刷新失败，${error.message}`, true));
    }
    return result;
  }

  const { loadUsers, loadAudit, loadSecurity } = createAdminUsers({
    ui, req, mutate, me, signal, defaultLimit: (field) => siteEffectiveLimits?.[field],
    refreshUsers: () => refreshPanel("users"),
  });
  const { loadScripts } = createAdminScripts({ ui, req, mutate, signal, isAdminAuthError });
  const { renderTts, stopVoiceAudio, ensureTtsVoices } = createAdminTts({
    $, req, mutate, handle, showStatus, drafts, updateSaveState, isDirty, signal, settingsReady: () => settingsLoaded,
    refreshSettings: () => refreshPanel("settings"),
  });

  /* ── 概览 ── */
  async function loadOverview() {
    const o = await req("/api/admin/overview");
    const totals = (o.todayUsage ?? []).reduce((total, user) => {
      total[0] += user.annotate?.used ?? 0;
      total[1] += user.analyze?.used ?? 0;
      total[2] += user.upload?.used ?? 0;
      total[3] += user.tts?.used ?? 0;
      return total;
    }, [0, 0, 0, 0]);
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
    const health = $("overview-health");
    health.hidden = !missing.length;
    health.classList.toggle("is-warning", missing.length > 0);
    $("overview-health-title").textContent = `${missing.length} 个任务还没有可用的 API Key`;
    $("overview-health-desc").textContent = missing.map((model) => model.label).join("、") + " 暂时无法使用,请先配置供应商与模型。";
    const ttsSummary = o.ttsActive || totals[3] > 0 ? ` · 朗读 ${totals[3]} 句` : "";
    $("overview-usage-summary").textContent = `今日共标注 ${totals[0]} 次 · 分析 ${totals[1]} 次 · 导入 ${totals[2]} 次${ttsSummary}`;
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
    const active = (o.todayUsage ?? []).filter((u) => (u.annotate?.used ?? 0) + (u.analyze?.used ?? 0) + (u.upload?.used ?? 0) + (u.tts?.used ?? 0) > 0);
    if (active.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="hint">今天还没有人使用</td></tr>';
    }
    const cell = (q) => (q ? `${q.used} / ${q.limit > 0 ? q.limit : "不限"}` : "0 / -");
    for (const u of active) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td></td><td></td><td></td><td></td><td></td>`;
      tr.children[0].textContent = u.name + (u.enabled ? "" : "(已停用)");
      tr.children[1].textContent = cell(u.annotate);
      tr.children[2].textContent = cell(u.analyze);
      tr.children[3].textContent = cell(u.upload);
      tr.children[4].textContent = u.tts ? cell(u.tts) : "—";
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
    const revision = assignmentSaveRevision;
    const s = await req("/api/admin/settings");
    renderProviderGroups(s);
    if (revision === assignmentSaveRevision && revision === assignmentWrittenRevision) {
      renderDefaultPreset(s);
      renderAssignments(s);
    }
    $("provider-count").textContent = `${(s.providers ?? []).length} 个供应商 · ${s.presets.length} 个模型`;
    if (!includeGlobal && settingsLoaded) return;
    envDefaults = s.envDefaults;
    siteEffectiveLimits = {
      dailyLimit: s.defaultDailyLimit ?? s.envDefaults.dailyLimit,
      analysisLimit: s.analysisLimit ?? s.envDefaults.analysisLimit,
      uploadLimit: s.uploadLimit ?? s.envDefaults.uploadLimit,
    };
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
      drafts.global.baseline = drafts.global.read();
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
      $("s-curve").checked = s.annotationCurve === true;
      drafts.tuning.baseline = drafts.tuning.read();
      updateSaveState("tuning");
    }
    renderTuningEffective();
    if (s.tts) renderTts(s.tts);
    if (!settingsLoaded) setDraftFormsReady(true);
    settingsLoaded = true;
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

  function updateBaseUrlPlaceholder() {
    const protocol = $("vendor-provider").value;
    const input = $("vendor-baseurl");
    if (!input) return;
    input.placeholder = protocol === "anthropic"
      ? "留空使用官方地址 https://api.anthropic.com"
      : protocol === "openai-gemini"
        ? "如 https://generativelanguage.googleapis.com/v1beta"
        : protocol === "openai-responses"
          ? "如 https://api.openai.com/v1"
          : "如 https://api.deepseek.com/v1";
  }

  function applyQuickfill(cp) {
    $("vendor-provider").value = protocolValue(cp.provider, cp.openaiFormat);
    const currentName = $("vendor-name").value.trim();
    if (!currentName || currentName === lastQuickfillName) {
      $("vendor-name").value = cp.name;
      lastQuickfillName = cp.name;
    }
    $("vendor-baseurl").value = cp.baseUrl;
    syncProviderKey();
    updateBaseUrlPlaceholder();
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

  // 与服务端 normalizeProviderUrl 一致，默认端口、大小写、路径不改变来源。
  function providerTarget({ provider, openaiFormat, baseUrl }) {
    const fallback = provider === "anthropic" ? "https://api.anthropic.com" :
      openaiFormat === "gemini" ? "https://generativelanguage.googleapis.com" : "";
    const target = baseUrl.trim() || fallback;
    try {
      const url = new URL(target);
      if (!/^https?:\/\//i.test(target) || url.username || url.password) return null;
      return JSON.stringify([provider, openaiFormat, url.origin]);
    } catch {
      return null;
    }
  }

  let keyTarget = null;
  function syncProviderKey() {
    const input = $("vendor-apikey");
    const target = providerTarget({ ...parseProtocolValue($("vendor-provider").value), baseUrl: $("vendor-baseurl").value });
    // 已经输入的明文同样不能跟随快捷模板发往别的来源。
    if (keyTarget && keyTarget !== target) input.value = "";
    keyTarget = target;
    const reuse = editingProvider?.hasKey && target && target === editingProvider.originalTarget;
    const note = reuse ? `留空 = 沿用原 Key(${editingProvider.apiKeyMasked})`
      : editingProvider?.hasKey ? "协议、格式或地址来源已改变，请重新填写 API Key" : "请填写 API Key";
    input.placeholder = note;
    $("vendor-key-hint").textContent = note;
    input.required = !reuse;
    input.setCustomValidity(!reuse && !input.value.trim() ? note : "");
    return input;
  }

  async function testProviderForm() {
    if (!syncProviderKey().reportValidity()) return;
    const session = currentDialogSession("provider-dialog");
    const signature = () => ["vendor-id", "vendor-provider", "vendor-baseurl", "vendor-apikey"].map((id) => $(id).value).join("\n");
    const tested = signature();
    const { provider, openaiFormat } = parseProtocolValue($("vendor-provider").value);
    const btn = $("btn-test-provider");
    setProbeResult("测试中…", null);
    btn.disabled = true;
    try {
      const r = await req("/api/admin/provider-probe", {
        method: "POST",
        body: {
          id: $("vendor-id").value || undefined,
          provider,
          openaiFormat,
          baseUrl: $("vendor-baseurl").value.trim(),
          explicitBaseUrl: true,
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
    const opts = [`<option value="">${escapeHtml(emptyLabel)}</option>`];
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
      sel.onchange = handle(() => saveAssignment(t.key, sel.value));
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
  const providerCards = new Map();
  function renderProviderGroups(s) {
    const wrap = $("provider-groups");
    const providers = s.providers ?? [];
    const ids = new Set(providers.map((p) => p.id));
    for (const [id, card] of providerCards) {
      if (ids.has(id)) continue;
      card.el.remove();
      providerCards.delete(id);
    }
    if (!providers.length) {
      wrap.innerHTML = '<div class="admin-empty"><strong>连接第一个 AI 供应商</strong><p>保存接口与密钥，添加可用模型，再回到「任务分配」选择它。</p><button class="ghost" data-new-provider>添加供应商</button></div>';
      return;
    }
    wrap.querySelector(".admin-empty")?.remove();
    providers.forEach((p, index) => {
      const models = s.presets.filter((m) => m.providerId === p.id);
      const signature = JSON.stringify([p, models.map((m) => [m, m.id === s.defaultPreset, usedByLabels(s, m.id)])]);
      let card = providerCards.get(p.id);
      if (!card || card.signature !== signature) {
        const next = buildProviderCard(s, p, models, card?.form);
        card?.el.replaceWith(next.el);
        card = { ...next, signature };
        providerCards.set(p.id, card);
      }
      if (wrap.children[index] !== card.el) wrap.insertBefore(card.el, wrap.children[index] ?? null);
    });
  }

  function buildProviderCard(s, provider, models, previousForm) {
    const card = document.createElement("div");
    card.className = "vgroup";

    // 共享 datalist(拉取模型后填进去,本卡的「加模型」输入框可下拉选)
    const dl = previousForm?.dl ?? document.createElement("datalist");
    dl.id = `dl-${provider.id}`;
    const form = previousForm && !previousForm.el.hidden ? previousForm : buildModelForm(provider, dl);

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
    probeLine.setAttribute("role", "status");
    probeLine.hidden = true;
    const btnTest = miniGhost("测试连接");
    btnTest.setAttribute("aria-label", `测试「${provider.name}」的连接`);
    btnTest.onclick = handle(async () => {
      if (btnTest.disabled) return;
      btnTest.disabled = true;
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
      } finally {
        btnTest.disabled = false;
      }
    });
    const btnEdit = miniGhost("编辑");
    btnEdit.setAttribute("aria-label", `编辑供应商 ${provider.name}`);
    btnEdit.title = "修改名称、地址、密钥,或删除此供应商";
    btnEdit.onclick = () => editProvider(provider);
    const btnAdd = miniGhost("+ 添加模型");
    btnAdd.setAttribute("aria-label", `为 ${provider.name} 添加模型`);
    btnAdd.classList.add("accent");
    btnAdd.onclick = () => form.open(null, btnAdd);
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
      for (const m of models) list.append(buildModelRow(s, m, (trigger) => form.open(m, trigger)));
    }

    card.append(head, probeLine, list, dl, form.el);
    return { el: card, form };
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
    if (m.codexUltrafast) {
      const tier = document.createElement("span");
      tier.className = "vmodel-id";
      tier.textContent = "Ultrafast";
      tags.append(tier);
    }
    if (m.id === s.defaultPreset) {
      const star = document.createElement("span");
      star.className = "default-star";
      star.textContent = "★ 默认";
      tags.append(star);
    } else {
      const setDef = miniGhost("设为默认");
      setDef.classList.add("set-default-btn");
      setDef.setAttribute("aria-label", `设为默认模型 ${m.name}`);
      setDef.onclick = handle(() => saveDefaultPreset(m.id));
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
    probeLine.setAttribute("role", "status");
    probeLine.hidden = true;
    const btnTest = miniGhost("试调用");
    btnTest.setAttribute("aria-label", `试调用模型 ${m.name}`);
    btnTest.title = "向该模型发一次极小的请求,确认真的能用";
    btnTest.onclick = handle(async () => {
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
    });
    const btnEdit = miniGhost("编辑");
    btnEdit.title = "修改或删除此模型";
    btnEdit.setAttribute("aria-label", `编辑模型 ${m.name}`);
    btnEdit.onclick = () => onEdit(btnEdit);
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

    const tierField = document.createElement("div");
    const tierLabel = document.createElement("label");
    tierLabel.className = "switch-line";
    const ultrafast = document.createElement("input");
    ultrafast.type = "checkbox";
    tierLabel.append(ultrafast, "请求 Ultrafast 超高速档（按中转定价）");
    tierField.append(tierLabel);
    function updateTierVisibility() {
      tierField.hidden = provider.provider !== "openai" || provider.openaiFormat === "gemini" ||
        !/(?:^|[/:_-])(?:gpt|codex)(?:$|[/:_.-])/i.test(idInput.value.trim());
    }
    idInput.addEventListener("input", updateTierVisibility);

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
    status.setAttribute("role", "status");
    actions.append(btnSave, btnFetch, btnCancel, status, btnDelete);

    let editingId = "";
    let editingPreset = null;
    let savingModel = false;
    let openTrigger = null;
    let baseline = "";
    const snapshot = () => JSON.stringify([idInput.value, nameInput.value, ultrafast.checked]);
    const dirty = () => !el.hidden && snapshot() !== baseline;
    const closeForm = ({ restoreFocus = false } = {}) => {
      el.hidden = true;
      if (restoreFocus && openTrigger?.isConnected) openTrigger.focus({ preventScroll: true });
    };
    btnDelete.onclick = handle(async () => {
      if (editingPreset && await removePreset(editingPreset)) closeForm();
    });

    btnFetch.onclick = handle(async () => {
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
    });

    btnCancel.onclick = () => closeForm({ restoreFocus: true });

    const submitModel = async () => {
      if (savingModel) return;
      const model = idInput.value.trim();
      const name = nameInput.value.trim() || model;
      if (!model) {
        status.className = "probe-result err";
        status.textContent = "请填写模型 ID";
        idInput.focus();
        return;
      }
      const submitted = snapshot();
      savingModel = true;
      btnSave.disabled = true;
      btnSave.textContent = "保存中…";
      try {
        await mutate("/api/admin/presets", {
          method: "POST",
          body: { id: editingId || undefined, providerId: provider.id, model, name, codexUltrafast: !tierField.hidden && ultrafast.checked },
        });
        if (submitted === snapshot()) closeForm();
        await refreshModels("模型已保存");
      } catch (err) {
        status.className = "probe-result err";
        status.textContent = err.message;
      } finally {
        savingModel = false;
        btnSave.disabled = false;
        btnSave.textContent = "保存模型";
      }
    };
    btnSave.onclick = handle(submitModel);

    el.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeForm({ restoreFocus: true });
      } else if (event.key === "Enter" && (event.target === idInput || event.target === nameInput)) {
        event.preventDefault();
        handle(submitModel)();
      }
    });

    el.append(heading, fields, tierField, actions);

    function open(preset, trigger = null) {
      if (dirty() || savingModel) {
        showStatus("请先保存或取消当前模型的修改", true);
        idInput.focus();
        return;
      }
      editingId = preset?.id ?? "";
      editingPreset = preset ?? null;
      openTrigger = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      btnDelete.hidden = !preset;
      idInput.value = preset?.model ?? "";
      ultrafast.checked = preset?.codexUltrafast === true;
      updateTierVisibility();
      nameInput.value = preset && preset.name !== preset.model ? preset.name : "";
      heading.textContent = preset ? `编辑模型 · ${provider.name}` : `给「${provider.name}」添加模型`;
      status.textContent = "";
      status.className = "probe-result";
      baseline = snapshot();
      el.hidden = false;
      el.scrollIntoView({ block: "nearest" });
      idInput.focus();
    }

    return { el, open, dl, dirty };
  }

  function clearProviderForm() {
    $("vendor-id").value = "";
    $("vendor-name").value = "";
    $("vendor-provider").value = "openai-chat";
    $("vendor-baseurl").value = "";
    $("vendor-apikey").value = "";
    $("provider-form-title").textContent = "添加供应商";
    $("btn-delete-provider").hidden = true;
    editingProvider = null;
    syncProviderKey();
    lastQuickfillName = "";
    updateBaseUrlPlaceholder();
    setProbeResult("");
  }

  let editingProvider = null;

  function editProvider(p) {
    $("vendor-id").value = p.id;
    $("vendor-name").value = p.name;
    $("vendor-provider").value = protocolValue(p.provider, p.openaiFormat);
    $("vendor-baseurl").value = p.baseUrl;
    $("vendor-apikey").value = "";
    lastQuickfillName = "";
    updateBaseUrlPlaceholder();
    setProbeResult("");
    $("provider-form-title").textContent = `编辑供应商:${p.name}`;
    editingProvider = { ...p, originalTarget: providerTarget(p) };
    syncProviderKey();
    $("btn-delete-provider").hidden = false;
    openAdminDialog("provider-dialog", "vendor-name");
  }

  async function saveProvider() {
    if (!syncProviderKey().reportValidity()) return;
    const session = currentDialogSession("provider-dialog");
    const name = $("vendor-name").value.trim();
    if (!name) return showStatus("请填写供应商名称", true, { dialog: session.dialog });
    const protocol = parseProtocolValue($("vendor-provider").value);
    setDialogBusy(session.dialog, true);
    try {
      await mutate("/api/admin/providers", {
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
      await refreshModels("供应商已保存");
    } catch (err) {
      showStatus(`保存失败:${err.message}`, true, { dialog: ownsDialog(session) ? session.dialog : null });
    } finally {
      if (ownsDialog(session)) setDialogBusy(session.dialog, false);
    }
  }

  async function removeProvider(p) {
    const session = currentDialogSession("provider-dialog");
    const { dialog } = session;
    const body = p.modelCount ? `它下面的 ${p.modelCount} 个模型也会删除，相应任务将使用默认模型。` : "删除后无法恢复该供应商。";
    if (!await askConfirm({ title: `删除供应商《${p.name}》`, body, confirmLabel: "删除供应商", danger: true })) return;
    if (!ownsDialog(session)) return;
    setDialogBusy(dialog, true);
    try {
      await mutate(`/api/admin/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" });
      if (ownsDialog(session)) {
        closeAdminDialog(dialog);
        clearProviderForm();
      }
      await refreshModels("已删除供应商");
    } catch (err) {
      showStatus(`删除失败:${err.message}`, true, { dialog: ownsDialog(session) ? dialog : null });
    } finally {
      if (ownsDialog(session)) setDialogBusy(dialog, false);
    }
  }

  async function removePreset(p) {
    if (!await askConfirm({ title: `删除模型《${p.name}》`, body: "使用该模型的任务将改用默认模型。", confirmLabel: "删除模型", danger: true })) return;
    try {
      await mutate(`/api/admin/presets/${encodeURIComponent(p.id)}`, { method: "DELETE" });
      await refreshModels("模型已删除");
      return true;
    } catch (err) {
      showStatus(`删除失败:${err.message}`, true);
    }
  }

  async function refreshModels(message, revision) {
    let loaded;
    try {
      loaded = await refreshPanel("settings", { includeGlobal: false });
    } catch {
      loaded = false;
    }
    if (revision !== undefined && revision !== assignmentSaveRevision) return;
    showStatus(loaded === false ? `${message}，但列表刷新失败，请重试` : message, loaded === false);
  }

  let assignmentSaveTail = Promise.resolve();
  let assignmentSaveRevision = 0;
  let assignmentWrittenRevision = 0;

  function saveDefaultPreset(id) {
    return saveAssignment(null, id);
  }

  function saveAssignment(task, id) {
    const revision = ++assignmentSaveRevision;
    const path = task ? "/api/admin/assignments" : "/api/admin/default-preset";
    const body = task ? { [task]: id || null } : { id: id || null };
    assignmentSaveTail = assignmentSaveTail.then(async () => {
      let message = task ? "任务模型分配已保存" : "默认模型已更新";
      try {
        await mutate(path, { method: "PUT", body });
      } catch (err) {
        message = `保存失败，${err.message}`;
      }
      assignmentWrittenRevision = revision;
      if (revision === assignmentSaveRevision) await refreshModels(message, revision);
    });
    return assignmentSaveTail;
  }

  async function saveDraft(key, button, successText) {
    if (!settingsLoaded) return;
    const form = $(drafts[key].form);
    form.querySelectorAll(".limit-input").forEach(validateLimitInput);
    const invalid = [...form.querySelectorAll("input")].find((input) => !input.checkValidity());
    if (invalid) {
      invalid.reportValidity();
      return;
    }
    const body = changedFields(drafts[key]);
    if (!Object.keys(body).length) return updateSaveState(key);
    $(button).disabled = true;
    try {
      await mutate("/api/admin/settings", { method: "PUT", body }, key === "global" ? ["users"] : []);
      showStatus(successText);
      Object.assign(drafts[key].baseline, body);
      updateSaveState(key);
      if (await refreshPanel("settings") === false) showStatus(`${successText}，但设置刷新失败，请重试`, true);
    } catch (err) {
      showStatus(`保存失败:${err.message}`, true);
    } finally {
      $(button).disabled = !settingsLoaded;
    }
  }

  const intOrNull = (id) => ($(id).value === "" ? null : Number($(id).value));

  function globalFields() {
    return {
      defaultDailyLimit: parseLimitText($("s-daily").value),
      uploadLimit: parseLimitText($("s-upload-limit").value),
      analysisLimit: parseLimitText($("s-analysis-limit").value),
      moderateUploads: $("s-moderate").checked,
      bookmarkletImportEnabled: $("s-bookmarklet-import").checked,
    };
  }

  function tuningFields() {
    return {
      chunkSize: intOrNull("s-chunk"),
      openaiReasoningEffort: $("s-reasoning").value || null,
      annotationStarterChunkSize: intOrNull("s-starter-chunk"),
      annotationFollowupChunkSize: intOrNull("s-followup-chunk"),
      annotationPrefetchConcurrency: intOrNull("s-prefetch"),
      annotationCurve: $("s-curve").checked,
    };
  }
  async function migrateLibrary() {
    if (!await askConfirm({ title: "复制现有剧本给所有用户", body: "所有缓存剧本都会加入每个用户的书架，已在架的剧本会跳过。", confirmLabel: "复制到书架" })) return;
    try {
      const r = await mutate("/api/admin/migrate-library", { method: "POST" }, ["scripts"]);
      showStatus(`迁移完成:${r.users} 个用户 × ${r.scripts} 个剧本,新增 ${r.added} 条书架记录`, true);
    } catch (err) {
      showStatus(`迁移失败:${err.message}`, true);
    }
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
      root
        .querySelector(`.tab-panel[data-tab="${tab}"] [data-panel-error="${definition.key}"]`)
        ?.remove();
    }
  }

  function renderPanelLoadError(definition, error) {
    clearPanelLoadError(definition);
    for (const tab of definition.tabs) {
      const panel = root.querySelector(`.tab-panel[data-tab="${tab}"]`);
      if (!panel) continue;
      const alert = document.createElement("div");
      alert.className = "status";
      alert.dataset.panelError = definition.key;
      alert.setAttribute("role", "alert");

      const message = document.createElement("span");
      message.textContent = `${definition.label}加载失败:${error?.message || String(error)}`;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "ghost mini";
      retry.dataset.retryPanel = definition.key;
      retry.textContent = "重试";
      retry.onclick = handle(() => loadPanel(definition.key, { force: true, announce: true }));
      alert.append(message, retry);

      panel.querySelector(".page-heading").after(alert);
    }
  }

  const panels = new Map(ADMIN_PANEL_LOADERS.map((definition) => [definition.key, {
    definition, state: "idle", pending: null,
  }]));

  function routePanels() {
    if (activeRoute === "users/security") return ["security"];
    if (activeTab === "users") return ["users", "security"];
    return [activeTab === "presets" ? "settings" : activeTab];
  }

  // 隐藏的面板等到下次进入才读。写操作与旧请求重叠时，旧请求结束后补读一次。
  function refreshPanel(key, options) {
    panels.get(key).state = "stale";
    if (routePanels().includes(key)) return loadPanel(key, { options });
  }

  async function loadPanel(key, { force = false, announce = false, options } = {}) {
    const panel = panels.get(key);
    if (signal.aborted) return false;
    if (panel.pending) return panel.pending;
    if (!force && panel.state === "loaded") {
      if (key === "settings" && activeRoute === "presets/tts") ensureTtsVoices();
      return true;
    }
    if (!force && panel.state === "error") return false;
    const { definition } = panel;
    const pending = (async () => {
      do {
        panel.state = "loading";
        clearPanelLoadError(definition);
        try {
          await definition.load(options);
        } catch (error) {
          if (signal.aborted || isAdminAuthError(error)) return false;
          panel.state = "error";
          renderPanelLoadError(definition, error);
          return false;
        }
        if (signal.aborted) return false;
        if (panel.state === "loading") panel.state = "loaded";
        options = undefined;
      } while (panel.state === "stale" && routePanels().includes(key));
      if (announce) showStatus(`${definition.label}已重新加载`);
      return panel.state === "loaded";
    })().finally(() => { panel.pending = null; });
    panel.pending = pending;
    const loaded = await pending;
    if (loaded && key === "settings" && activeRoute === "presets/tts") ensureTtsVoices();
    return loaded;
  }

  async function loadRoute() {
    await Promise.all(routePanels().map((key) => loadPanel(key)));
  }

  const ADMIN_ROUTES = {
    overview: "工作台", scripts: "剧本管理", users: "用户管理",
    presets: "AI 模型", settings: "站点设置", audit: "操作日志",
  };
  const SUB_ROUTES = { "presets/providers": true, "presets/tuning": true, "presets/tts": true, "users/security": true };
  /* 旧书签里的地址:站点设置原来叫 models,登录地区原来是独立的 security 分区 */
  const LEGACY_ROUTES = { models: "settings", security: "users/security" };
  let activeTab;
  let activeRoute = "";

  function renderAdminRoute({ focus = false } = {}) {
    let route = location.hash.slice(1);
    if (Object.hasOwn(LEGACY_ROUTES, route)) {
      route = LEGACY_ROUTES[route];
      history.replaceState(null, "", `${location.pathname}${location.search}#${route}`);
    }
    const valid = Object.hasOwn(ADMIN_ROUTES, route) || Object.hasOwn(SUB_ROUTES, route);
    const normalized = valid ? route : "overview";
    if (!valid) history.replaceState(null, "", `${location.pathname}${location.search}#overview`);
    if (activeRoute === normalized) return;
    activeRoute = normalized;
    const [tab, sub] = normalized.split("/");
    const aiView = tab === "presets" && sub ? sub : "assignments";
    const userView = tab === "users" && sub ? sub : "list";
    const changed = activeTab !== tab;
    if (normalized !== "presets/tts") stopVoiceAudio();
    root.querySelectorAll(".nav-item").forEach((item) => {
      const active = item.dataset.tab === tab;
      item.classList.toggle("active", active);
      if (active) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    });
    root.querySelectorAll(".tab-panel").forEach((panel) => { panel.hidden = panel.dataset.tab !== tab; });
    const syncViews = (panelAttr, buttonAttr, view) => {
      root.querySelectorAll(`[${panelAttr}]`).forEach((panel) => {
        panel.hidden = panel.getAttribute(panelAttr) !== view;
      });
      root.querySelectorAll(`[${buttonAttr}]`).forEach((item) => {
        if (item.getAttribute(buttonAttr) === view) item.setAttribute("aria-current", "page");
        else item.removeAttribute("aria-current");
      });
    };
    syncViews("data-ai-panel", "data-ai-view", aiView);
    syncViews("data-user-panel", "data-user-view", userView);
    $("btn-new-user").hidden = userView !== "list";
    $("admin-section-select").value = tab;
    document.title = `${ADMIN_ROUTES[tab]} - 走本记管理后台`;
    if (focus && changed && !$("panels").hidden) {
      root.querySelector(`.tab-panel[data-tab="${tab}"] .page-title`)?.focus({ preventScroll: true });
    }
    activeTab = tab;
    window.scrollTo(0, 0);
    return loadRoute();
  }

  /** 点击时立即切换分区(不等异步的 hashchange);浏览器前进/后退由 popstate/hashchange 接手 */
  function goToAdminRoute(route) {
    if (location.hash !== `#${route}`) history.pushState(null, "", `${location.pathname}${location.search}#${route}`);
    handle(() => renderAdminRoute({ focus: true }))();
  }

  function newProvider() {
    clearProviderForm();
    openAdminDialog("provider-dialog", "vendor-name");
  }

  $("panels").hidden = false;
  $("admin-who").textContent = me?.name ? `当前管理员:${me.name}` : "管理员身份信息暂不可用";
  initThemeToggle($("theme-toggle"), true, signal);
  $("btn-admin-logout").onclick = handle(async (event) => {
    event.preventDefault();
    if (!await askConfirm({ title: "退出管理后台", body: "退出后需重新登录。", confirmLabel: "退出登录" })) return;
    if (signal.aborted) return;
    resetWorkbench();
    showAdminLoginGate({ focus: true });
    await logoutAllSessions();
  });
  for (const [id, key] of [["overview", "overview"], ["sec", "security"], ["audit", "audit"], ["scripts", "scripts"]]) {
    $(`btn-refresh-${id}`).onclick = handle(() => loadPanel(key, { force: true }));
  }
  $("btn-migrate-lib").onclick = handle(migrateLibrary);
  $("btn-save-provider").onclick = handle(saveProvider);
  $("btn-test-provider").onclick = handle(testProviderForm);
  $("btn-clear-provider").onclick = handle(async () => {
    if (editingProvider && !await askConfirm({ title: "清空供应商表单", body: `放弃对《${editingProvider.name}》的修改？`, confirmLabel: "清空表单", danger: true })) return;
    clearProviderForm();
  });
  $("vendor-provider").onchange = () => {
    syncProviderKey();
    updateBaseUrlPlaceholder();
    setProbeResult("");
  };
  updateBaseUrlPlaceholder();
  $("provider-dialog").addEventListener("input", () => {
    syncProviderKey();
    setProbeResult("");
  });
  $("provider-dialog").addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && event.target.matches?.("input") && !$("btn-save-provider").disabled) {
      event.preventDefault();
      handle(saveProvider)();
    }
  });
  $("default-preset").onchange = handle(() => saveDefaultPreset($("default-preset").value));
  setDraftFormsReady(false);
  $("btn-save-global").onclick = handle(() => saveDraft("global", "btn-save-global", "站点设置已保存"));
  $("btn-save-tuning").onclick = handle(() => saveDraft("tuning", "btn-save-tuning", "标注参数已保存"));
  $("btn-delete-provider").onclick = handle(() => {
    if (editingProvider) return removeProvider(editingProvider);
  });
  $("btn-new-provider").onclick = newProvider;
  for (const key of Object.keys(drafts)) {
    $(drafts[key].form).addEventListener("input", (event) => {
      if (event.target.classList?.contains("limit-input")) validateLimitInput(event.target);
      updateSaveState(key);
      if (key === "tuning") renderTuningEffective();
    });
  }
  renderQuickfill();

  // URL 保存当前分区，刷新与浏览器前进/后退均可恢复。
  root.querySelectorAll(".nav-item").forEach((item) => {
    item.onclick = () => goToAdminRoute(item.dataset.tab);
  });
  $("admin-section-select").onchange = () => goToAdminRoute($("admin-section-select").value);
  root.querySelectorAll("[data-ai-view]").forEach((item) => {
    item.onclick = () => goToAdminRoute(item.dataset.aiView === "assignments" ? "presets" : `presets/${item.dataset.aiView}`);
  });
  root.querySelectorAll("[data-user-view]").forEach((item) => {
    item.onclick = () => goToAdminRoute(item.dataset.userView === "list" ? "users" : `users/${item.dataset.userView}`);
  });
  $("panels").addEventListener("click", (event) => {
    const link = event.target.closest("[data-go]");
    if (link) goToAdminRoute(link.dataset.go);
    if (event.target.closest("[data-new-provider]")) newProvider();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !document.querySelector("dialog[open]")) {
      ui.clearStatus();
    }
  }, { signal });
  window.addEventListener("beforeunload", (event) => {
    if (Object.keys(drafts).some(isDirty) || Array.from(providerCards.values()).some((card) => card.form.dirty())) {
      event.preventDefault();
      event.returnValue = "";
    }
  }, { signal });
  window.addEventListener("hashchange", handle(() => renderAdminRoute({ focus: true })), { signal });
  window.addEventListener("popstate", handle(() => renderAdminRoute({ focus: true })), { signal });

  if (warning) showStatus(warning, true);
  await renderAdminRoute();
}

function loginFailure(error) {
  if (error.name === "AbortError") return;
  $("login-error").textContent = error.message;
  showAdminLoginGate({ focus: true });
}

initThemeToggle($("login-theme-toggle"), true);
prepareAdminLoginGate();
$("login-gate").querySelector("form").onsubmit = (event) => {
  event.preventDefault();
  doLogin().catch(loginFailure);
};
const clearLoginError = () => {
  const err = $("login-error");
  if (!err.classList.contains("is-pending") && err.textContent) {
    err.textContent = "";
    err.removeAttribute("role");
  }
};
$("login-username").addEventListener("input", clearLoginError);
$("login-password").addEventListener("input", clearLoginError);
$("login-username").onkeydown = (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter" && !$("login-password").value) {
    event.preventDefault();
    $("login-password").focus();
  }
};
window.addEventListener("storage", (event) => {
  if (!isSessionStorageKey(event.key)) return;
  const nextToken = getAdminToken();
  if (nextToken === (activeToken || restoringToken)) return;
  resetWorkbench();
  if (nextToken) {
    hideAdminLoginGate();
    tryRestore().catch(loginFailure);
  } else {
    $("login-error").setAttribute("role", "alert");
    $("login-error").classList.remove("is-pending");
    $("login-error").textContent = "已在其他标签页退出登录，请重新登录";
    showAdminLoginGate({ focus: true });
  }
});
tryRestore().catch(loginFailure);
