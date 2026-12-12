import { askConfirm } from "./dialog.js?v=6";
import { coalesceFrame, fmtTime } from "./admin-ui.js?v=6";

const loadTagDialog = () => import("./tag-dialog.js?v=8");

export function createAdminScripts({ ui, req, mutate, signal, isAdminAuthError }) {
  const { $, root, handle, showStatus, openAdminDialog, closeAdminDialog, currentDialogSession, ownsDialog, setDialogBusy } = ui;

  /* ── 剧本审阅(全局缓存池) ── */
  const SOURCE_LABEL = {
    "public-fetch": "公开抓取",
    "cookie-fetch": "Cookie代抓",
    bookmarklet: "书签导入",
    upload: "文件导入",
  };

  let scriptRows = [];

  let tagVocab = null;

  let scriptsSeq = 0;
  let suggestionsSeq = 0;
  async function loadScripts({ waitAuxiliary = false } = {}) {
    const seq = ++scriptsSeq;
    const vocabP = loadTagVocab().then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error }),
    );
    const suggestionsP = loadTagSuggestions().then(
      (value) => ({ value, error: null }),
      (error) => ({ value: null, error }),
    );
    try {
      const rows = await req("/api/admin/scripts");
      if (seq !== scriptsSeq || signal.aborted) return;
      if (!Array.isArray(rows)) throw new Error("剧本列表格式异常");
      indexScripts(rows);
      renderScripts();
      if (waitAuxiliary) {
        const [vocabRes, suggestionsRes] = await Promise.all([vocabP, suggestionsP]);
        if (vocabRes.error) throw vocabRes.error;
        if (suggestionsRes.error) throw suggestionsRes.error;
        return suggestionsRes.value;
      }
      return;
    } catch (error) {
      if (seq === scriptsSeq) throw error;
    }
  }

  async function loadTagVocab() {
    if (tagVocab) return tagVocab;
    try {
      const vocab = await req("/api/tags/vocabulary");
      if (!Array.isArray(vocab?.eras) || !Array.isArray(vocab?.genres)) return null;
      tagVocab = vocab;
    } catch (err) {
      if (isAdminAuthError(err) || signal.aborted) throw err;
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
    if (scriptRows.length) {
      for (const row of scriptRows) row.tagText = row.tags ? tagLabel(row.tags) : "未分类";
      renderScripts();
    }
    if (tagSuggestions.length) renderTagSuggestions();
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

  function tagFilterPass(script, era, genre) {
    const tags = script.tags;
    if (era === "none" && tags?.era) return false;
    if (era && era !== "none" && tags?.era !== era) return false;
    if (genre === "none" && tags?.genres?.length) return false;
    if (genre && genre !== "none" && !tags?.genres?.includes(genre)) return false;
    return true;
  }

  async function editScriptTags(script) {
    const [vocab, { openTagDialog }] = await Promise.all([loadTagVocab(), loadTagDialog()]);
    if (signal.aborted) return;
    if (!vocab) return showStatus("标签词表加载失败", true);
    await openTagDialog({
      vocab,
      title: script.title,
      current: script.tags,
      mode: "edit",
      async onSubmit(value, { signal }) {
        const { note: _note, ...tags } = value;
        const res = await mutate(`/api/admin/scripts/${encodeURIComponent(script.id)}/tags`, { method: "PUT", body: tags, signal });
        const current = scriptRows.find((row) => row.id === script.id);
        if (current) {
          current.tags = res.tags;
          current.tagText = tagLabel(res.tags);
        }
        let sugChanged = false;
        for (const item of tagSuggestions) {
          if (item.scriptId === script.id) {
            item.current = res.tags;
            sugChanged = true;
          }
        }
        if (sugChanged) renderTagSuggestions();
        showStatus(`已保存《${script.title}》的标签`);
        renderScripts();
        return res;
      },
    });
  }

  let tagSuggestions = [];

  async function loadTagSuggestions() {
    const seq = ++suggestionsSeq;
    try {
      const result = await req("/api/admin/tag-suggestions");
      if (seq !== suggestionsSeq) return;
      tagSuggestions = result.items ?? [];
    } catch (err) {
      if (isAdminAuthError(err) || signal.aborted) throw err;
      if (seq !== suggestionsSeq) return;
      tagSuggestions = [];
      renderTagSuggestions(`标签建议加载失败:${err.message}`);
      return err;
    }
    renderTagSuggestions();
  }

  const busySuggestions = new Set();

  async function reviewTagSuggestion(item, decision, { force = false, buttons = [] } = {}) {
    const key = `${item.scriptId}:${item.sugId}`;
    if (!force && busySuggestions.has(key)) return;
    busySuggestions.add(key);
    for (const btn of buttons) btn.disabled = true;
    const path = `/api/admin/tag-suggestions/${encodeURIComponent(item.scriptId)}/${encodeURIComponent(item.sugId)}/${decision}${force ? "?force=1" : ""}`;
    let applied = false;
    try {
      await mutate(path, { method: "POST", body: { expectedUpdatedAt: item.updatedAt } });
      applied = true;
      showStatus(decision === "accept" ? `已采纳《${item.title ?? item.scriptId}》的标签建议` : "已驳回该建议");
    } catch (err) {
      if (err.code === "tags_changed" && !force) {
        if (await askConfirm({ title: "覆盖现有标签", body: `《${item.title ?? item.scriptId}》的标签在提交建议后被人工改过。确定使用这条建议覆盖吗？`, confirmLabel: "覆盖标签", danger: true })) {
          return reviewTagSuggestion(item, decision, { force: true, buttons });
        }
        busySuggestions.delete(key);
        for (const btn of buttons) btn.disabled = btn.dataset.baseDisabled === "1";
        return;
      }
      showStatus(`操作失败:${err.message}`, true);
      if (err.status !== 404 && err.code !== "suggestion_changed") {
        busySuggestions.delete(key);
        for (const btn of buttons) btn.disabled = btn.dataset.baseDisabled === "1";
        return;
      }
    }
    busySuggestions.delete(key);
    try {
      const error = decision === "accept" ? await loadScripts({ waitAuxiliary: true }) : await loadTagSuggestions();
      if (error) throw error;
    } catch (error) {
      showStatus(`${applied ? "审核已完成，但列表刷新失败" : "审核和列表刷新均失败"}，${error.message}，请刷新核对`, true);
    }
  }

  function renderTagSuggestions(error = "") {
    $("tag-sug-count").textContent = tagSuggestions.length ? `${tagSuggestions.length} 条待审` : "";
    root.querySelector('.nav-item[data-tab="scripts"]')?.classList.toggle("has-alert", tagSuggestions.length > 0);
    // 没有待审建议就不占地方,清理剧本时列表直接在最上面
    $("tag-sug-card").hidden = !tagSuggestions.length && !error;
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
      accept.disabled = Boolean(item.deleted);
      accept.dataset.baseDisabled = item.deleted ? "1" : "0";
      const reject = document.createElement("button");
      reject.className = "ghost mini";
      reject.textContent = item.deleted ? "忽略" : "驳回";
      reject.setAttribute("aria-label", `驳回《${item.title ?? item.scriptId}》的标签建议`);
      reject.dataset.baseDisabled = "0";
      accept.onclick = handle(() => reviewTagSuggestion(item, "accept", { buttons: [accept, reject] }));
      reject.onclick = handle(() => reviewTagSuggestion(item, "reject", { buttons: [accept, reject] }));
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

  /* ── 全部剧本:筛选、排序、批量清理 ── */
  const selectedScripts = new Set();
  let visibleScripts = [];
  let lastPickedIndex = -1;
  const SHORT_SCRIPT_LINES = 5;

  /** 疑似重复:标题去掉空白和标点后相同 */
  const titleKey = (title) => String(title ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  const duplicates = new Set();
  const cleanupCounts = new Map();
  function indexScripts(rows) {
    duplicates.clear();
    const titles = new Set();
    const known = new Set();
    scriptRows = rows.map((row) => {
      known.add(row.id);
      const key = titleKey(row.title);
      if (key && titles.has(key)) duplicates.add(key);
      titles.add(key);
      return {
        ...row, titleKey: key, tagText: row.tags ? tagLabel(row.tags) : "未分类",
        search: [row.title, row.id, ...(row.roleNames ?? [])].join("\n").toLowerCase(),
      };
    });
    for (const id of selectedScripts) if (!known.has(id)) selectedScripts.delete(id);
    for (const key of CLEANUP_HINTS) {
      cleanupCounts.set(key, scriptRows.filter(SCRIPT_STATUS[key].test).length);
    }
  }

  const SCRIPT_STATUS = {
    orphan: { label: "没人收藏", test: (s) => !(s.readers?.length) },
    short: { label: "台词很少", test: (s) => s.dialogueCount <= SHORT_SCRIPT_LINES },
    truncated: { label: "可能不完整", test: (s) => s.maybeTruncated },
    dup: { label: "疑似重复", test: (s) => duplicates.has(s.titleKey) },
    unannotated: { label: "未标注", test: (s) => !s.hasAnnotations },
    annotated: { label: "已标注", test: (s) => s.hasAnnotations },
    analyzed: { label: "有分析", test: (s) => s.hasAnalysis },
  };
  const CLEANUP_HINTS = ["orphan", "short", "truncated", "dup"];

  const SCRIPT_SORTS = {
    new: (a, b) => (a.fetchedAt < b.fetchedAt ? 1 : -1),
    old: (a, b) => (a.fetchedAt < b.fetchedAt ? -1 : 1),
    lines: (a, b) => a.dialogueCount - b.dialogueCount,
    readers: (a, b) => (a.readers?.length ?? 0) - (b.readers?.length ?? 0),
    title: (a, b) => a.titleKey.localeCompare(b.titleKey, "zh-Hans-CN") || SCRIPT_SORTS.new(a, b),
  };

  let savedSortBeforeDup = null;

  function syncDupSortControl() {
    const sortSel = $("script-sort");
    if ($("script-status").value === "dup") {
      if (savedSortBeforeDup === null) savedSortBeforeDup = sortSel.value;
      sortSel.value = "title";
      sortSel.disabled = true;
      sortSel.title = "查看疑似重复时固定按剧名排序";
    } else if (savedSortBeforeDup !== null) {
      sortSel.disabled = false;
      sortSel.value = savedSortBeforeDup;
      sortSel.title = "";
      savedSortBeforeDup = null;
    }
  }

  function filteredScripts() {
    syncDupSortControl();
    const query = $("script-search").value.trim().toLowerCase();
    const source = $("script-source").value;
    const status = SCRIPT_STATUS[$("script-status").value];
    const era = $("script-era").value;
    const genre = $("script-genre").value;
    const list = scriptRows.filter((s) => (!source || s.source === source) && tagFilterPass(s, era, genre) &&
      (!status || status.test(s)) && (!query || s.search.includes(query)));
    // 看疑似重复时按标题排,重复的挨在一起
    const sortKey = $("script-status").value === "dup" ? "title" : $("script-sort").value;
    return list.sort(SCRIPT_SORTS[sortKey] ?? SCRIPT_SORTS.new);
  }

  function renderCleanupHints() {
    const box = $("script-cleanup");
    box.querySelectorAll("button").forEach((b) => b.remove());
    const current = $("script-status").value;
    for (const key of CLEANUP_HINTS) {
      const count = cleanupCounts.get(key);
      if (!count) continue;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "ghost chip";
      chip.textContent = `${SCRIPT_STATUS[key].label} ${count}`;
      chip.setAttribute("aria-pressed", String(current === key));
      chip.onclick = () => {
        $("script-status").value = current === key ? "" : key;
        renderScripts();
      };
      box.append(chip);
    }
    box.hidden = !box.querySelector("button");
  }

  function renderScriptSelection() {
    const n = selectedScripts.size;
    $("script-bulk-bar").hidden = n === 0;
    const visibleIds = new Set(visibleScripts.map((s) => s.id));
    const hiddenSelected = [...selectedScripts].filter((id) => !visibleIds.has(id)).length;
    $("script-bulk-count").textContent = hiddenSelected > 0
      ? `已选 ${n} 本（含 ${hiddenSelected} 本不在当前筛选内）`
      : `已选 ${n} 本`;
    const unpicked = visibleScripts.filter((s) => !selectedScripts.has(s.id)).length;
    const selectAll = $("btn-script-select-all");
    selectAll.hidden = unpicked === 0;
    selectAll.textContent = `选中列出的全部 ${visibleScripts.length} 本`;
    $("btn-script-bulk-delete").textContent = `彻底删除 ${n} 本`;
    const pickAll = $("script-pick-all");
    const picked = visibleScripts.length - unpicked;
    pickAll.checked = visibleScripts.length > 0 && unpicked === 0;
    pickAll.indeterminate = picked > 0 && unpicked > 0;
    pickAll.disabled = visibleScripts.length === 0;
    for (const box of $("admin-script-table").querySelectorAll("tbody input[data-script-id]")) {
      box.checked = selectedScripts.has(box.dataset.scriptId);
      box.closest("tr").classList.toggle("is-picked", box.checked);
    }
  }

  function pickScript(index, checked, range) {
    const from = range && lastPickedIndex >= 0 ? Math.min(lastPickedIndex, index) : index;
    const to = range && lastPickedIndex >= 0 ? Math.max(lastPickedIndex, index) : index;
    for (let i = from; i <= to; i++) {
      const id = visibleScripts[i]?.id;
      if (!id) continue;
      if (checked) selectedScripts.add(id); else selectedScripts.delete(id);
    }
    lastPickedIndex = index;
    renderScriptSelection();
  }

  function renderScripts() {
    const list = filteredScripts();
    visibleScripts = list;
    lastPickedIndex = -1;
    renderCleanupHints();
    $("admin-script-count").textContent = `${list.length} / ${scriptRows.length} 个`;
    const tbody = $("admin-script-table").querySelector("tbody");
    tbody.textContent = "";
    if (!list.length) {
      tbody.innerHTML = `<tr><td colspan="8" class="hint">${scriptRows.length ? "没有匹配的剧本，请调整搜索或筛选条件。" : "暂无剧本，用户导入后会显示在这里。"}</td></tr>`;
      renderScriptSelection();
      return;
    }
    const frag = document.createDocumentFragment();
    list.forEach((s, index) => {
      const tr = document.createElement("tr");

      const tdTitle = document.createElement("td");
      const pick = document.createElement("label");
      pick.className = "pick";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.dataset.scriptId = s.id;
      box.setAttribute("aria-label", `选择《${s.title}》`);
      box.addEventListener("click", (event) => pickScript(index, box.checked, event.shiftKey));
      const titleWrap = document.createElement("span");
      titleWrap.className = "script-title";
      const link = document.createElement("a");
      link.href = `/#${encodeURIComponent(s.id)}`;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = s.title;
      const idLine = document.createElement("span");
      idLine.className = "script-id muted";
      idLine.textContent = s.id;
      titleWrap.append(link, idLine);
      pick.append(box);
      const cell = document.createElement("div");
      cell.className = "script-cell";
      cell.append(pick, titleWrap);
      tdTitle.append(cell);

      const tdDlg = document.createElement("td");
      tdDlg.textContent = `${s.dialogueCount} 句`;
      if (s.dialogueCount <= SHORT_SCRIPT_LINES) tdDlg.className = "flag-warn";
      if (s.maybeTruncated) {
        const warn = document.createElement("span");
        warn.className = "flag-warn";
        warn.textContent = " · 可能不完整";
        tdDlg.append(warn);
      }

      const tdProgress = document.createElement("td");
      const marks = [s.hasAnnotations && "已标注", s.hasAnalysis && "有分析"].filter(Boolean);
      tdProgress.innerHTML = marks.length ? marks.map((m) => `<span class="tag-on">${m}</span>`).join(" · ") : '<span class="muted">—</span>';

      const tdReaders = document.createElement("td");
      const readers = s.readers ?? [];
      tdReaders.textContent = readers.length ? `${readers.length} 人` : "没人收藏";
      if (!readers.length) tdReaders.className = "muted";
      else tdReaders.title = readers.map((r) => r.name).join("、");

      const tdTags = document.createElement("td");
      tdTags.className = "tags-cell";
      const tagText = document.createElement("span");
      tagText.textContent = s.tagText;
      if (!s.tags) tagText.className = "muted";
      const btnTags = document.createElement("button");
      btnTags.className = "ghost mini";
      btnTags.textContent = "编辑";
      btnTags.setAttribute("aria-label", `编辑《${s.title}》的标签`);
      btnTags.onclick = handle(() => editScriptTags(s));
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
      btnDel.onclick = () => confirmDeleteScripts([s]);
      tdOps.append(btnDel);

      tr.append(tdTitle, tdDlg, tdProgress, tdReaders, tdTags, tdSrc, tdTime, tdOps);
      frag.append(tr);
    });
    tbody.append(frag);
    renderScriptSelection();
  }

  let pendingScriptDelete = [];
  let deleting = false;

  function confirmDeleteScripts(scripts) {
    if (deleting || !scripts.length) return;
    pendingScriptDelete = scripts;
    const annotated = scripts.filter((s) => s.hasAnnotations).length;
    const analyzed = scripts.filter((s) => s.hasAnalysis).length;
    const studioCount = scripts.filter((s) => s.hasStudio).length;
    const readers = new Set(scripts.flatMap((s) => (s.readers ?? []).map((r) => r.slug)));
    const shelved = scripts.filter((s) => s.readers?.length).length;
    const facts = [
      annotated && `${annotated} 本已标注`,
      analyzed && `${analyzed} 本有分析`,
      studioCount && `${studioCount} 本有有声剧制作台工程`,
      shelved && `${shelved} 本还在 ${readers.size} 人的书架上`,
    ].filter(Boolean);
    $("script-delete-title").textContent = scripts.length === 1 ? `彻底删除《${scripts[0].title}》?` : `彻底删除 ${scripts.length} 本剧本?`;
    $("script-delete-impact").textContent =
      (facts.length ? `其中 ${facts.join(",")}。` : "") +
      `原文、标注、分析、朗读音频${studioCount ? "及制作台工程音频" : ""}会一并删除,并从所有人书架移除,不可恢复。`;
    const ul = $("script-delete-list");
    ul.textContent = "";
    for (const s of scripts.slice(0, 50)) {
      const li = document.createElement("li");
      const meta = [`${s.dialogueCount} 句`, s.readers?.length ? `${s.readers.length} 人收藏` : "没人收藏"].join(" · ");
      li.innerHTML = `<span></span><span class="muted"></span>`;
      li.firstChild.textContent = `${s.title}(${s.id})`;
      li.lastChild.textContent = meta;
      ul.append(li);
    }
    if (scripts.length > 50) {
      const li = document.createElement("li");
      li.className = "muted";
      li.textContent = `…另外 ${scripts.length - 50} 本`;
      ul.append(li);
    }
    ul.hidden = scripts.length === 1;
    const confirmButton = $("btn-script-delete-confirm");
    confirmButton.textContent = scripts.length === 1 ? "彻底删除" : `彻底删除 ${scripts.length} 本`;
    confirmButton.disabled = false;
    openAdminDialog("script-delete-dialog", "btn-script-delete-cancel");
  }

  async function runScriptDelete() {
    const session = currentDialogSession("script-delete-dialog");
    if (deleting || !ownsDialog(session) || !pendingScriptDelete.length) return;
    deleting = true;
    const scripts = pendingScriptDelete;
    pendingScriptDelete = [];
    const { dialog } = session;
    const button = $("btn-script-delete-confirm");
    const controls = dialog.querySelectorAll("button");
    for (const control of controls) control.disabled = true;
    dialog.setAttribute("closedby", "none");
    setDialogBusy(dialog, true);
    let submitted = 0;
    const deleted = new Set();
    const failed = new Map();
    let interruption = "";
    let check = "";
    try {
      for (let i = 0; i < scripts.length; i += 200) {
        if (signal.aborted || !ownsDialog(session)) break;
        const ids = scripts.slice(i, i + 200).map((row) => row.id);
        button.textContent = `删除中… ${i} / ${scripts.length}`;
        submitted += ids.length;
        if (scripts.length === 1) {
          const result = await mutate(`/api/admin/scripts/${encodeURIComponent(ids[0])}`, { method: "DELETE" });
          if (result.ok !== true) throw new Error("未收到删除确认");
          deleted.add(ids[0]);
        } else {
          const result = await mutate("/api/admin/scripts/delete", { method: "POST", body: { ids } });
          if (!Array.isArray(result.deleted) || !Array.isArray(result.failed)) throw new Error("删除结果格式异常");
          const success = new Set(result.deleted);
          const errors = new Map(result.failed.map((item) => [item.id, item.error]));
          for (const id of ids) {
            if (success.has(id) === errors.has(id)) continue;
            if (success.has(id)) deleted.add(id);
            else failed.set(id, errors.get(id));
          }
          if (submitted !== deleted.size + failed.size) throw new Error("删除结果不完整");
        }
      }
    } catch (error) {
      interruption = error.message;
    } finally {
      if (!signal.aborted) {
        button.textContent = "正在核对列表…";
        for (const id of deleted) selectedScripts.delete(id);
        try {
          await loadScripts();
          check = "已重新核对列表";
        } catch (error) {
          indexScripts(scriptRows.filter((row) => !deleted.has(row.id)));
          renderScripts();
          check = `列表刷新失败，${error.message}，请手动刷新核对`;
        }
      }
      deleting = false;
      if (ownsDialog(session)) {
        dialog.setAttribute("closedby", "any");
        for (const control of controls) control.disabled = false;
        closeAdminDialog(dialog);
      }
    }
    const unknown = submitted - deleted.size - failed.size;
    const pending = scripts.length - submitted;
    const detail = interruption || failed.values().next().value;
    showStatus(`已确认删除 ${deleted.size} 本，已确认失败 ${failed.size} 本，已提交结果未知 ${unknown} 本，尚未提交 ${pending} 本。${detail ? detail + "。" : ""}${check}`,
      Boolean(detail || unknown || pending || check.includes("失败")));
  }
  window.addEventListener("beforeunload", (event) => {
    if (deleting) {
      event.preventDefault();
      event.returnValue = "";
    }
  }, { signal });
  $("script-search").oninput = coalesceFrame(renderScripts, () => scriptRows.length, signal);
  $("script-status").onchange = renderScripts;
  $("script-sort").onchange = renderScripts;
  $("script-source").onchange = renderScripts;
  $("script-pick-all").onchange = (event) => {
    for (const script of visibleScripts) {
      if (event.target.checked) selectedScripts.add(script.id); else selectedScripts.delete(script.id);
    }
    renderScriptSelection();
  };
  $("btn-script-select-all").onclick = () => {
    for (const script of visibleScripts) selectedScripts.add(script.id);
    renderScriptSelection();
  };
  $("btn-script-select-none").onclick = () => {
    selectedScripts.clear();
    renderScriptSelection();
  };
  $("btn-script-bulk-delete").onclick = () => confirmDeleteScripts(scriptRows.filter((s) => selectedScripts.has(s.id)));
  $("btn-script-delete-confirm").onclick = handle(runScriptDelete);
  $("script-era").onchange = renderScripts;
  $("script-genre").onchange = renderScripts;
  return { loadScripts };
}
