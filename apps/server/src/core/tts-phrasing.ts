/**
 * 停连:标注模型把每句要念的字照抄一遍,只标哪里停、哪里断、哪里连(标注的 phrasing 字段),
 * 这里照着改送给语音模型的文本标点。Breeze 不认 SSML 的 <break>,但几乎逢标点就停、没标点几乎不停
 * (《宴行止》104 句:逗号处 96% 停,无标点处乱停只有 1.2%),所以标点就是最可靠的停连开关:
 * - 连:原文的逗号、顿号、分号、冒号被删掉,一口气念过去 → 删掉那个标点;
 * - 停「/」:原文没有标点也要换口气 → 补一个逗号(已有标点就不动);
 * - 断「//」:明显断开、留出空当 → 换成省略号(Breeze 省略号处的停顿中位 0.9 秒,逗号 0.57 秒;
 *   原文已是句号、问号、叹号、省略号、破折号这类重停顿就不动)。
 * 句号、问号、叹号、省略号、破折号带着语气,标注删了也不认,照原文保留。
 * 字必须和原文一字不差(只比字母、数字、汉字，发声动作始终以原文为准),对不上就整条不用,照原文念。
 * 停连稿只抄了前半句(字和原文开头对得上)时,前半句照停连、后半句照原文:
 * 分组请求曾只列每句台词的前 24 个字,模型有时照着那段抄,长句约两成因此作废。
 */

export const TTS_MAX_TEXT_CHARS = 1000;

/** 能删掉让前后连起来的标点 */
const LINKABLE_RE = /[，,、；;：:]/gu;
/** 已经是一个停顿点的标点(「停」遇到它不用再补) */
const PAUSE_RE = /[，,、；;：:。！？!?…—]/u;
/** 本身就停得重的标点(「断」遇到它不用再换) */
const STRONG_RE = /[。！？!?…—]/u;
/** 引号书名号不管停连,判断「这里的标点删没删」时不算 */
const QUOTE_RE = /[“”‘’「」『』《》"'\s]/gu;
/** 一个「字」:汉字/字母/数字。[笑] 等事件整体跳过，留在原文的间隙里 */
const UNIT_RE = /\[[^[\]]*\]|[\p{L}\p{N}]/gu;

type Mark = "keep" | "link" | "pause" | "break";

/** 拆成字和字之间的间隙:gaps[i] 是第 i 个字前面的非字部分,gaps[units.length] 是句尾 */
function split(text: string): { units: string[]; gaps: string[] } {
  const units: string[] = [];
  const gaps: string[] = [];
  let last = 0;
  for (const match of text.matchAll(UNIT_RE)) {
    if (match[0].startsWith("[")) continue;
    gaps.push(text.slice(last, match.index));
    units.push(match[0]);
    last = match.index + match[0].length;
  }
  gaps.push(text.slice(last));
  return { units, gaps };
}

const sameUnit = (a: string, b: string) => a.normalize("NFKC").toLowerCase() === b.normalize("NFKC").toLowerCase();

function markOf(original: string, marked: string): Mark {
  if (original.includes("[") || /[./]/u.test(original)) return "keep";
  if (marked.includes("//")) return "break";
  if (marked.includes("/")) return "pause";
  if (!marked.replace(QUOTE_RE, "") && original.search(LINKABLE_RE) >= 0) return "link";
  return "keep";
}

function rewriteGap(gap: string, mark: Mark): string {
  if (mark === "link") return gap.replace(LINKABLE_RE, "");
  if (mark === "pause") return PAUSE_RE.test(gap) ? gap : `，${gap.replace(/\s+/gu, "")}`;
  if (mark === "break") return STRONG_RE.test(gap) ? gap : `……${gap.replace(LINKABLE_RE, "").replace(/\s+/gu, "")}`;
  return gap;
}

/**
 * 按停连稿改写朗读文本。spoken 是摘掉括号舞台提示后的台词(splitStageCues 的结果),
 * phrasing 是标注模型的停连稿(括号提示抄进来也行,会先摘掉)。字对不上或没有停连稿时返回 null;
 * 停连稿是原文的前半截时只改前半截,一个字都不会多念或少念。
 */
export function applyPhrasing(spoken: string, phrasing: string | undefined, stripCues: (text: string) => string = (text) => text): string | null {
  if (!phrasing?.trim()) return null;
  const marked = stripCues(phrasing.replace(/／/gu, "/").replace(/\s*\/\s*/gu, "/"));
  const source = split(spoken);
  const target = split(marked);
  const covered = target.units.length;
  if (!covered || covered > source.units.length) return null;
  if (target.units.some((unit, i) => !sameUnit(unit, source.units[i]))) return null;
  let out = source.gaps[0];
  for (let i = 0; i < source.units.length; i++) {
    out += source.units[i];
    const gap = source.gaps[i + 1];
    // 只改停连稿抄到的字与字之间;句尾、稿子没抄到的后半句(连同交界处的标点)照原文
    // 保护数字里的分隔符、时间和英文单词，避免 12:30 变 1230、GPT 变 G，PT。
    const inToken = i + 1 < covered && /^[\p{Script=Latin}\p{N}]{2}$/u.test(source.units[i] + source.units[i + 1]) &&
      (!gap || /^[.,:：，]$/u.test(gap) && /^\p{N}{2}$/u.test(source.units[i] + source.units[i + 1]));
    out += !inToken && i + 1 < covered ? rewriteGap(gap, markOf(gap, target.gaps[i + 1])) : gap;
  }
  return Array.from(out).length > TTS_MAX_TEXT_CHARS && Array.from(spoken).length <= TTS_MAX_TEXT_CHARS ? spoken : out;
}
