/**
 * 「重新生成」前的补充建议输入框:多行,可留空。
 * 返回 Promise:确定 → resolve(建议文本,可为空串);取消 / ESC / 点遮罩 → resolve(null)。
 * 复用 app.css 里的 .pia-modal 弹窗样式。
 */
const FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function trapFocus(event, dialog) {
  if (event.key !== "Tab") return;
  const controls = [...dialog.querySelectorAll(FOCUSABLE)]
    .filter((element) => element.getClientRects().length > 0);
  if (!controls.length) return;
  const first = controls[0];
  const last = controls[controls.length - 1];
  const activeIndex = controls.indexOf(document.activeElement);
  if (event.shiftKey && activeIndex <= 0) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (activeIndex === -1 || document.activeElement === last)) {
    event.preventDefault();
    first.focus();
  }
}

export function askHint({ title = "重新生成", desc = "", placeholder = "", confirmText = "重新生成" } = {}) {
  return new Promise((resolve) => {
    const trigger = document.activeElement;
    const dialog = document.createElement("dialog");
    dialog.className = "pia-modal-dialog";
    dialog.setAttribute("aria-label", "补充改进建议");
    dialog.innerHTML = `
      <div class="pia-modal">
        <div class="pia-modal-head">
          <h3></h3>
          <button class="pia-modal-x" type="button" title="关闭" aria-label="关闭" data-close>✕</button>
        </div>
        <div class="pia-modal-body">
          <p class="pia-hint pia-hint-top" data-desc></p>
          <textarea class="pia-textarea" data-hint rows="3"></textarea>
        </div>
        <div class="pia-modal-foot">
          <button class="pia-btn-ghost" type="button" data-close>取消</button>
          <button class="pia-btn-go" type="button" data-go></button>
        </div>
      </div>`;

    dialog.querySelector("h3").textContent = title;
    const descEl = dialog.querySelector("[data-desc]");
    if (desc) descEl.textContent = desc;
    else descEl.hidden = true;
    const ta = dialog.querySelector("[data-hint]");
    ta.placeholder = placeholder;
    dialog.querySelector("[data-go]").textContent = confirmText;

    let settled = false;
    let closing = false;
    let result = null;
    const restoreFocus = () => {
      if (!trigger?.isConnected || typeof trigger.focus !== "function") return;
      try {
        trigger.focus({ preventScroll: true });
      } catch {
        trigger.focus();
      }
    };
    const finalize = () => {
      if (settled) return;
      settled = true;
      dialog.remove();
      restoreFocus();
      resolve(result);
    };
    const done = (value) => {
      if (closing || settled) return;
      closing = true;
      result = value;
      if (dialog.open) dialog.close();
      else finalize();
    };
    const onKey = (e) => {
      trapFocus(e, dialog);
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") done(ta.value); // 快捷提交
    };
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      done(null);
    });
    dialog.addEventListener("close", finalize, { once: true });
    dialog.addEventListener("keydown", onKey);
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog || e.target.closest?.("[data-close]")) done(null);
      else if (e.target.closest("[data-go]")) done(ta.value);
    });

    document.body.appendChild(dialog);
    try {
      dialog.showModal();
    } catch (error) {
      finalize();
      throw error;
    }
    ta.focus();
  });
}

let confirmSeq = 0;
/**
 * 确认弹窗(破坏性操作):初始焦点在「取消」;Esc / 点遮罩 = 取消;关闭后焦点回到触发按钮。
 * 返回 Promise<boolean>。
 */
export function askConfirm({ title = "确认", body = "", confirmText = "确定", danger = false } = {}) {
  return new Promise((resolve) => {
    const trigger = document.activeElement;
    const id = `pia-confirm-${++confirmSeq}`;
    const dialog = document.createElement("dialog");
    dialog.className = "pia-modal-dialog";
    if (danger) dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-labelledby", `${id}-title`);
    dialog.setAttribute("aria-describedby", `${id}-body`);
    dialog.innerHTML = `
      <div class="pia-modal">
        <div class="pia-modal-head">
          <h3 id="${id}-title"></h3>
          <button class="pia-modal-x" type="button" title="关闭" aria-label="关闭" data-close>✕</button>
        </div>
        <div class="pia-modal-body">
          <p class="pia-hint pia-hint-top" id="${id}-body"></p>
        </div>
        <div class="pia-modal-foot">
          <button class="pia-btn-ghost" type="button" data-cancel>取消</button>
          <button class="${danger ? "pia-btn-danger" : "pia-btn-go"}" type="button" data-go></button>
        </div>
      </div>`;
    dialog.querySelector("h3").textContent = title;
    dialog.querySelector(`#${id}-body`).textContent = body;
    dialog.querySelector("[data-go]").textContent = confirmText;

    let settled = false;
    let result = false;
    const finalize = () => {
      if (settled) return;
      settled = true;
      dialog.remove();
      if (trigger?.isConnected && typeof trigger.focus === "function") {
        try { trigger.focus({ preventScroll: true }); } catch { trigger.focus(); }
      }
      resolve(result);
    };
    const done = (value) => {
      result = value;
      if (dialog.open) dialog.close();
      else finalize();
    };
    dialog.addEventListener("cancel", (e) => { e.preventDefault(); done(false); });
    dialog.addEventListener("close", finalize, { once: true });
    dialog.addEventListener("keydown", (e) => trapFocus(e, dialog));
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog || e.target.closest?.("[data-close],[data-cancel]")) done(false);
      else if (e.target.closest?.("[data-go]")) done(true);
    });
    document.body.appendChild(dialog);
    try {
      dialog.showModal();
    } catch (error) {
      finalize();
      throw error;
    }
    dialog.querySelector("[data-cancel]").focus();
  });
}
