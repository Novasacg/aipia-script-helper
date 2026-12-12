import { closeModal, openModal, wireModalDialog } from "./dialog.js?v=6";

/**
 * 后台「示范朗读」的声音挑选窗口:声音库有几百上千个,下拉框找不动。
 * 这里可以搜索,按性别/年龄/语言/口音/语气/来源筛选,听官方样音或合成一句中文试读。
 * 单选(默认声音)选中即关;多选(音色库)加入后不关,加满为止。关闭时 Promise 兑现。
 */
export const TTS_GENDER = { male: "男", female: "女", neutral: "中性" };
export const TTS_AGE = { child: "儿童", young: "青年", middle_aged: "中年", old: "老年" };
const AGE_ORDER = ["child", "young", "middle_aged", "old"];
export const TTS_TONE = {
  warm: "温暖", calm: "沉稳", bright: "明亮", gentle: "温柔", energetic: "有活力", authoritative: "威严",
  sincere: "真诚", weary: "疲惫", precise: "利落", refined: "优雅", urgent: "急切", friendly: "亲切",
  articulate: "清晰", steady: "平稳", playful: "俏皮", compassionate: "体贴", reflective: "沉思",
  measured: "克制", rhythmic: "有节奏", passionate: "热情",
};
export const TTS_ACCENT = {
  mandarin_beijing: "京腔", mandarin_taiwan: "台湾腔", cantonese: "粤语", mandarin_sichuan: "四川话",
  mandarin_northeastern: "东北话", mandarin_shanghai: "上海话", mandarin_shaanxi: "陕西话", mandarin_henan: "河南话",
  mandarin_guangdong: "广东普通话", mandarin_yunnan: "云南话",
};
/** 声音库标的主要用途 */
export const TTS_CATEGORY = {
  roleplay: "角色扮演", animation: "动画", cinematic: "影视", gaming: "游戏", narration: "旁白叙述",
  podcast: "播客", "social-media": "短视频", learning: "教学", "support-agents": "客服", "ads-brand": "广告",
  stylized: "风格化", wellness: "疗愈",
};
/** 一次最多画多少行:再多就让人用搜索/筛选缩小范围 */
const MAX_ROWS = 150;

const languageNames = (() => {
  try {
    return new Intl.DisplayNames(["zh-CN"], { type: "language" });
  } catch {
    return null;
  }
})();

export function languageLabel(code) {
  if (!code) return "其他语言";
  try {
    return languageNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

/** 列表里非中文的声音带 otherLanguage 标记;其余按中文算 */
const languageKey = (v) => (v.otherLanguage ? v.languageCode || "other" : "zh");

export function voiceTraits(v) {
  return [
    v.voiceType === "personal" ? "我的声音" : "",
    v.otherLanguage ? languageLabel(v.languageCode) : "",
    TTS_GENDER[v.gender] ?? "",
    TTS_AGE[v.age] ?? "",
    TTS_ACCENT[v.accent] ?? "",
    ...(v.tone ?? []).map((tone) => TTS_TONE[tone] ?? tone),
  ].filter(Boolean);
}

export function voiceLabel(v) {
  const traits = voiceTraits(v);
  return traits.length ? `${v.name} · ${traits.join(" · ")}` : v.name;
}

const FILTERS = [
  { key: "gender", all: "全部性别", of: (v) => [v.gender], label: (k) => TTS_GENDER[k] ?? k, order: Object.keys(TTS_GENDER) },
  { key: "age", all: "全部年龄", of: (v) => [v.age], label: (k) => TTS_AGE[k] ?? k, order: AGE_ORDER },
  { key: "lang", all: "全部语言", of: (v) => [languageKey(v)], label: (k) => (k === "zh" ? "中文" : languageLabel(k === "other" ? "" : k)), order: ["zh"] },
  { key: "accent", all: "全部口音", of: (v) => [v.accent], label: (k) => TTS_ACCENT[k] ?? k, order: Object.keys(TTS_ACCENT) },
  { key: "category", all: "全部用途", of: (v) => [v.category], label: (k) => TTS_CATEGORY[k] ?? k, order: Object.keys(TTS_CATEGORY) },
  { key: "tone", all: "全部语气", of: (v) => v.tone ?? [], label: (k) => TTS_TONE[k] ?? k, order: Object.keys(TTS_TONE) },
  { key: "source", all: "全部来源", of: (v) => [v.voiceType === "personal" ? "personal" : "default"], label: (k) => (k === "personal" ? "我的声音" : "官方声音库"), order: ["personal", "default"] },
];

let seq = 0;

/**
 * @param {object} options
 * @param {string} options.title
 * @param {object[]} options.voices 声音列表(按想展示的顺序)
 * @param {string[]} [options.chosen] 已选的 voice_id
 * @param {boolean} [options.multi] 多选:加入后不关
 * @param {number} [options.max] 多选上限(含已选)
 * @param {(v: object) => void} options.onPick
 * @param {(v: object) => void} [options.onRemove] 多选模式下的移出回调(撤销刚加入的音色)
 * @param {() => void} [options.onClose] 关闭窗口回调(可用于停止正在播放的试听音频)
 * @param {(v: object, kind: "sample" | "synth", setStatus: (text: string, ok?: boolean | null) => void) => Promise<void>} [options.onPreview]
 */
export function openVoicePicker({ title, voices, chosen = [], multi = false, max = Infinity, onPick, onRemove, onClose, onPreview }) {
  return new Promise((resolve) => {
    const id = `voice-picker-${++seq}`;
    const picked = new Set(chosen);
    const rendered = new Map();
    let rows = [];
    const haystacks = new Map(voices.map((v) => [v, [
      v.name, v.voiceId, v.description ?? "", ...voiceTraits(v), TTS_CATEGORY[v.category] ?? "", v.category ?? "",
      v.gender ?? "", v.age ?? "", v.accent ?? "", ...(v.tone ?? []), v.languageCode ?? "",
      v.otherLanguage ? "" : "中文",
    ].join(" ").toLowerCase()]));

    const dialog = document.createElement("dialog");
    dialog.className = "admin-dialog voice-picker";
    dialog.setAttribute("aria-labelledby", `${id}-title`);
    dialog.innerHTML = `
      <div class="dialog-head"><h2 id="${id}-title"></h2><button type="button" class="dialog-close ghost" aria-label="关闭" data-close>×</button></div>
      <div class="vp-tools">
        <input type="search" class="vp-search" autocomplete="off" spellcheck="false" placeholder="搜名字、描述、语气、口音…">
        <div class="vp-filters" id="${id}-filters" data-open="false"></div>
        <div class="vp-meta">
          <span class="vp-count" role="status" aria-live="polite"></span>
          <button type="button" class="ghost mini vp-filter-toggle" aria-expanded="false" aria-controls="${id}-filters">筛选</button>
          <button type="button" class="link vp-reset">清空筛选</button>
        </div>
      </div>
      <div class="dialog-body vp-body"><ul class="vp-list"></ul><p class="vp-more field-note" hidden></p><div class="vp-more-actions" hidden><button type="button" class="ghost mini vp-load-more">显示更多</button></div></div>
      <div class="dialog-foot"><p class="vp-status probe-result" role="status"></p><button type="button" data-close></button></div>`;
    dialog.querySelector("h2").textContent = title;
    const done = dialog.querySelector(".dialog-foot [data-close]");
    done.textContent = multi ? "完成" : "取消";
    if (!multi) done.className = "ghost";
    const search = dialog.querySelector(".vp-search");
    search.setAttribute("aria-label", "搜索声音");
    const list = dialog.querySelector(".vp-list");
    list.setAttribute("aria-label", "声音");
    const count = dialog.querySelector(".vp-count");
    const more = dialog.querySelector(".vp-more");
    const moreActions = dialog.querySelector(".vp-more-actions");
    const loadMoreBtn = dialog.querySelector(".vp-load-more");
    const filterToggle = dialog.querySelector(".vp-filter-toggle");
    const status = dialog.querySelector(".vp-status");

    const compact = matchMedia("(max-width: 560px), (max-height: 500px)");
    const selects = new Map();
    const filterBox = dialog.querySelector(".vp-filters");
    for (const filter of FILTERS) {
      const counts = new Map();
      for (const v of voices) for (const k of filter.of(v)) if (k) counts.set(k, (counts.get(k) ?? 0) + 1);
      if (!counts.size) continue;
      const keys = [...counts.keys()].sort((a, b) => {
        const ia = filter.order.indexOf(a);
        const ib = filter.order.indexOf(b);
        return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || filter.label(a).localeCompare(filter.label(b), "zh-CN");
      });
      const select = document.createElement("select");
      select.setAttribute("aria-label", filter.all.replace("全部", ""));
      select.append(new Option(filter.all, ""));
      for (const k of keys) select.append(new Option(`${filter.label(k)}(${counts.get(k)})`, k));
      filterBox.append(select);
      selects.set(filter, select);
    }

    const setStatus = (text, ok = null) => {
      status.textContent = text || "";
      status.className = "vp-status probe-result" + (ok === true ? " ok" : ok === false ? " err" : "");
    };

    const matches = () => {
      const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      return voices.filter((v) => {
        for (const [filter, select] of selects) if (select.value && !filter.of(v).includes(select.value)) return false;
        const hay = haystacks.get(v);
        return terms.every((term) => hay.includes(term));
      });
    };

    const actionButton = (text, label, onClick) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ghost mini";
      button.textContent = text;
      button.setAttribute("aria-label", label);
      button.onclick = onClick;
      return button;
    };

    const row = (v) => {
      const li = document.createElement("li");
      li.className = "vp-row";
      const main = document.createElement("div");
      main.className = "vp-main";
      const name = document.createElement("div");
      name.className = "vp-name";
      name.append(Object.assign(document.createElement("strong"), { textContent: v.name }));
      const traits = voiceTraits(v);
      if (TTS_CATEGORY[v.category]) traits.push(`适合${TTS_CATEGORY[v.category]}`);
      main.append(name);
      if (traits.length) main.append(Object.assign(document.createElement("div"), { className: "vp-traits", textContent: traits.join(" · ") }));
      if (v.description) main.append(Object.assign(document.createElement("div"), { className: "vp-desc", textContent: v.description, title: v.description }));

      const actions = document.createElement("div");
      actions.className = "vp-actions";
      const preview = (kind) => async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await onPreview(v, kind, setStatus);
        } finally {
          button.disabled = false;
        }
      };
      if (typeof onPreview === "function" && v.previewUrl) {
        const sample = actionButton("▶ 样音", `听 ${v.name} 的官方样音`, preview("sample"));
        sample.title = "声音库自带的样音,不花额度";
        actions.append(sample);
      }
      if (typeof onPreview === "function") {
        const synth = actionButton("试读中文", `用 ${v.name} 试读一句中文`, preview("synth"));
        synth.title = "合成一句中文样句,约 4 个额度";
        actions.append(synth);
      }

      const pick = actionButton("", `${multi ? "加入" : "选择"} ${v.name}`, () => {
        if (!multi) {
          onPick(v);
          closeModal(dialog);
          return;
        }
        picked.add(v.voiceId);
        onPick(v);
        setStatus(picked.size >= max ? `✓ 已加入「${v.name}」,已满 ${max} 个` : `✓ 已加入「${v.name}」`, true);
        syncSelection(v.voiceId, picked.size === max);
        (li.querySelector(".vp-remove:not([hidden])") ?? li.nextElementSibling?.querySelector(".vp-pick:not(:disabled)") ?? done).focus();
      });
      actions.append(pick);
      let remove = null;
      if (multi && onRemove) {
        remove = actionButton("移出", `移出 ${v.name}`, () => {
          picked.delete(v.voiceId);
          onRemove(v);
          setStatus(`已移出「${v.name}」`);
          syncSelection(v.voiceId, picked.size === max - 1);
          pick.focus();
        });
        remove.className = "ghost mini vp-remove";
        actions.append(remove);
      }
      li.dataset.voice = v.voiceId;
      li.append(main, actions);
      rendered.set(v.voiceId, { pick, remove });
      syncSelection(v.voiceId);
      return li;
    };

    function syncSelection(id, limitChanged = false) {
      const full = multi && picked.size >= max;
      const update = (key, { pick, remove }) => {
        const has = picked.has(key);
        pick.textContent = has ? (multi ? "已加入" : "当前") : full ? "已满" : multi ? "加入" : "选这个";
        pick.className = `${has || full ? "ghost " : ""}mini vp-pick`;
        pick.disabled = has || full;
        if (remove) remove.hidden = !has;
      };
      if (limitChanged) {
        for (const [key, controls] of rendered) if (key === id || !picked.has(key)) update(key, controls);
      } else update(id, rendered.get(id));
    }

    const syncFilterToggle = () => {
      let active = 0;
      for (const select of selects.values()) if (select.value) active++;
      const open = filterBox.dataset.open === "true";
      filterToggle.textContent = active ? `筛选 (${active})` : open ? "收起筛选" : "筛选";
      filterToggle.setAttribute("aria-expanded", String(open));
      filterToggle.hidden = selects.size === 0;
    };

    function render(append = false) {
      if (!append) {
        rows = matches();
        rendered.clear();
        list.replaceChildren();
      }
      const start = list.childElementCount;
      const shown = Math.min(rows.length, start + MAX_ROWS);
      const fragment = document.createDocumentFragment();
      for (let i = start; i < shown; i++) fragment.append(row(rows[i]));
      list.append(fragment);
      count.textContent = rows.length === voices.length ? `共 ${voices.length} 个` : `找到 ${rows.length} 个 / 共 ${voices.length} 个`;
      const remaining = rows.length - shown;
      more.hidden = remaining <= 0;
      moreActions.hidden = remaining <= 0;
      more.textContent = `只显示前 ${shown} 个,还有 ${remaining} 个:输入关键词或加筛选条件缩小范围。`;
      loadMoreBtn.textContent = `再显示 ${Math.min(MAX_ROWS, remaining)} 个`;
      if (!rows.length) list.append(Object.assign(document.createElement("li"), { className: "vp-empty", textContent: "没有符合条件的声音,换个关键词或清空筛选试试。" }));
      syncFilterToggle();
    }

    const resetPageAndRender = () => render();
    const syncLayout = () => {
      filterBox.dataset.open = String(!compact.matches);
      syncFilterToggle();
    };
    compact.addEventListener("change", syncLayout);
    syncLayout();
    search.addEventListener("input", resetPageAndRender);
    filterBox.addEventListener("change", resetPageAndRender);
    filterToggle.onclick = () => {
      filterBox.dataset.open = filterBox.dataset.open === "true" ? "false" : "true";
      syncFilterToggle();
    };
    loadMoreBtn.onclick = () => {
      const prevCount = list.childElementCount;
      render(true);
      list.children[prevCount]?.querySelector("button")?.focus({ preventScroll: true });
    };
    dialog.querySelector(".vp-reset").onclick = () => {
      search.value = "";
      for (const select of selects.values()) select.value = "";
      render();
      search.focus();
    };
    dialog.querySelectorAll("[data-close]").forEach((button) => { button.onclick = () => closeModal(dialog); });
    wireModalDialog(dialog, { onClose() {
      compact.removeEventListener("change", syncLayout);
      onClose?.();
      dialog.remove();
      resolve();
    } });

    render();
    openModal(dialog, { focusEl: search });
  });
}
