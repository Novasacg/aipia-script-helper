/**
 * 标签编辑弹窗:普通用户「标签纠错」(提交建议)与管理员「编辑标签」(直接保存)共用。
 * 返回 Promise:确定 → { era, subEra, genres, note };取消 → null。复用 .pia-modal 样式。
 */
let seq = 0;

export function openTagDialog({ vocab, title, current, mode = "suggest" }) {
  return new Promise((resolve) => {
    const id = `pia-tag-${++seq}`;
    const trigger = document.activeElement;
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
    dialog.querySelector("h3").textContent = mode === "edit" ? "编辑标签" : "标签纠错";
    dialog.querySelector("[data-desc]").textContent = mode === "edit"
      ? `《${title}》:保存后立即生效,AI 不会再覆盖人工标签。`
      : `《${title}》:觉得分类不对?提交建议,管理员审核后生效。每本只保留你最新的一条建议。`;
    dialog.querySelector("[data-go]").textContent = mode === "edit" ? "保存" : "提交建议";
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
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      if (trigger?.isConnected) trigger.focus?.({ preventScroll: true });
      resolve(value);
    };
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(null);
    });
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog || e.target.closest?.("[data-close]")) finish(null);
    });
    dialog.querySelector("form").addEventListener("submit", (e) => {
      e.preventDefault();
      const genres = [...genreBox.querySelectorAll("input:checked")].map((b) => b.value);
      if (genres.length > max) {
        errorEl.textContent = `类型最多选 ${max} 个`;
        errorEl.hidden = false;
        return;
      }
      const era = eraValue() || null;
      const subEra = dialog.querySelector(`input[name="${id}-sub"]:checked`)?.value || null;
      finish({ era, subEra, genres, note: dialog.querySelector("[data-note]").value.trim() });
    });

    document.body.append(dialog);
    dialog.showModal();
    (eraBox.querySelector("input:checked") ?? eraBox.querySelector("input"))?.focus();
  });
}
