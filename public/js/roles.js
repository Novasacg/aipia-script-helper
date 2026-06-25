const PALETTE = [
  "#b06a52", "#5a7e9c", "#4f8068", "#8e6188", "#a8854c",
  "#5b8389", "#7d6fa6", "#8a7350", "#6f8550", "#9c6f82",
];

export const roleColor = (colorIndex) => PALETTE[colorIndex % PALETTE.length];

/** 渲染角色 chips;点击切换"我的角色"(可多选) */
export function renderRoleChips(container, roles, myRoles, onToggle) {
  container.textContent = "";
  for (const role of roles) {
    const chip = document.createElement("span");
    chip.className = "role-chip" + (myRoles.includes(role.name) ? " mine" : "");
    chip.style.color = roleColor(role.colorIndex);
    chip.style.background = roleColor(role.colorIndex) + "1a";
    chip.textContent = `${role.name} (${role.lineCount})`;
    chip.onclick = () => onToggle(role.name);
    container.appendChild(chip);
  }
}
