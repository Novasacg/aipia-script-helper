import { timeoutSignal } from "./request-signal.js?v=1";
import { closeModal, openModal, wireModalDialog } from "./dialog.js?v=6";

/**
 * 标签编辑弹窗:普通用户「标签纠错」(提交建议)与管理员「编辑标签」(直接保存)共用。
 * 传入 onSubmit 时在弹窗内执行提交:提交期间禁用按钮,失败就地报错并保留已选草稿;
 * 不传 onSubmit 时保持旧行为直接返回 { era, subEra, genres, note }。取消返回 null。
 */
let seq = 0;
export function openTagDialog({ vocab, title, current, mode = "suggest", onSubmit = null }) {
  return new Promise((resolve) => {
    const id = `pia-tag-${++seq}`;
    const max = vocab.maxGenres ?? 3;
    const dialog = document.createElement("dialog");
    dialog.className = "pia-modal-dialog tag-dialog";
    dialog.setAttribute("aria-labelledby", `${id}-title`);
    dialog.innerHTML = `
      <form class="pia-modal" method="dialog">
        <div class="pia-modal-head">
          <h3 id="${id}-title"></h3>
          <button class="pia-modal-x" type="button" title="关闭" aria-label="关闭" data-close>✕</button>
        </div>
        <div class="pia-modal-body">
          <p class="pia-hint pia-hint-top" data-desc></p>
          <fieldset class="tag-field"><legend>时代</legend><div class="tag-opts" data-era></div></fieldset>
          <fieldset class="tag-field" data-sub-wrap hidden><legend>细分</legend><div class="tag-opts" data-sub></div></fieldset>
          <fieldset class="tag-field"><legend>类型 <span class="tag-max" data-max></span></legend><div class="tag-opts" data-genres></div></fieldset>
          <label class="tag-note" data-note-wrap>备注(可选)<textarea class="pia-textarea" data-note rows="2" maxlength="200" placeholder="比如:明显是民国背景"></textarea></label>
          <p class="tag-error" data-error role="alert" hidden></p>
        </div>
        <div class="pia-modal-foot">
          <button class="pia-btn-ghost" type="button" data-close>取消</button>
          <button class="pia-btn-go" type="submit" data-go></button>
        </div>
      </form>`;
    const submitBtn = dialog.querySelector("[data-go]");
    const submitLabel = mode === "edit" ? "保存" : "提交建议";
    dialog.querySelector("h3").textContent = mode === "edit" ? "编辑标签" : "标签纠错";
    dialog.querySelector("[data-desc]").textContent = mode === "edit"
      ? `《${title}》:保存后立即生效,AI 不会再覆盖人工标签。`
      : `《${title}》:觉得分类不对?提交建议,管理员审核后生效。每本只保留你最新的一条建议。`;
    submitBtn.textContent = submitLabel;
    dialog.querySelector("[data-max]").textContent = `(最多 ${max} 个)`;
    if (mode === "edit") dialog.querySelector("[data-note-wrap]").hidden = true;

    const radio = (name, value, label, checked) => {
      const l = document.createElement("label");
      l.className = "tag-opt";
      const input = document.createElement("input");
      input.type = "radio";
      input.name = `${id}-${name}`;
      input.value = value;
      input.checked = checked;
      l.append(input, document.createTextNode(label));
      return l;
    };
    const eraBox = dialog.querySelector("[data-era]");
    for (const e of vocab.eras) eraBox.append(radio("era", e.key, e.label, current?.era === e.key));
    eraBox.append(radio("era", "", "看不出", !current?.era));

    const subWrap = dialog.querySelector("[data-sub-wrap]");
    const subBox = dialog.querySelector("[data-sub]");
    const eraValue = () => dialog.querySelector(`input[name="${id}-era"]:checked`)?.value ?? "";
    const renderSub = () => {
      const era = eraValue();
      const subs = (vocab.subEras ?? []).filter((s) => s.era === era);
      subBox.textContent = "";
      subWrap.hidden = !subs.length;
      const prev = current?.era === era ? current?.subEra : null;
      for (const s of subs) subBox.append(radio("sub", s.key, s.label, prev === s.key));
      if (subs.length) subBox.append(radio("sub", "", "不细分", !subs.some((s) => s.key === prev)));
    };
    eraBox.addEventListener("change", renderSub);
    renderSub();

    const genreBox = dialog.querySelector("[data-genres]");
    const chosen = new Set(current?.genres ?? []);
    for (const g of vocab.genres) {
      const l = document.createElement("label");
      l.className = "tag-opt";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = g.key;
      input.checked = chosen.has(g.key);
      l.append(input, document.createTextNode(g.label));
      genreBox.append(l);
    }
    const syncMax = () => {
      const boxes = [...genreBox.querySelectorAll("input")];
      const n = boxes.filter((b) => b.checked).length;
      for (const b of boxes) b.disabled = !b.checked && n >= max;
    };
    genreBox.addEventListener("change", syncMax);
    syncMax();

    const errorEl = dialog.querySelector("[data-error]");
    const clearError = () => {
      errorEl.hidden = true;
      errorEl.textContent = "";
    };
    dialog.addEventListener("input", clearError);
    dialog.addEventListener("change", clearError);

    let result = null;
    let submitting = false;
    let request = null;
    let closed = false;
    const closeBtns = [...dialog.querySelectorAll("[data-close]")];
    const setSubmitting = (busy) => {
      submitting = busy;
      submitBtn.disabled = busy;
      submitBtn.textContent = busy ? (mode === "edit" ? "保存中…" : "提交中…") : submitLabel;
      dialog.setAttribute("aria-busy", String(busy));
      for (const field of dialog.querySelectorAll("fieldset, textarea")) field.disabled = busy;
      if (!busy) syncMax();
    };
    const cancel = () => {
      request?.abort();
      closeModal(dialog);
    };
    wireModalDialog(dialog, {
      onCancel: cancel,
      onClose() {
        closed = true;
        request?.abort();
        dialog.remove();
        resolve(result);
      },
    });
    for (const button of closeBtns) {
      button.onclick = cancel;
    }
    dialog.querySelector("form").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (submitting) return;
      const genres = [...genreBox.querySelectorAll("input:checked")].map((b) => b.value);
      if (genres.length > max) {
        errorEl.textContent = `类型最多选 ${max} 个`;
        errorEl.hidden = false;
        return;
      }
      const era = eraValue() || null;
      const subEra = dialog.querySelector(`input[name="${id}-sub"]:checked`)?.value || null;
      const value = { era, subEra, genres, note: dialog.querySelector("[data-note]").value.trim() };
      if (!onSubmit) {
        result = value;
        closeModal(dialog);
        return;
      }
      clearError();
      setSubmitting(true);
      try {
        request = new AbortController();
        const signal = timeoutSignal(20_000, request.signal);
        const submitted = await onSubmit(value, { signal });
        if (closed || request.signal.aborted) return;
        result = submitted === undefined ? value : submitted;
        closeModal(dialog);
      } catch (err) {
        if (closed || request?.signal.aborted) return;
        setSubmitting(false);
        errorEl.textContent = err?.name === "TimeoutError" ? "提交超时，请检查网络后重试" : err?.message || "提交失败，请重试";
        errorEl.hidden = false;
      }
    });

    openModal(dialog, { focusEl: eraBox.querySelector("input:checked") ?? eraBox.querySelector("input") });
  });
}
