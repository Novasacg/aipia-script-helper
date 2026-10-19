import type { ScriptDoc } from "../types.ts";

/**
 * 预检只挑选需要读出声核对的短词对比，不判断读音、缺陷或创作来源。
 * 不使用作品名、作者名或特定同音词表；仍由模型根据完整上下文接受或反驳。
 */
export function audioReviewCandidates(doc: ScriptDoc): number[] {
  const candidates: Array<{ index: number; priority: number }> = [];
  for (const paragraph of doc.paragraphs) {
    if (paragraph.type !== "dialogue" && paragraph.type !== "sound") continue;
    if (!/不是|而是|而非|还是|怎么|万一|哪[个种]|区[分别]|分[清辨]|一样|不同/u.test(paragraph.text)) continue;
    const words = new Set([...paragraph.text.matchAll(
      /“(\p{Script=Han}{1,4})”|‘(\p{Script=Han}{1,4})’|「(\p{Script=Han}{1,4})」|『(\p{Script=Han}{1,4})』|"(\p{Script=Han}{1,4})"|'(\p{Script=Han}{1,4})'/gu,
    )].map((match) => match.slice(1).find(Boolean)!));
    if (words.size < 2) continue;
    candidates.push({ index: paragraph.index, priority: [...words].filter((word) => [...word].length === 1).length });
  }
  // 仅安排最多两处定点核查，为其它机制和反证留出输出空间；并非完整同音词扫描。
  return candidates.sort((a, b) => b.priority - a.priority || a.index - b.index).slice(0, 2).map(({ index }) => index);
}
