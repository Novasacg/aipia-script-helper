export interface TextChunkLimits {
  maxChars: number;
  maxLines: number;
}

/**
 * 按字符与行数双限切分，同时保证 chunks.join("") 与原文逐字一致。
 * 单个超长行也会硬切；按 Unicode code point 迭代，避免切断代理对。
 */
export function splitTextChunks(text: string, limits: TextChunkLimits): string[] {
  const chunks: string[] = [];
  let current = "";
  let lineBreaks = 0;

  const flush = () => {
    if (!current) return;
    chunks.push(current);
    current = "";
    lineBreaks = 0;
  };

  for (const char of text) {
    if (current && current.length + char.length > limits.maxChars) flush();
    current += char;
    if (char === "\n") {
      lineBreaks += 1;
      // split("\n").length = 换行数 + 1；保持每块不超过 maxLines。
      if (lineBreaks >= limits.maxLines - 1) flush();
    }
  }
  flush();
  return chunks.length ? chunks : [text];
}

/** 截断重试优先在中间 60% 内最近的行尾切分，硬切也不拆开代理对。 */
export function splitChunkInHalfSafe(chunk: string): [string, string] {
  if (!chunk.isWellFormed()) throw new RangeError("无法二分无效的 Unicode 文本");
  const mid = Math.floor(chunk.length / 2);
  const cuts = [chunk.lastIndexOf("\n", mid - 1) + 1, chunk.indexOf("\n", mid) + 1]
    .filter(i => i > chunk.length * 0.2 && i < chunk.length * 0.8)
    .sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid));
  let cut = cuts[0] ?? mid;
  if (/[\uDC00-\uDFFF]/.test(chunk.charAt(cut))) cut++;
  if (cut <= 0 || cut >= chunk.length) throw new RangeError("二分至少需要两个字符");
  return [chunk.slice(0, cut), chunk.slice(cut)];
}
