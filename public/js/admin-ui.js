import { closeModal, openModal, wireModalDialog } from "./dialog.js?v=6";

export const formatLimitValue = (n) => (n === 0 ? "不限" : n ?? "");
export function parseLimitText(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (/^(?:不限|无限|无限制|∞)$/.test(text)) return 0;
  if (!/^\d{1,16}$/.test(text)) return NaN;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 0 ? n : NaN;
}
export function validateLimitInput(input) {
  const ok = !Number.isNaN(parseLimitText(input.value));
  input.setCustomValidity(ok ? "" : "请填写不小于 0 的整数,或「不限」");
  if (ok) input.removeAttribute("aria-invalid");
  else input.setAttribute("aria-invalid", "true");
  return ok;
}
export const formatLimit = (n) => (n === 0 ? "不限" : n);
export const fmtTime = (iso) => {
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
};
export const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
export const coalesceFrame = (fn, sizeOf, signal) => {
  let raf = 0;
  signal?.addEventListener("abort", () => cancelAnimationFrame(raf), { once: true });
  return () => {
    if (signal?.aborted) return;
    if (sizeOf() <= 80) {
      fn();
      return;
    }
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      fn();
    });
  };
};

/** 按表单实际值比较，保留显式清空的 null。音色库按内容和顺序比较。 */
export function changedFields(draft) {
  if (!draft.baseline) return {};
  return Object.fromEntries(Object.entries(draft.read()).filter(([key, value]) => {
    const original = draft.baseline[key];
    return Array.isArray(value) ? JSON.stringify(value) !== JSON.stringify(original) : value !== original;
  }));
}

export function createAdminUi(root, signal) {
  const $ = (id) => root.querySelector(`#${CSS.escape(id)}`);
  let statusTimer;
  let passwordText = "";
  function clearStatus() {
    clearTimeout(statusTimer);
    const el = $("admin-status");
    const copy = el.querySelector(".status-action");
    if (copy) copy.onclick = null;
    passwordText = "";
    const text = el.querySelector(".status-text")?.firstChild;
    if (text) text.textContent = "";
    el.replaceChildren();
    el.hidden = true;
  }
  signal.addEventListener("abort", clearStatus, { once: true });

  const handle = (action) => async (...args) => {
    if (signal.aborted) return;
    try {
      await action(...args);
    } catch (error) {
      if (!signal.aborted) showStatus(`操作失败，${error.message}`, true);
    }
  };
  const dialogSessions = new WeakMap();

  function setDialogBusy(dialog, busy) {
    dialog.querySelectorAll(".dialog-body input, .dialog-body select, #btn-delete-provider, #btn-save-provider, #btn-test-provider, #btn-clear-provider, #btn-add-user, #btn-gen-pass")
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
    closeModal(dialog);
  }

  function openAdminDialog(id, focusId) {
    const dialog = $(id);
    dialogSessions.set(dialog, Symbol(id));
    setDialogBusy(dialog, false);
    const status = dialog.querySelector(".dialog-status");
    status.hidden = true;
    status.textContent = "";
    openModal(dialog, { focusEl: $(focusId) });
  }
  function showStatus(message, sticky = false, { dialog = null, copyText = "" } = {}) {
    if (signal.aborted) return;
    if (dialog) {
      const status = dialog.querySelector(".dialog-status");
      status.textContent = message;
      status.hidden = false;
      return;
    }
    const el = $("admin-status");
    clearStatus();
    const keepOpen = sticky || Boolean(copyText);
    if (!keepOpen) {
      el.classList.remove("is-sticky");
      el.textContent = message;
      el.hidden = false;
      statusTimer = setTimeout(clearStatus, 5000);
      return;
    }
    el.classList.add("is-sticky");
    el.textContent = "";
    const span = document.createElement("span");
    span.className = "status-text";
    span.textContent = message;
    el.append(span);
    if (copyText) {
      passwordText = copyText;
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "status-action";
      copyBtn.textContent = "复制密码";
      copyBtn.onclick = async () => {
        let ok = false;
        try {
          if (!copyBtn.isConnected || !passwordText) return;
          await navigator.clipboard.writeText(passwordText);
          ok = true;
        } catch {
          if (!copyBtn.isConnected) return;
          const ta = document.createElement("textarea");
          ta.value = passwordText;
          ta.readOnly = true;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.append(ta);
          ta.select();
          try { ok = document.execCommand("copy"); } catch { ok = false; }
          ta.remove();
        }
        copyBtn.textContent = ok ? "已复制 ✓" : "请手动复制";
      };
      el.append(copyBtn);
      statusTimer = setTimeout(clearStatus, 60_000);
    }
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "status-close";
    closeBtn.setAttribute("aria-label", "关闭提示");
    closeBtn.textContent = "×";
    closeBtn.onclick = clearStatus;
    el.append(closeBtn);
    el.hidden = false;
  }

  root.querySelectorAll(".admin-dialog").forEach((dialog) => {
    signal.addEventListener("abort", () => closeAdminDialog(dialog), { once: true });
    const dismiss = () => {
      if (dialog.id === "script-delete-dialog" && dialog.getAttribute("aria-busy") === "true") return;
      closeAdminDialog(dialog);
    };
    wireModalDialog(dialog, { onCancel: dismiss });
    for (const button of dialog.querySelectorAll("[data-close-dialog]")) {
      button.onclick = dismiss;
    }
  });
  return { $, root, handle, clearStatus, showStatus, openAdminDialog, closeAdminDialog, currentDialogSession, ownsDialog, setDialogBusy };
}
