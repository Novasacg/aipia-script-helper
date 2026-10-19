// Theme and print palettes are defined together in app.css.
export const roleColor = (colorIndex) => `var(--role-${((colorIndex % 10) + 10) % 10})`;

/** 渲染角色 chips;点击或按 Enter/Space 切换"我的角色"(可多选) */
export function renderRoleChips(container, roles, myRoles, onToggle) {
  container.textContent = "";
  for (const role of roles) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "role-chip" + (myRoles.includes(role.name) ? " mine" : "");
    chip.style.color = roleColor(role.colorIndex);
    // 只设底色:简写 background 会把 CSS 里的 background-clip(触屏收窄胶囊视觉)重置掉
    chip.style.backgroundColor = `color-mix(in srgb, ${roleColor(role.colorIndex)} 10%, var(--surface))`;
    chip.textContent = `${role.name} (${role.lineCount})`;
    chip.setAttribute("aria-pressed", String(myRoles.includes(role.name)));
    chip.onclick = () => onToggle(role.name);
    container.appendChild(chip);
  }
}
