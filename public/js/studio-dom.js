// Children are DOM nodes or literal text, including all script and project data.
export function element(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  if (tag === "button") el.type = "button";
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== false && value != null) el.setAttribute(name, value === true ? "" : String(value));
  }
  el.append(...children.filter((child) => child != null));
  return el;
}

export const span = (cls, text = "") => element("span", { class: cls }, text);
export const action = (act, text, cls = "", attrs = {}) =>
  element("button", { "data-act": act, class: cls, ...attrs }, text);

export function choices(values, current, { follow = "跟随", label = (value) => value } = {}) {
  const selected = String(current ?? "");
  const fallback = selected && !values.some((value) => String(value) === selected)
    ? [new Option(`当前使用（${selected}，选项已不在库中）`, selected, true, true)] : [];
  return [new Option(follow, "", !selected, !selected), ...fallback, ...values.map((value) => {
    const active = String(value) === selected;
    return new Option(label(value), value, active, active);
  })];
}
