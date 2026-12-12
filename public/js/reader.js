import { roleColor } from "./roles.js?v=4";

const ALLOWED_IMG_ORIGINS = new Set(["https://static.aipiaxi.com", "https://img.baidu.com"]);

/** 只放行受信任图床 HTTPS、data:image/ 与非 /api/ 同源静态图,防止导入 HTML 借 <img> 探测本站接口 */
export function safeScriptImageSrc(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (/^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,/i.test(value)) return value;
  try {
    const url = new URL(value, location.href);
    if (url.origin === location.origin) {
      return url.pathname.startsWith("/api/") ? "" : url.href;
    }
    return url.protocol === "https:" && ALLOWED_IMG_ORIGINS.has(url.origin) ? url.href : "";
  } catch {
    return "";
  }
}

/**
 * 渲染正文，同时保留段落索引、顶层列表项与折叠组内的段落顺序。
 */
export function renderScript(container, doc) {
  container.textContent = "";
  const lineEls = new Map();
  const paragraphs = new Map();
  const blocks = [];
  const folded = new Map();
  const colorOf = new Map(doc.roles.map((r) => [r.name, roleColor(r.colorIndex)]));
  // 角色名列宽取主要角色里最长的名字(2–4 字),台词起始位置对齐;更长的名字自然顶开
  const nameLen = (name) => [...name].length;
  const mainRoles = doc.roles.filter((r) => !r.voiceEffect);
  const roleCh = Math.min(4, Math.max(2, ...(mainRoles.length ? mainRoles : doc.roles).map((r) => nameLen(r.name))));
  container.style.setProperty("--role-w", `${roleCh}em`);
  // 制作信息(编剧/CV 名单、版权、招募群等)只在显示层收进一行可展开的折叠;段落和编号不变。
  // ranges 已按起始段号升序且互不重叠，用游标推进将查找复杂度从 O(P × R) 降为 O(P + R)。
  const clutterRanges = Array.isArray(doc.clutter?.ranges) ? doc.clutter.ranges : [];
  let clutterCursor = 0;
  const rangeOf = (index) => {
    while (clutterCursor < clutterRanges.length && clutterRanges[clutterCursor].end < index) clutterCursor++;
    const cur = clutterRanges[clutterCursor];
    return cur && index >= cur.start && index <= cur.end ? cur : null;
  };
  const cues = document.createElement("ol");
  cues.className = "script-cues";
  cues.setAttribute("role", "list");
  cues.setAttribute("aria-label", "剧本演绎顺序");
  function appendCue(element) {
    const item = document.createElement("li");
    item.append(element);
    cues.append(item);
    blocks.push(item);
  }
  let fold = null;

  for (const p of doc.paragraphs) {
    // 原文里的空标题/空行只会在版面上留一块空白
    if (!["dialogue", "image", "boundary"].includes(p.type) && !String(p.text ?? "").trim()) continue;
    let el;
    switch (p.type) {
      case "dialogue": {
        // 外层 line-block 把台词和后续插入的标注绑在一起,打印分页时不被拆开
        const line = document.createElement("div");
        line.className = "dialogue para";
        line.dataset.role = p.role ?? "";
        line.dataset.pid = p.id;
        {
          const c = colorOf.get(p.role);
          line.style.color = c ?? "inherit";
          // 「我的角色」胶囊底色/描边环派生自此角色名色(浅 tint),未选中时不用
          if (c) line.style.setProperty("--role-c", c);
        }
        const role = document.createElement("span");
        role.className = "role";
        role.textContent = p.role ?? "?";
        const text = document.createElement("span");
        text.className = "text";
        text.style.color = "var(--ink)";
        if (p.voiceEffect) {
          // "音"标记融入台词开头,随台词一起换行,下方不留空
          const v = document.createElement("span");
          v.className = "voice-tag";
          v.textContent = "音";
          v.title = "预录人声音效";
          v.setAttribute("aria-label", "预录人声音效");
          text.append(v);
        }
        if (p.cue) {
          const cue = document.createElement("span");
          cue.className = "cue";
          cue.textContent = p.cue;
          cue.title = `BGM ${p.cue} 处播放`;
          text.append(cue);
        }
        appendOriginalText(text, p);
        line.append(role);
        line.append(text);
        lineEls.set(p.id, line);
        el = document.createElement("div");
        el.className = "line-block";
        el.append(line);
        break;
      }
      case "cast": {
        el = document.createElement("div");
        el.className = "cast para";
        const name = document.createElement("span");
        name.className = "cast-name";
        name.textContent = p.role ?? "";
        name.style.color = colorOf.get(p.role) ?? "var(--ink)";
        const desc = document.createElement("span");
        desc.className = "cast-desc";
        desc.textContent = p.text;
        el.append(name, desc);
        break;
      }
      case "narration": {
        el = document.createElement("p");
        el.className = "narration para" + (p.align === "center" ? " center" : "");
        appendOriginalText(el, p);
        break;
      }
      case "sound": {
        el = document.createElement("p");
        el.className = "para";
        el.append(cuePill("pill", "音效", p.text));
        break;
      }
      case "bgm": {
        el = document.createElement("p");
        el.className = "para";
        const pill = cuePill("pill bgm", "BGM", p.text);
        pill.dataset.bgmText = p.text;
        el.append(pill);
        break;
      }
      case "announce": {
        el = document.createElement("div");
        el.className = "announce para";
        el.textContent = p.text;
        break;
      }
      case "prelude": {
        el = document.createElement("div");
        el.className = "prelude para";
        el.textContent = p.text;
        break;
      }
      case "lyrics": {
        el = document.createElement("div");
        el.className = "lyrics para";
        el.textContent = p.text;
        break;
      }
      case "heading": {
        el = document.createElement("h3");
        el.className = "heading para";
        el.textContent = p.text;
        break;
      }
      case "emphasis": {
        el = document.createElement("p");
        el.className = "para";
        const mark = document.createElement("mark");
        mark.textContent = p.text;
        el.append(mark);
        break;
      }
      case "image": {
        if (!p.src) continue;
        el = document.createElement("p");
        el.className = "para";
        const safeSrc = safeScriptImageSrc(p.src);
        if (!safeSrc) {
          const ph = document.createElement("span");
          ph.className = "script-img-fallback";
          ph.textContent = "[插图地址不受支持]";
          el.append(ph);
          break;
        }
        const img = document.createElement("img");
        img.className = "script-img";
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        img.alt = "剧本插图";
        img.src = safeSrc;
        // 保留段落节点(含 data-paragraph-index),坏图只换占位,避免证据跳转失效。
        img.onerror = () => {
          const ph = document.createElement("span");
          ph.className = "script-img-fallback";
          ph.textContent = "[插图加载失败]";
          img.replaceWith(ph);
        };
        el.append(img);
        break;
      }
      case "boundary": {
        el = document.createElement("hr");
        el.className = "boundary";
        break;
      }
      default:
        continue;
    }
    // 分析证据使用稳定的正文 #index 定位；所有可见段落都可被点击跳转，不只台词。
    el.dataset.paragraphIndex = String(p.index);
    paragraphs.set(p.index, el);
    const range = rangeOf(p.index);
    if (!range) {
      fold = null;
      appendCue(el);
      continue;
    }
    if (!fold || fold.range !== range) {
      const details = document.createElement("details");
      details.className = "clutter-fold";
      const summary = document.createElement("summary");
      summary.className = "clutter-summary";
      details.append(summary);
      appendCue(details);
      folded.set(details, []);
      fold = { range, details, summary, count: 0 };
    }
    fold.details.append(el);
    folded.get(fold.details).push(el);
    if (p.type !== "boundary") fold.count++;
    fold.summary.textContent = `制作信息 · ${fold.count} 段`;
  }
  if (cues.childElementCount) container.append(cues);
  return { lineEls, paragraphs, blocks, folded };
}

function appendOriginalText(el, paragraph) {
  const { text, inlineCues = [] } = paragraph;
  let cursor = 0;
  for (const { start, end, kind } of inlineCues) {
    el.append(text.slice(cursor, start));
    const cue = document.createElement("span");
    cue.className = "original-cue original-" + kind;
    cue.textContent = text.slice(start, end);
    el.append(cue);
    cursor = end;
  }
  el.append(text.slice(cursor));
}

function cuePill(className, label, text) {
  const pill = document.createElement("span");
  pill.className = className;
  // 原文已写「BGM1」「音效:…」时不再重复加类别标签
  if (!text.trim().toUpperCase().startsWith(label.toUpperCase())) {
    const kind = document.createElement("span");
    kind.className = "pill-kind";
    kind.textContent = label;
    pill.append(kind);
  }
  pill.append(document.createTextNode(text));
  return pill;
}

/** 应用"我的角色"高亮,返回命中的台词元素数组供「我的下一句」O(log N) 二分检索 */
export function applyMyRoles(container, myRoles, lineEls = null) {
  const mineSet = new Set(myRoles);
  const mineLines = [];
  const list = lineEls ? lineEls.values() : container.querySelectorAll(".dialogue");
  for (const el of list) {
    const mine = mineSet.has(el.dataset.role);
    if (el.classList.contains("mine") !== mine) {
      el.classList.toggle("mine", mine);
      el.parentElement?.classList.toggle("is-mine", mine);
    }
    if (mine) mineLines.push(el);
  }
  document.body.classList.toggle("has-mine", mineLines.length > 0);
  return mineLines;
}
