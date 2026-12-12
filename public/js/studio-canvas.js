import { element as h, span, action } from "./studio-dom.js?v=2";

function setText(el, value) {
  if (el.textContent !== value) el.textContent = value;
}

export function setPlayButton(button, playing, label) {
  button.setAttribute("aria-label", (playing ? "停止" : "听") + label);
  setText(button, playing ? "■" : "▶");
}

function lineCard(pid) {
  const play = action("play", "▶", "play");
  const who = span("who"), text = span("text"), dots = span("dots"), status = span("st");
  const edited = h("span", { class: "edited", title: "这句有逐句设置" }, "改");
  const lock = h("span", { class: "lock", title: "已锁定" }, "锁");
  const main = h("button", { class: "line-main" }, who, text, h("span", { class: "meta" }, edited, dots, lock, status));
  const el = h("div", { class: "line", "data-pid": pid }, play, main);
  return { el, play, main, who, text, edited, lock, status, dots, signature: null };
}

function patchLine(card, line, state, status) {
  const selected = state.selected.has(line.pid);
  const playing = state.player?.pid === line.pid;
  const focused = state.focus?.kind === "line" && state.focus.id === line.pid;
  const color = (state.roleColors.get(line.role) ?? 0) % 10;
  const text = line.overrides.text ?? line.text;
  const edited = Boolean(Object.keys(line.overrides).length);
  const signature = [selected, playing, focused, color, text, edited, line.role, line.index, line.status,
    line.synthesizing, line.error, line.locked, line.selected,
    ...line.takes.map((take) => (take.id === line.selected ? 2 : 0) + Number(!!take.current))];
  if (card.signature?.length === signature.length && signature.every((value, i) => value === card.signature[i])) return;
  card.signature = signature;
  const { el, play, main, dots } = card;
  const classes = ["line", "st-" + (line.synthesizing ? "busy" : line.status)];
  if (selected) classes.push("selected");
  if (focused) classes.push("focused");
  if (line.locked) classes.push("locked");
  if (playing) classes.push("playing");
  const className = classes.join(" ");
  if (el.className !== className) el.className = className;
  el.style.setProperty("--role-c", `var(--role-${color})`);
  play.disabled = !line.selected;
  setPlayButton(play, playing, `第 ${line.index} 段`);
  main.setAttribute("aria-pressed", String(selected));
  setText(card.who, line.role);
  setText(card.text, text);
  card.edited.hidden = !edited;
  card.lock.hidden = !line.locked;
  setText(card.status, status.icon);
  card.status.title = line.error ? `${status.label}:${line.error}` : status.label;
  while (dots.childElementCount > line.takes.length) dots.lastElementChild.remove();
  line.takes.forEach((take, i) => {
    const dot = dots.children[i] ?? dots.appendChild(span("dot"));
    dot.classList.toggle("on", take.id === line.selected);
    dot.classList.toggle("old", !take.current);
    dot.title = `版本 ${String.fromCharCode(65 + i)}${take.current ? "" : "(旧设置)"}`;
  });
}

function sceneCard(id) {
  return h("section", { class: "scene", "data-scene": id },
    h("header", { class: "scene-head", "data-drag": "scene" },
      h("strong"), span("hint"), span("grow"), action("synth-scene", "合成本场", "link"),
      action("collapse", "", "link")), h("div", { class: "scene-body" }));
}

function nodeCard(node) {
  const style = node.type === "style";
  return h("section", { class: "node " + node.type, "data-node": node.id },
    h("header", { class: "node-head", "data-drag": "node" },
      h("button", { class: "node-select" }, span("kind", style ? "风格" : "成品"), h("strong"))),
    h("div", { class: "node-body" }, h("div", { class: "summary" }),
      style ? h("div", { class: "hint" }) : action("export", "导出整本", "full")));
}

function reconcile(parent, children) {
  const keep = new Set(children);
  for (const el of Array.from(parent.children)) if (!keep.has(el)) el.remove();
  children.forEach((el, i) => {
    if (el !== parent.children[i]) parent.insertBefore(el, parent.children[i] ?? null);
  });
}

export function createCanvasLayer(layer, { statusOf, paramSummary, fmtTime, fmtDuration, sceneWidth }) {
  let signature;
  let scenes = new Map(), lines = new Map(), nodes = new Map();
  let groups = new Map();
  function position(el, pos, dragging) {
    if (el === dragging) return;
    el.style.left = pos.x + "px";
    el.style.top = pos.y + "px";
  }
  function patchLines(state, pids) {
    for (const pid of pids) {
      const card = lines.get(pid);
      const line = state.lines.get(pid);
      if (card && line) patchLine(card, line, state, statusOf(line));
    }
  }
  function updateSceneCount(el, group) {
    const ready = group.filter((line) => line.status === "ready").length;
    setText(el.querySelector(".hint"), `${group.length} 句 · 就绪 ${ready}`);
  }
  function patchSceneCounts(state, changed) {
    const affected = new Set();
    for (const pid of changed) affected.add(state.lines.get(pid)?.sceneId);
    for (const id of affected) {
      if (groups.has(id)) updateSceneCount(scenes.get(id), groups.get(id));
    }
  }
  function patch(state, dragging) {
    groups = new Map(state.view.scenes.map((scene) => [scene.id, []]));
    for (const line of state.view.lines) groups.get(line.sceneId)?.push(line);
    const topology = JSON.stringify([
      [...groups].map(([id, group]) => [id, !!state.canvas.scenes[id].collapsed, group.map((l) => l.pid)]),
      state.canvas.nodes.map((node) => [node.id, node.type]),
    ]);
    if (topology !== signature) {
      const active = document.activeElement;
      const nextLines = new Map();
      scenes = new Map([...groups].map(([id, group]) => {
        const el = scenes.get(id) ?? sceneCard(id);
        const visible = state.canvas.scenes[id].collapsed ? [] : group;
        reconcile(el.querySelector(".scene-body"), visible.map(({ pid }) => {
          const card = lines.get(pid) ?? lineCard(pid);
          nextLines.set(pid, card);
          return card.el;
        }));
        return [id, el];
      }));
      lines = nextLines;
      const activeNode = active?.closest(".node")?.dataset.node;
      nodes = new Map(state.canvas.nodes.map((node) => {
        const el = nodes.get(node.id);
        return [node.id, el?.classList.contains(node.type) ? el : nodeCard(node)];
      }));
      reconcile(layer, [...scenes.values(), ...nodes.values()]);
      if (document.activeElement !== active) {
        const target = active?.isConnected ? active : nodes.get(activeNode)?.querySelector(".node-select");
        target?.focus({ preventScroll: true });
      }
      signature = topology;
    }
    for (const scene of state.view.scenes) {
      const el = scenes.get(scene.id);
      const group = groups.get(scene.id);
      const pos = state.canvas.scenes[scene.id];
      position(el, pos, dragging);
      el.style.width = sceneWidth + "px";
      el.classList.toggle("collapsed", !!pos.collapsed);
      setText(el.querySelector("strong"), scene.title);
      updateSceneCount(el, group);
      el.querySelector('[data-act="synth-scene"]').disabled = !state.view.tts.enabled;
      const collapse = el.querySelector('[data-act="collapse"]');
      collapse.setAttribute("aria-label", pos.collapsed ? "展开" : "折叠");
      collapse.setAttribute("aria-expanded", String(!pos.collapsed));
      setText(collapse, pos.collapsed ? "▸" : "▾");
      if (!pos.collapsed) for (const line of group) patchLine(lines.get(line.pid), line, state, statusOf(line));
    }
    const counts = new Map();
    for (const edge of state.canvas.edges) counts.set(edge.from, (counts.get(edge.from) ?? 0) + 1);
    for (const node of state.canvas.nodes) {
      const el = nodes.get(node.id);
      position(el, node, dragging);
      const focused = state.focus?.kind === "node" && state.focus.id === node.id;
      el.classList.toggle("focused", focused);
      el.querySelector(".node-select").setAttribute("aria-pressed", String(focused));
      const body = el.querySelector(".summary");
      if (node.type === "style") {
        setText(el.querySelector("strong"), node.name);
        const summary = paramSummary(node.params);
        setText(body, summary || "还没设参数");
        body.classList.toggle("hint", !summary);
        setText(body.nextElementSibling, `连着 ${counts.get(node.id) ?? 0} 处`);
      } else {
        setText(el.querySelector("strong"), "整本");
        const latest = state.view.exports[0];
        body.classList.toggle("hint", !latest);
        setText(body, latest ? `${fmtTime(latest.createdAt)} 导出 · ${fmtDuration(latest.duration)} · ${latest.lines} 句${latest.missing.length ? ` · 缺 ${latest.missing.length} 句` : ""}` : "还没导出过");
      }
    }
  }
  function reset() {
    signature = undefined;
    scenes = new Map();
    lines = new Map();
    nodes = new Map();
    groups = new Map();
  }
  return Object.assign(patch, {
    reset,
    patchLines,
    patchSceneCounts,
    lineElement: (pid) => lines.get(pid)?.el,
    nodeElement: (id) => nodes.get(id),
    sceneHead: (id) => scenes.get(id)?.firstElementChild,
  });
}
