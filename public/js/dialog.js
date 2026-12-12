const returnTargets = new WeakMap();
const focusable = "a[href], summary, button, input, select, textarea, audio[controls], video[controls], [tabindex]";

export function trapFocus(dialog, event) {
  if (event.key !== "Tab") return;
  const raw = [...dialog.querySelectorAll(focusable)].filter((el) =>
    el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") &&
    el.getClientRects().length && getComputedStyle(el).visibility !== "hidden");
  // 同组 radio 在浏览器 Tab 顺序里只占一个焦点位(已选中的那项,或无选中时首项)
  const seenGroups = new Set();
  const controls = raw.filter((el) => {
    if (el.tagName !== "INPUT" || el.type !== "radio" || !el.name) return true;
    const key = `${el.form?.id ?? ""}\0${el.name}`;
    if (seenGroups.has(key)) return false;
    const group = raw.filter((r) => r.tagName === "INPUT" && r.type === "radio" && r.name === el.name && r.form === el.form);
    const chosen = group.find((r) => r.checked) ?? group[0];
    if (el !== chosen) return false;
    seenGroups.add(key);
    return true;
  });
  const active = document.activeElement;
  let index = controls.indexOf(active);
  if (index < 0 && active?.tagName === "INPUT" && active.type === "radio" && active.name) {
    index = controls.findIndex((el) => el.tagName === "INPUT" && el.type === "radio" && el.name === active.name && el.form === active.form);
  }
  if (!controls.length || (event.shiftKey ? index <= 0 : index < 0 || index === controls.length - 1)) {
    event.preventDefault();
    (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
  }
}

export function closeModal(dialog) {
  if (dialog.open) dialog.close();
}

export function wireModalDialog(dialog, {
  onCancel = () => closeModal(dialog), onClose, restoreFocus = true, allowBackdropClose = true,
} = {}) {
  if (!dialog.hasAttribute("closedby")) {
    dialog.setAttribute("closedby", allowBackdropClose ? "any" : "closerequest");
  }
  let downOnBackdrop = false;
  dialog.addEventListener("pointerdown", (event) => { downOnBackdrop = event.target === dialog; });
  dialog.addEventListener("pointercancel", () => { downOnBackdrop = false; });
  dialog.addEventListener("click", (event) => {
    const dismiss = downOnBackdrop && event.target === dialog && allowBackdropClose;
    downOnBackdrop = false;
    if (dismiss && dialog.open) onCancel(event);
  });
  dialog.addEventListener("keydown", (event) => trapFocus(dialog, event));
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    onCancel(event);
  });
  dialog.addEventListener("close", () => {
    if (dialog.open) return; // A queued close event can arrive after reopening.
    downOnBackdrop = false;
    const trigger = returnTargets.get(dialog);
    returnTargets.delete(dialog);
    const activeDialog = document.activeElement?.closest("dialog[open]");
    if (restoreFocus && trigger?.isConnected && (!activeDialog || activeDialog.contains(trigger)) &&
        !trigger.closest("[inert], dialog:not([open])")) {
      trigger.focus?.({ preventScroll: true });
    }
    onClose?.();
  });
}

export function openModal(dialog, { focusEl, restoreTo = document.activeElement } = {}) {
  if (dialog.open) return;
  const needsMount = !dialog.isConnected;
  if (needsMount) document.body.append(dialog);
  try {
    dialog.showModal();
  } catch (error) {
    if (needsMount) dialog.remove();
    throw error;
  }
  returnTargets.set(dialog, restoreTo);
  focusEl?.focus();
}

let sequence = 0;

// All prompt text (including script titles and suggested values) is inserted as text.
function prompt({ title, message, ariaLabel, field, placeholder, initialValue, minLength,
  generatePassword, showToggle, confirmLabel, cancelLabel = "取消", danger }) {
  return new Promise((resolve) => {
    const id = `pia-prompt-${++sequence}`;
    const dialog = document.createElement("dialog");
    dialog.className = "pia-modal-dialog";
    if (danger) dialog.setAttribute("role", "alertdialog");
    if (ariaLabel) dialog.setAttribute("aria-label", ariaLabel);
    else dialog.setAttribute("aria-labelledby", id);
    dialog.innerHTML = `
      <form method="dialog" class="pia-modal">
        <div class="pia-modal-head">
          <h3 id="${id}"></h3>
          <button class="pia-modal-x" type="button" aria-label="关闭" data-close>✕</button>
        </div>
        <div class="pia-modal-body"><p class="pia-hint pia-hint-top" id="${id}-desc"></p></div>
        <div class="pia-modal-foot">
          <button class="pia-btn-ghost" type="button" data-cancel></button>
          <button class="${danger ? "pia-btn-danger" : "pia-btn-go"}" type="submit" data-go></button>
        </div>
      </form>`;
    const form = dialog.querySelector("form");
    const desc = form.querySelector(".pia-hint");
    const cancel = form.querySelector("[data-cancel]");
    form.querySelector("h3").textContent = title;
    form.querySelector("[data-go]").textContent = confirmLabel;
    cancel.textContent = cancelLabel;
    desc.textContent = message || "";
    desc.hidden = !message;
    if (message) dialog.setAttribute("aria-describedby", desc.id);

    let input;
    if (field) {
      input = document.createElement(field === "multiline" ? "textarea" : "input");
      if (field === "multiline") input.rows = 3;
      else input.type = field;
      if (field === "password") input.autocomplete = "new-password";
      input.className = field === "multiline" ? "pia-textarea" : "pia-input";
      input.setAttribute("aria-labelledby", id);
      if (message) input.setAttribute("aria-describedby", desc.id);
      input.placeholder = placeholder || "";
      input.value = initialValue || "";
      desc.after(input);
      let row;
      if (field === "password") {
        row = document.createElement("div");
        row.className = "pia-password-row";
        input.replaceWith(row);
        row.append(input);
        if (showToggle) {
          const toggle = document.createElement("button");
          toggle.type = "button";
          toggle.className = "pia-btn-ghost";
          toggle.textContent = "显示";
          toggle.setAttribute("aria-pressed", "false");
          toggle.onclick = () => {
            const visible = input.type === "password";
            input.type = visible ? "text" : "password";
            toggle.textContent = visible ? "隐藏" : "显示";
            toggle.setAttribute("aria-pressed", String(visible));
          };
          row.append(toggle);
        }
      }
      if (generatePassword) {
        const generate = document.createElement("button");
        generate.type = "button";
        generate.className = "pia-btn-ghost";
        generate.textContent = "生成密码";
        generate.onclick = () => {
          input.value = generatePassword();
          input.setCustomValidity("");
          input.focus();
        };
        row.append(generate);
      }
      input.oninput = () => input.setCustomValidity("");
      input.onkeydown = (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          form.requestSubmit();
        }
      };
    }

    let result = null;
    wireModalDialog(dialog, { onClose() { dialog.remove(); resolve(result); } });
    cancel.onclick = () => {
      if (!field) result = "secondary";
      closeModal(dialog);
    };
    form.querySelector("[data-close]").onclick = () => closeModal(dialog);
    form.onsubmit = (event) => {
      event.preventDefault();
      if (input && input.value.length < minLength) {
        input.setCustomValidity(`请至少输入 ${minLength} 个字符`);
        input.reportValidity();
        return;
      }
      result = input ? input.value : "confirm";
      closeModal(dialog);
    };
    openModal(dialog, { focusEl: input || cancel });
  });
}

export function askChoice({ title = "确认", body, message = body, confirmLabel = "确定",
  secondaryLabel = "取消", danger = false } = {}) {
  return prompt({ title, message, confirmLabel, cancelLabel: secondaryLabel, danger });
}

export async function askConfirm({ title = "确认", body, message = body, confirmText, confirmLabel = confirmText || "确定",
  cancelLabel, danger = false } = {}) {
  return (await askChoice({ title, message, confirmLabel, secondaryLabel: cancelLabel, danger })) === "confirm";
}

export function askInput({ title = "请输入", hint, message = hint, placeholder, initialValue, minLength = 0,
  multiline = false, ariaLabel, confirmLabel = "确定", cancelLabel } = {}) {
  return prompt({ title, message, placeholder, initialValue, minLength, field: multiline ? "multiline" : "text",
    ariaLabel, confirmLabel, cancelLabel });
}

export function askPassword({ title = "设置密码", hint, placeholder, initialValue, generatePassword, showToggle = true, minLength = 1 } = {}) {
  return prompt({ title, message: hint, placeholder, initialValue, generatePassword, showToggle, minLength, field: "password", confirmLabel: "确定" });
}
