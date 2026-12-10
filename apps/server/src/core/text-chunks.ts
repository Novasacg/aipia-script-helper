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
