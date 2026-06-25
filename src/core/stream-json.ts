/**
 * 增量解析流式输出中的 JSON 数组元素:模型输出 {"annotations":[{...},{...}]},
 * 每当一个顶层对象闭合就立刻回调,无需等整段 JSON 结束。
 * 跟踪字符串/转义状态,花括号出现在字符串值里不会误判。
 */
export class StreamArrayParser {
  private buf = "";
  private pos = 0;
  private inArray = false;
  private readonly onObject: (obj: unknown) => void;

  constructor(onObject: (obj: unknown) => void) {
    this.onObject = onObject;
  }

  feed(delta: string): void {
    this.buf += delta;
    if (!this.inArray) {
      const i = this.buf.indexOf("[");
      if (i < 0) return;
      this.inArray = true;
      this.pos = i + 1;
    }
    // 从上一个已消费位置重扫;只有对象完整闭合才推进 pos
    let depth = 0;
    let inStr = false;
    let esc = false;
    let start = -1;
    for (let i = this.pos; i < this.buf.length; i++) {
      const ch = this.buf[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        if (depth > 0) depth--;
        if (depth === 0 && start >= 0) {
          try {
            this.onObject(JSON.parse(this.buf.slice(start, i + 1)));
          } catch {
            /* 不完整或非法的对象直接丢弃 */
          }
          this.pos = i + 1;
          start = -1;
        }
      }
    }
  }
}
