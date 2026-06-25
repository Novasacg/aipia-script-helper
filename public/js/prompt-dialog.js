/**
 * 「重新生成」前的补充建议输入框:多行,可留空。
 * 返回 Promise:确定 → resolve(建议文本,可为空串);取消 / ESC / 点遮罩 → resolve(null)。
 * 复用 app.css 里的 .pia-modal 弹窗样式。
 */
export function askHint({ title = "重新生成", desc = "", placeholder = "", confirmText = "重新生成" } = {}) {
  return new Promise((resolve) => {
    const mask = document.createElement("div");
    mask.className = "pia-modal-mask";
    mask.innerHTML = `
      <div class="pia-modal" role="dialog" aria-modal="true" aria-label="补充改进建议">
        <div class="pia-modal-head">
          <h3></h3>
          <button class="pia-modal-x" type="button" title="关闭" data-close>✕</button>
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

    mask.querySelector("h3").textContent = title;
    const descEl = mask.querySelector("[data-desc]");
    if (desc) descEl.textContent = desc;
    else descEl.hidden = true;
    const ta = mask.querySelector("[data-hint]");
    ta.placeholder = placeholder;
    mask.querySelector("[data-go]").textContent = confirmText;

    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      document.removeEventListener("keydown", onKey);
      mask.remove();
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === "Escape") done(null);
      else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") done(ta.value); // 快捷提交
    };
    mask.addEventListener("click", (e) => {
      if (e.target === mask || e.target.closest("[data-close]")) done(null);
      else if (e.target.closest("[data-go]")) done(ta.value);
    });

    document.addEventListener("keydown", onKey);
    document.body.appendChild(mask);
    ta.focus();
  });
}
