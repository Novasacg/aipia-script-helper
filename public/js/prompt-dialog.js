import { askInput } from "./dialog.js?v=6";
export { askConfirm, askInput, askPassword } from "./dialog.js?v=6";

/** 确定返回建议文本(可留空),取消返回 null。 */
export function askHint({ title = "重新生成", desc = "", placeholder = "", confirmText = "重新生成" } = {}) {
  return askInput({ title, message: desc, placeholder, confirmLabel: confirmText, multiline: true, ariaLabel: "补充改进建议" });
}
