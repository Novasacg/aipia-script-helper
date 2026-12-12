/**
 * 逐字符消费，只保留当前对象和顶层键。裸数组必须从正文开头（或代码围栏后）开始，
 * 说明里的方括号、示例字段和嵌套数组都不能占用正式行号。
 */
export class StreamArrayParser {
  private depth = 0;
  private targetDepth = 0;
  private rootObject = false;
  private inString = false;
  private escaped = false;
  private rootToken = "";
  private keyState: "key" | "colon" | "value" | "other" = "other";
  private prefix = "";
  private element = "";
  private stopped = false;
  private emitted = false;
  private readonly onObject: (obj: unknown) => void;

  constructor(onObject: (obj: unknown) => void) {
    this.onObject = onObject;
  }

  feed(delta: string): void {
    for (let i = 0; i < delta.length && !this.stopped; i++) {
      const ch = delta[i]!;
      if (this.element) this.element += ch;
      if (this.inString) {
        if (this.rootToken && this.rootToken.length < 80) this.rootToken += ch;
        if (this.escaped) this.escaped = false;
        else if (ch === "\\") this.escaped = true;
        else if (ch === '"') {
          this.inString = false;
          if (this.rootToken) {
            try {
              this.keyState = JSON.parse(this.rootToken) === "annotations" ? "colon" : "other";
            } catch {
              this.keyState = "other";
            }
            this.rootToken = "";
          }
        }
        continue;
      }
      if (/\s/u.test(ch)) continue;
      const atKey = this.rootObject && this.depth === 1;
      if (ch === '"') {
        this.inString = true;
        if (atKey && this.keyState === "key") this.rootToken = ch;
        else if (atKey) this.keyState = "other";
        continue;
      }
      if (ch === "{" || ch === "[") {
        if (this.depth === 0) {
          this.rootObject = ch === "{";
          this.keyState = this.rootObject ? "key" : "other";
          if (ch === "[" && /^(?:```(?:json)?)?$/i.test(this.prefix)) this.targetDepth = 1;
          this.prefix = "-";
        } else if (atKey) {
          if (ch === "[" && this.keyState === "value") this.targetDepth = 2;
          this.keyState = "other";
        }
        if (ch === "{" && this.targetDepth && this.depth === this.targetDepth) this.element = "{";
        this.depth++;
      } else if (ch === "}" || ch === "]") {
        if (!this.depth) continue;
        if (this.depth === this.targetDepth) {
          // 开头的 [说明] 或行号列表没有直接对象，允许后续正式对象接管。
          if (this.targetDepth === 1 && !this.emitted) {
            this.targetDepth = this.depth = 0;
            continue;
          }
          this.stopped = true;
          return;
        }
        this.depth--;
        if (this.element && this.depth === this.targetDepth) {
          const raw = this.element;
          this.element = "";
          let value: unknown;
          try { value = JSON.parse(raw); } catch { continue; }
          this.emitted = true;
          this.onObject(value);
        }
      } else if (atKey) {
        if (ch === ",") this.keyState = "key";
        else this.keyState = ch === ":" && this.keyState === "colon" ? "value" : "other";
      } else if (!this.depth && this.prefix.length < 8) {
        this.prefix += ch;
      }
    }
  }
}
