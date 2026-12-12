import { askConfirm, askPassword } from "./dialog.js?v=6";
import { coalesceFrame, escapeHtml, fmtTime, formatLimit, formatLimitValue, parseLimitText, validateLimitInput } from "./admin-ui.js?v=6";

export function createAdminUsers({ ui, req, mutate, me, signal, defaultLimit, refreshUsers }) {
  const { $, root, showStatus, currentDialogSession, ownsDialog, openAdminDialog, closeAdminDialog, setDialogBusy } = ui;

  /* ── 用户管理 ── */
  const randomPass = () => {
    const chars = "abcdefghjkmnpqrstuvwxyz23456789";
    return [...crypto.getRandomValues(new Uint8Array(10))].map((b) => chars[b % chars.length]).join("");
  };
  const parseLimitInput = (el) => parseLimitText(el.value);
  const identified = () => me?.isAdmin === true && Boolean(me.slug);
  function syncIdentity() {
    $("user-identity-warning").hidden = identified();
    $("btn-new-user").disabled = !identified();
  }
  syncIdentity();
  $("retry-identity").onclick = ui.handle(async () => {
    $("retry-identity").disabled = true;
    try {
      const current = await req("/api/me");
      if (!current.slug || current.isAdmin !== true) throw new Error("无法确认当前管理员身份");
      me = current;
      $("admin-who").textContent = `当前管理员:${me.name}`;
      syncIdentity();
      renderUsers();
      showStatus("当前管理员身份已确认");
    } finally {
      $("retry-identity").disabled = false;
    }
  });
  const pendingQuotaSaves = new Map(); // `${slug}:${field}` -> raw string value in flight
  function makeUserLimitInput(user, field, effectiveField, label) {
    const key = `${user.slug}:${field}`;
    const input = document.createElement("input");
    input.type = "text";
    input.inputMode = "numeric";
    input.autocomplete = "off";
    input.className = "inline-limit limit-input";
    input.dataset.quotaKey = key;
    const pendingVal = pendingQuotaSaves.get(key);
    input.value = pendingVal !== undefined ? pendingVal : formatLimitValue(user[field]);
    input.disabled = !identified() || pendingVal !== undefined;
    // 未单独设置时,占位文字显示「默认 N」,和手填的值一眼区分
    input.placeholder = `默认 ${formatLimit(user[effectiveField])}`;
    input.title = `${label}每日上限;留空跟随站点默认,填「不限」或 0 为不限`;
    input.setAttribute("aria-label", `${user.name}的${label}每日上限`);
    input.oninput = () => validateLimitInput(input);
    input.onkeydown = (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        event.preventDefault();
        input.blur();
      }
    };
    const liveInput = () => $("user-table")?.querySelector(`input[data-quota-key="${CSS.escape(key)}"]`) ?? input;
    input.onchange = async () => {
      validateLimitInput(input);
      if (!input.reportValidity()) return;
      const nextValue = parseLimitInput(input);
      const prevValue = user[field];
      pendingQuotaSaves.set(key, input.value);
      input.disabled = true;
      try {
        await mutate(`/api/admin/users/${encodeURIComponent(user.slug)}`, {
          method: "PUT",
          body: { [field]: nextValue },
        });
        pendingQuotaSaves.delete(key);
        if (nextValue === null && defaultLimit(field) == null) {
          await refreshUsers();
          showStatus(`${user.name} 的${label}上限已更新`);
          return;
        }
        const liveUser = userRows.find((r) => r.slug === user.slug) ?? user;
        liveUser[field] = nextValue;
        const fallback = defaultLimit(field) ?? liveUser[effectiveField];
        liveUser[effectiveField] = nextValue ?? fallback;
        const current = liveInput();
        current.value = formatLimitValue(nextValue);
        current.placeholder = `默认 ${formatLimit(liveUser[effectiveField])}`;
        validateLimitInput(current);
        showStatus(`${user.name} 的${label}上限已更新`);
      } catch (err) {
        pendingQuotaSaves.delete(key);
        const current = liveInput();
        const liveUser = userRows.find((r) => r.slug === user.slug) ?? user;
        const rollbackValue = liveUser !== user ? liveUser[field] : prevValue;
        current.value = formatLimitValue(rollbackValue);
        validateLimitInput(current);
        showStatus(`更新失败:${err.message}`, true);
      } finally {
        if (!pendingQuotaSaves.has(key)) liveInput().disabled = false;
      }
    };
    return input;
  }

  let userRows = [];

  async function loadUsers() {
    userRows = (await req("/api/admin/users")).map((user) => ({ ...user, search: user.name.toLowerCase() }));
    renderUsers();
  }

  function renderUsers() {
    const query = $("user-search").value.trim().toLowerCase();
    const status = $("user-status").value;
    const users = userRows.filter((user) => (!query || user.search.includes(query)) &&
      (!status || (status === "admin" ? user.isAdmin : status === "enabled" ? user.enabled : !user.enabled)));
    $("user-count").textContent = `${users.length} / ${userRows.length} 人`;
    const tbody = $("user-table").querySelector("tbody");
    tbody.textContent = "";
    if (users.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="hint">${userRows.length ? "没有匹配的用户，请调整搜索或筛选条件。" : "还没有用户，点击「添加用户」创建账号。"}</td></tr>`;
      return;
    }
    const frag = document.createDocumentFragment();
    for (const u of users) {
      const tr = document.createElement("tr");
      if (!u.enabled) tr.className = "disabled-row";
      const isSelf = Boolean((me?.slug && u.slug === me.slug) || (me?.name && u.name === me.name));

      const tdName = document.createElement("td");
      tdName.textContent = u.name;
      if (u.isAdmin) {
        const role = document.createElement("span");
        role.className = "user-role badge";
        role.textContent = "管理员";
        tdName.append(role);
      }
      if (isSelf) {
        const selfTag = document.createElement("span");
        selfTag.className = "user-role badge";
        selfTag.textContent = "当前";
        tdName.append(selfTag);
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
      if (isSelf && u.enabled) {
        btnToggle.disabled = true;
        btnToggle.title = "不能停用当前登录的管理员账号";
      }
      btnToggle.onclick = async () => {
        if (u.enabled && !await askConfirm({ title: `停用 ${u.name}`, body: "停用后，该账号的已登录会话将立即失效。", confirmLabel: "停用账号", danger: true })) return;
        btnToggle.disabled = true;
        try {
          await mutate(`/api/admin/users/${encodeURIComponent(u.slug)}`, { method: "PUT", body: { enabled: !u.enabled } });
          showStatus(u.enabled ? `已停用 ${u.name}` : `已启用 ${u.name}`);
          await refreshUsers();
        } catch (err) {
          showStatus(`操作失败:${err.message}`, true);
          void refreshUsers();
        } finally {
          btnToggle.disabled = isSelf && u.enabled;
        }
      };
      const btnAdmin = document.createElement("button");
      btnAdmin.className = "ghost mini";
      btnAdmin.textContent = u.isAdmin ? "取消管理员" : "设为管理员";
      if (isSelf && u.isAdmin) {
        btnAdmin.disabled = true;
        btnAdmin.title = "不能取消当前登录账号的管理员权限";
      }
      btnAdmin.onclick = async () => {
        const promptText = u.isAdmin
          ? `取消 ${u.name} 的管理员权限?`
          : `将 ${u.name} 设为管理员?该账号将能访问后台并修改站点设置。`;
        if (!await askConfirm({ title: btnAdmin.textContent, body: promptText, confirmLabel: btnAdmin.textContent, danger: true })) return;
        btnAdmin.disabled = true;
        try {
          await mutate(`/api/admin/users/${encodeURIComponent(u.slug)}`, { method: "PUT", body: { isAdmin: !u.isAdmin } });
          showStatus(u.isAdmin ? `已取消 ${u.name} 的管理员权限` : `已将 ${u.name} 设为管理员`);
          await refreshUsers();
        } catch (err) {
          showStatus(`操作失败:${err.message}`, true);
          void refreshUsers();
        } finally {
          btnAdmin.disabled = isSelf && u.isAdmin;
        }
      };
      const btnPass = document.createElement("button");
      btnPass.className = "ghost mini";
      btnPass.textContent = "重置密码";
      btnPass.onclick = async () => {
        const suggested = randomPass();
        const raw = await askPassword({
          title: `重置 ${u.name} 的密码`, hint: "设置新密码（至少 6 位），旧密码与已登录会话将立即失效。",
          initialValue: suggested, generatePassword: randomPass, minLength: 6,
        });
        if (raw === null) return;
        const password = raw.trim();
        if (password.length < 6) {
          showStatus("密码至少需要 6 位", true);
          return;
        }
        btnPass.disabled = true;
        try {
          await mutate(`/api/admin/users/${encodeURIComponent(u.slug)}`, { method: "PUT", body: { password } });
          showStatus(`${u.name} 的新密码:${password}(请发给对方)`, true, { copyText: password });
        } catch (err) {
          showStatus(`重置失败:${err.message}`, true);
        } finally {
          btnPass.disabled = false;
        }
      };
      const btnDel = document.createElement("button");
      btnDel.className = "ghost mini danger-action";
      btnDel.textContent = "删除";
      if (isSelf) {
        btnDel.disabled = true;
        btnDel.title = "不能删除当前登录的管理员账号";
      }
      btnDel.onclick = async () => {
        if (!await askConfirm({ title: `删除用户 ${u.name}`, body: "删除后无法恢复该账号。", confirmLabel: "删除用户", danger: true })) return;
        btnDel.disabled = true;
        try {
          await mutate(`/api/admin/users/${encodeURIComponent(u.slug)}`, { method: "DELETE" }, ["security", "scripts"]);
          showStatus(`已删除用户 ${u.name}`);
          await refreshUsers();
        } catch (err) {
          showStatus(`删除失败:${err.message}`, true);
          void refreshUsers();
        } finally {
          btnDel.disabled = isSelf;
        }
      };
      for (const button of [btnToggle, btnAdmin, btnPass, btnDel]) {
        if (!identified()) button.disabled = true;
        button.setAttribute("aria-label", `${button.textContent} · ${u.name}`);
        tdOps.append(button);
      }

      tr.append(tdName, tdLimit, tdAnalysisLimit, tdUploadLimit, tdState, tdOps);
      frag.append(tr);
    }
    tbody.append(frag);
  }

  async function addUser() {
    const session = currentDialogSession("user-dialog");
    const name = $("new-user-name").value.trim();
    const password = $("new-user-pass").value.trim();
    if (!name) return showStatus("请输入账号", true, { dialog: session.dialog });
    if (password.length < 6) return showStatus("密码至少 6 位，可点「随机」生成", true, { dialog: session.dialog });
    for (const id of ["new-user-limit", "new-user-analysis-limit", "new-user-upload-limit"]) {
      const el = $(id);
      validateLimitInput(el);
      if (!el.reportValidity()) return;
    }
    setDialogBusy(session.dialog, true);
    try {
      const user = await mutate("/api/admin/users", {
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
      showStatus(`已创建 ${user.name},账号:${user.name} 密码:${password}(请发给对方)`, true, { dialog: null, copyText: password });
      void refreshUsers();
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
    review: "AI 率与评分",
    upload: "上传导入",
    "import-bookmarklet": "书签导入",
    "edit-tags": "编辑标签",
    "manage-user": "账号管理",
    "change-settings": "修改配置",
    studio: "有声剧制作台",
  };
  /* 账号安全:load 拉取缓存,render 按筛选/排序重绘 */
  let securityRows = [];
  let securitySortDir = "desc"; // 按登录地区数

  function renderSecurity() {
    const q = $("sec-search").value.trim().toLowerCase();
    const flaggedOnly = $("sec-flagged-only").checked;
    const rows = securityRows
      .filter((r) => (!flaggedOnly || r.flagged) && (
        !q || r.search.includes(q)
      ))
      .sort((a, b) => (securitySortDir === "desc" ? b.regionCount - a.regionCount : a.regionCount - b.regionCount));
    $("security-table").querySelector("[aria-sort]").setAttribute("aria-sort", securitySortDir === "desc" ? "descending" : "ascending");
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
        .map((x) => `${escapeHtml(x.region)}(${escapeHtml(x.lastIp)} · ${escapeHtml(fmtTime(x.lastAt))} · ${escapeHtml(x.count)}次)`)
        .join("<br>");
      tr.append(tdName, tdCount, tdRegions);
      tb.append(tr);
    }
  }

  async function loadSecurity() {
    securityRows = (await req("/api/admin/security")).map((row) => ({
      ...row, search: [row.name, ...(row.regions ?? []).flatMap((r) => [r.region, r.lastIp])].join("\n").toLowerCase(),
    }));
    // 导航栏小红点:有疑似共享就亮
    const flagged = securityRows.some((r) => r.flagged);
    root.querySelector('.nav-item[data-tab="users"]')?.classList.toggle("has-alert", flagged);
    root.querySelector('[data-user-view="security"]')?.classList.toggle("has-alert", flagged);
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
      actions.map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(ACTION_LABEL[a] || a)}</option>`).join("") +
      (curA && !actions.includes(curA) ? `<option value="${escapeHtml(curA)}">${escapeHtml(ACTION_LABEL[curA] || curA)} (当前无记录)</option>` : "");
    userSel.innerHTML =
      '<option value="">全部账号</option>' +
      users.map((u) => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join("") +
      (curU && !users.includes(curU) ? `<option value="${escapeHtml(curU)}">${escapeHtml(curU)} (当前无记录)</option>` : "");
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
        if (q && !(
          (e.name || "").toLowerCase().includes(q)
          || (e.target || "").toLowerCase().includes(q)
          || (e.region || "").toLowerCase().includes(q)
          || (e.ip || "").toLowerCase().includes(q)
        )) return false;
        return true;
      })
      .sort((a, b) => (a.ts === b.ts ? 0 : a.ts < b.ts ? 1 : -1) * (auditSortDir === "desc" ? 1 : -1));
    $("audit-count").textContent = `${rows.length} 条`;
    $("audit-table").querySelector("[aria-sort]").setAttribute("aria-sort", auditSortDir === "desc" ? "descending" : "ascending");
    const tb = $("audit-table").querySelector("tbody");
    tb.textContent = "";
    if (!rows.length) {
      tb.innerHTML = `<tr><td colspan="6" class="hint">${auditEvents.length ? "无匹配记录" : "暂无日志"}</td></tr>`;
      return;
    }
    const frag = document.createDocumentFragment();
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
      frag.append(tr);
    }
    tb.append(frag);
  }

  async function loadAudit() {
    auditEvents = await req("/api/admin/audit?limit=200");
    populateAuditFilters();
    renderAudit();
  }
  // 行为日志:筛选与排序
  $("audit-search").oninput = coalesceFrame(renderAudit, () => auditEvents.length, signal);
  $("audit-action").onchange = renderAudit;
  $("audit-user").onchange = renderAudit;
  $("audit-sort").onclick = () => {
    auditSortDir = auditSortDir === "desc" ? "asc" : "desc";
    $("audit-sort").textContent = `时间 ${auditSortDir === "desc" ? "↓" : "↑"}`;
    renderAudit();
  };
  // 账号安全:筛选与排序
  $("sec-search").oninput = coalesceFrame(renderSecurity, () => securityRows.length, signal);
  $("sec-flagged-only").onchange = renderSecurity;
  $("sec-sort").onclick = () => {
    securitySortDir = securitySortDir === "desc" ? "asc" : "desc";
    $("sec-sort").textContent = `地区数 ${securitySortDir === "desc" ? "↓" : "↑"}`;
    renderSecurity();
  };
  $("btn-gen-pass").onclick = () => {
    $("new-user-pass").value = randomPass();
  };
  $("btn-add-user").onclick = addUser;
  $("btn-new-user").onclick = () => {
    for (const id of ["new-user-name", "new-user-pass", "new-user-limit", "new-user-analysis-limit", "new-user-upload-limit"]) $(id).value = "";
    $("new-user-admin").checked = false;
    openAdminDialog("user-dialog", "new-user-name");
  };
  $("user-search").oninput = coalesceFrame(renderUsers, () => userRows.length, signal);
  $("user-status").onchange = renderUsers;
  for (const id of ["new-user-limit", "new-user-analysis-limit", "new-user-upload-limit"]) {
    $(id).addEventListener("input", () => validateLimitInput($(id)));
  }
  $("user-dialog").addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && event.target.matches?.('input:not([type="checkbox"])') && !$("btn-add-user").disabled) {
      event.preventDefault();
      void addUser();
    }
  });
  return { loadUsers, loadSecurity, loadAudit };
}
