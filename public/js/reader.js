import { roleColor } from "./roles.js";

/**
 * 渲染 ScriptDoc 到容器;返回 { lineEls: Map<段落id, 台词行元素> } 供标注注入。
 */
export function renderScript(container, doc) {
  container.textContent = "";
  const lineEls = new Map();
  const colorOf = new Map(doc.roles.map((r) => [r.name, roleColor(r.colorIndex)]));

  for (const p of doc.paragraphs) {
    let el;
    switch (p.type) {
      case "dialogue": {
        // 外层 line-block 把台词和后续插入的标注绑在一起,打印分页时不被拆开
        const line = document.createElement("div");
        line.className = "dialogue para";
        line.dataset.role = p.role ?? "";
        line.dataset.pid = p.id;
        line.style.color = colorOf.get(p.role) ?? "inherit";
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
        text.append(document.createTextNode(p.text));
        line.append(role);
        line.append(text);
        lineEls.set(p.id, line);
        el = document.createElement("div");
        el.className = "line-block";
        el.append(line);
        break;
      }
      case "narration": {
        el = document.createElement("p");
        el.className = "narration para" + (p.align === "center" ? " center" : "");
        el.textContent = p.text;
        break;
      }
      case "sound": {
        el = document.createElement("p");
        el.className = "para";
        const pill = document.createElement("span");
        pill.className = "pill";
        pill.textContent = `🔊 ${p.text}`;
        el.append(pill);
        break;
      }
      case "bgm": {
        el = document.createElement("p");
        el.className = "para";
        const pill = document.createElement("span");
        pill.className = "pill bgm";
        pill.textContent = `🎵 ${p.text}`;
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
        const img = document.createElement("img");
        img.className = "script-img";
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        img.src = p.src;
        img.onerror = () => el.remove();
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
    container.appendChild(el);
  }
  return { lineEls };
}

/** 应用"我的角色"高亮 */
export function applyMyRoles(container, myRoles) {
  let any = false;
  for (const el of container.querySelectorAll(".dialogue")) {
    const mine = myRoles.includes(el.dataset.role);
    el.classList.toggle("mine", mine);
    if (mine) any = true;
  }
  document.body.classList.toggle("has-mine", any);
}
