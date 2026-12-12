import type { AnnotationDistance, AnnotationEntry, Paragraph } from "../types.ts";

/** 无须联网的说戏。只依据原文里能听出来的线索，不把括号、剧情或上一句的台词交给合成器念。 */
const INNER = /\bO\.?S\b|内心|心声|心想|心里话|自言自语|独白/iu;
const WHISPER = /耳语|耳边|耳畔|耳旁|悄声|悄悄|气声|低语|呢喃/u;
const CLOSE = /近距离|压低|压着嗓|放轻|小声|低声|轻声|凑近|贴近/u;
const FAR = /远处喊|远远|隔空|隔着.{0,4}喊|冲.{0,6}背影|朝.{0,6}背影|高声呼喊|大声喊/u;
const NO_CRY = /哭笑不得|似笑非哭|欲哭无泪|[不没别未莫](?:用|要|许|准|想|带|再|会|能|有|敢|让自己)?(?:一点|一丝|任何)?(?:哭|哽咽|抽泣|呜咽|流泪|落泪|掉泪)|(?:擦|抹|拭)(?:干|去|掉)?(?:眼)?泪/gu;
const HOLD_CRY = /(?:强?忍[住着]?|憋[住着]?|压[住着下]?|含[着]?|噙[着]?)(?:眼?泪|泪水|哭意|哭腔|哽咽|悲声)|(?:忍|憋)[住着]?.{0,3}不(?:让自己)?哭|眼眶[微泛发]?红|泪眼|泪光/u;
const CRY = /哭|泣|哽咽|呜咽|抽噎|落泪|流泪|掉泪/u;
const OTHERS = /(?:听见|听到|听着|传来|响起|远处的?)[^，,。]{0,8}?(?:哭泣声|哭声|抽泣声|呜咽声)|(?:看|扶|抱|安慰|哄|听|望|对)[着向见到]?[^，,。]{0,8}(?:哭|泣|泪)[^，,。]{0,4}的(?:他|她|人|孩子)|(?:他|她|孩子|对方)(?:在|正|还在)?(?:哭|抽泣|落泪)/gu;

export function isCryingCue(cue: string): boolean {
  return CRY.test(cue.replace(OTHERS, "").replace(NO_CRY, "").replace(HOLD_CRY, ""));
}

export function asksForCrying(voice: string): boolean {
  const acting = voice.replace(OTHERS, "").replace(NO_CRY, "").replace(HOLD_CRY, "");
  return /哭音|哭腔|哭出|哭着|哭起来|哭喊|抽噎|抽泣|哽咽|呜咽/u.test(acting);
}

export function cueDistance(cues: string[]): AnnotationDistance | undefined {
  const text = cues.join("，");
  if (INNER.test(text)) return "inner";
  if (WHISPER.test(text)) return "whisper";
  if (CLOSE.test(text)) return "close";
  if (FAR.test(text)) return "far";
  return undefined;
}

export function cueEntry(cues: string[]): AnnotationEntry | undefined {
  const cue = cues.join("，");
  if (/(?<!被)打断|抢白|抢话|紧接|接得很快/u.test(cue)) return "cut";
  if (/沉默|半晌|停了?一拍|停顿片刻|愣了?一下/u.test(cue)) return "beat";
  return undefined;
}

/** 句中停顿归句内，只有句首的动作改变接上一句的时机。 */
export function openingEntry(text: string): AnnotationEntry | undefined {
  const prefix = text.match(/^(?:\s*[(（【[][^()（）【】[\]]*[)）】\]])+/u);
  return prefix ? cueEntry([prefix[0]]) : undefined;
}

/** 网页导入有些导演提示和音效只有样式，没有括号。原文仍用于显示、字幕和存储。 */
export function performanceText(p: Pick<Paragraph, "text" | "inlineCues">): string {
  if (!p.inlineCues?.length) return p.text;
  let out = "";
  let last = 0;
  for (const { start, end, kind } of p.inlineCues) {
    if (kind === "emphasis" || !Number.isInteger(start) || !Number.isInteger(end) ||
      start < last || end <= start || end > p.text.length) continue;
    const piece = p.text.slice(start, end);
    out += p.text.slice(last, start);
    // 只标记括号内部、整段有括号、文字夹着括号，三种写法均可。音效不触发演员的发声动作。
    if (kind === "sound") out += " ";
    else if (/[(（【[]/u.test(p.text[start - 1] ?? "") && /[)）】\]]/u.test(p.text[end] ?? "")) out += piece;
    else if (/^[(（【[][^()（）【】[\]]*[)）】\]]$/u.test(piece)) out += piece;
    else out += piece.split(/[()（）【】[\]]+/u).filter(Boolean).map(part => "（" + part + "）").join("");
    last = end;
  }
  return out + p.text.slice(last);
}

/** 只有明确要求实际发声的动作才转事件。「含笑」「苦笑着」「笑意」仅改变说话口气。 */
export function voiceEvent(cue: string): string {
  if (/^(轻轻?|长|深深?|无奈地?|低声)?叹(了?一[口声])?气?$|^叹息(一声)?$/u.test(cue)) return "[叹气]";
  if (/^(?:轻|干)?咳(?:嗽)?(?:了?[一两]声)?$/u.test(cue)) return "[咳嗽]";
  if (/^清(?:了清)?嗓(?:子)?$/u.test(cue)) return "[清嗓子]";
  if (/^(?:轻|冷|嗤|大|干|苦)?笑(?:出声|了?一声)?$/u.test(cue)) return "[笑]";
  return "";
}

/**
 * 轻声唤人后紧接着对他说话。把称呼后的句号读成短气口，避免模型停几秒再换个声场。
 * 限于无标注的日常称呼，叹号、反问、句中有意的停顿都照原稿。
 */
export function connectSoftCall(spoken: string, cues: string[]): string {
  const cue = cues.join("，");
  if (!CLOSE.test(cue) || /[！!]|哭|泪|哽咽|悲痛|生气|怒/u.test(spoken + cue)) return spoken;
  return spoken.replace(/^(爸|爸爸|妈|妈妈|哥|哥哥|姐|姐姐|弟弟|妹妹|爷爷|奶奶|外公|外婆|师父|娘|爹|傻瓜|宝贝)。(?=[你您我咱])/u, "$1，");
}

export interface Exchange {
  /** 换场后不沿用上场关系，上一句只在本地判断接话方式。 */
  sameRole: boolean;
  question: boolean;
  interrupted: boolean;
}

export function exchangeAt(current: Paragraph, previous?: Paragraph): Exchange | undefined {
  if (!previous || previous.type !== "dialogue" || previous.voiceEffect) return;
  return {
    sameRole: previous.role === current.role,
    question: /[?？][”」’]?\s*$/u.test(previous.text),
    interrupted: /[—–-][”」’]?\s*$|被打断/u.test(previous.text),
  };
}

/** 宁可少给一条处理，也不让短句背上互相冲突的情绪。 */
export function quickDirection(spoken: string, cues: string[], exchange?: Exchange): string {
  const cue = cues.join("，");
  const question = /[？?]/u.test(spoken);
  const text = spoken.replace(/\[[^\]]+\]/gu, "").trim();
  const interrupted = cueEntry(cues) === "cut" || (exchange?.interrupted && !exchange.sameRole);
  if (INNER.test(cue)) return "在心里说给自己听，语气贴近，轻而清晰";
  if (WHISPER.test(cue)) return "贴着耳边说悄悄话，气声里把字说清楚";
  if (isCryingCue(cue)) return /哭喊|大哭|痛哭|崩溃/u.test(cue)
    ? "哭着把话说出来，声音发颤，关键的字仍说清楚" : "哽咽着开口，嗓子发紧，努力把话说完整";
  if (HOLD_CRY.test(cue)) return "强装平静，喉头微微发紧，尾音克制";
  if (/哭笑不得/u.test(cue)) return "有点无奈又觉得好笑，轻轻地说";
  if (/冷笑|嗤笑|讥讽|嘲讽|讽刺/u.test(cue)) return "语气带刺，冷冷地说给对方听，尾音收干净";
  if (/苦笑|无奈/u.test(cue)) return "勉强带出一点笑意，后半句透出无奈";
  if (/轻笑|带笑|含笑|笑着|微笑|笑意/u.test(cue)) return "像当面和人说话，声音里带一点笑意";
  if (/安慰|安抚|温柔|温和|哄着/u.test(cue) || /^(别怕|没事的|放心吧|别担心)/u.test(text)) return "轻声安抚对方，语气温和笃定，尾音放软";
  if (interrupted) return "紧接对方的话开口，重音靠前，语气干脆";
  if (FAR.test(cue)) return "把话送到远处，咬字清楚，保持自然声线";
  if (/喝止|怒喝|厉声/u.test(cue) || /^(站住|住手|闭嘴|够了|别动|停下)[！!]/u.test(text)) return "当面喝止对方，开口有力，短促收住";
  if (/(?:^|，)怒(?:$|，)|生气|愤怒|压着火|恼怒|怒气/u.test(cue)) return "压着火气和对方说话，重音咬实，音量克制";
  if (/恍然大悟|突然明白|惊喜|惊讶|兴奋|高兴|开心|欣喜/u.test(cue)) return "声音一下亮起来，语调轻快，像要把这个发现告诉对方";
  if (/(?:^|，)悲(?:$|，)|失望|委屈|不舍|伤心|难过|悲伤|落寞/u.test(cue)) return "藏着一点难过，努力说得平常，尾音略沉";
  if (/害怕|恐惧|惊恐|紧张|心虚/u.test(cue)) return "说话小心，气息绷紧，尾音略颤";
  if (/冷淡|冷冷|冷漠|淡淡|漠然/u.test(cue)) return "淡淡地回应对方，音调起伏很小，收尾干脆";
  if (/慌|急切|焦急|着急|急促/u.test(cue)) return "急着让对方听明白，气息略紧，话往前送";
  if (/迟疑|犹豫|欲言又止/u.test(cue)) return "试探着开口，语气有一点迟疑，后面接着说下去";
  if (question && CLOSE.test(cue)) return "压低声音问身边的人，语气很轻，问意落在句尾";
  if (CLOSE.test(cue)) return "把声音放轻，像在对身旁一个人说话，咬字自然";
  if (question && /[？?].+[？?]/u.test(text)) return "当面追问，前一句确认，下一句顺势接上";
  if (/^(你说什么|真的|是吗|是么|然后呢|嗯|啊)[?？]/u.test(text)) return "接着话确认一下，尾音稍抬";
  if (/^对不起|^抱歉/u.test(text)) return "认真向对方道歉，声音稍轻，收尾真诚";
  if (exchange?.question && !exchange.sameRole && !question) return "顺着对方的问题作答，像日常交谈一样自然";
  if (question) return "当面问对方，语气自然，问完等一个回答";
  if (exchange?.sameRole) return "接着自己的话往下说，保持自然的对话口气";
  if (/^(嗯|好|行|知道了|不用|不必|没有|是|对|不|没事|好吧)[。.!！]?$/u.test(text)) return "自然地应一句，收尾干净";
  return "像和面前的人交谈，语气自然，轻重跟着语意走";
}
