import { z } from "zod";
import type { AppConfig } from "../config.ts";
import { getJson, putJson, type KVStore } from "../storage/types.ts";
import type { ScriptDoc, ScriptReviewCue, ScriptReviewDoc } from "../types.ts";
import { sha256Hex } from "./hash.ts";
import { parseJsonObject } from "./json-repair.ts";
import { listScriptEntries, newestFirst, pruneOtherEntries } from "./latest-cache.ts";
import { addUsage } from "./llm-usage.ts";
import { createLlmClient } from "./llm.ts";
import { llmReasoningFingerprint, promptCacheKey, reasoningOutputBudget } from "./llm-compat.ts";
import { isRetryableLlmReadError, throwIfAborted } from "./llm-stream.ts";
import type { LlmClient, LlmRequest, LlmResult, LlmUsage } from "./llm-types.ts";
import { PARSER_VERSION } from "./parser.ts";
import { buildAnalysisContext } from "./prompt.ts";
import { readCachedScriptDoc, scriptSnapshotEpoch, ScriptUnavailableError, type ScriptGenerationToken, withCurrentScriptGeneration, withScriptLifecycle, withScriptRead } from "./script-lifecycle.ts";

/**
 * AI 率与剧本评分(独立按需评估):
 * - 与普通剧本分析(简介/人物小传/演绎建议)完全解耦,独立缓存命名空间 `an-review:`、独立任务 `review`。
 * - 缓存键不含模型,每本只留最新一份;切换模型后既有结果照常可读,点击「重新评估」(force)才覆盖。
 */
export const REVIEW_PROMPT_VERSION = 1;
export const REVIEW_PIPELINE_VERSION = 1;
export const REVIEW_NAMESPACE = "an-review";
export const EVAL_REVIEW_NAMESPACE = `eval-${REVIEW_NAMESPACE}`;

export const REVIEW_SYSTEM_PROMPT = `你是中文 pia 戏(配音有声剧本)圈的资深主编与文本鉴评专家,审过上万部 2013 年以来的真人原创本,也深度熟悉主流大模型(GPT/Claude/DeepSeek/Kimi/豆包/GLM 等)生成或经人工轻量包装润色的剧本。

你的任务是通读完整剧本正文后,输出两项**彼此独立**的专业评估:
1. **AI 率(aiRate, 0–100 整数)**:判断「剧本主体台词与剧情骨架由大模型生成」的可能性。
2. **剧本评分(score)**:从 pia 戏玩家开本与演播体验出发,客观评估剧本质量(总分 0–100 与四个 0–10 分维度)。

==================== 一、AI 率评估规则 ====================

【关键原则:剥离外围包装,紧盯主体正文】
- 剧本开头/结尾的冠名、编剧/后期/美工/试本鸣谢、CV 干音标记、BGM 卡点时间轴、作者前言或简介里的错别字、统一替换过的省略号(如......)常见于真人上架包装或轻量加工,**绝不能用来抵消主体台词里的强 AI 生成特征**,也不要把外围包装列为真人证据。
- 相反,如果正文中出现**改名遗漏**(台词角色名与舞台提示里的名字对不上,例如正文叫甲却在括号里突然冒出另一个未登场人名),尤其残留 AI 高频人名,属于极强的 AI 改写残留线索。

【反误判校准:以下属于 pia 圈真人常见写法,绝不能单独当成 AI 证据】
- 简短常见括号提示:（笑）（哽咽）（混响）（os）（停顿）（打断）（轻声）（压低声音）;
- 狗血虐恋、古风华丽辞藻、对仗排比、长段抒情独白、直接表白/直白解释前史、悬疑反转、金句收尾、台词偏书面化;
- 温暖疗愈题材本身或虐心结局本身。

【六类高区分度 AI 线索(多条共振、贯穿主体正文才构成强信号)】
1. **语言质地全篇均值化**:每场、每句都同样工整、通顺、体面、"句句有效",没有跑题、碎嘴、节奏失衡或质量参差;不同身份/性格的角色说话腔调、句长与说理方式趋同。
2. **无摩擦的"情绪教科书 / 心理咨询室"对话弧**:冲突按标准节拍平滑推进(轻度掩饰 → 温和点破如"你说谎时会停顿/你在逃避" → 迅速卸防坦白 → 理性共情与主题和解如"痛苦也是生命的一部分/学会和解/我们一起面对"),缺少真实关系里的拧巴、词不达意、鸡毛蒜皮的具体摩擦与无解执念;幽默或撒娇也呈工整模板感(如无笑点的教科书冷笑话、工整对称的甜句/三段式列举)。
3. **有声媒介错位(视觉小说/影视剧本脑,非听觉 pia 戏脑)**:
   - 出现大量麦克风前无法演出的纯视觉画面/镜头/字幕指示(如"画面渐渐模糊""全息屏幕""字幕:""西装整洁领带端正""眼神里闪过一丝复杂的情绪""看着背影……"),或把纯无声动作单独标成角色台词行;
   - 高密度、逐句套壳的长小说式微表情/语气标签括号(例如大量台词句首都挂十来字以上的"目光锐利却客气,侧头打量,语气疏离""神色冷峻""眼底锋芒展露""沉稳笃定""浅笑从容");
   - 依赖书面字形、有声演播根本听不出来的同音对比(如口语里"她"与"他"同音却拿字形做对比)。
4. **大模型高频词汇团、论证句式与设定/人名模板**:
   - 密集出现微动作/套词团:指节(指尖)泛白、喉结滚动、空气仿佛凝固、眼神闪过一丝……、眼眶泛红、嘴角微微上扬、微微一颤、声音很轻却……、深吸一口气后做出决定;
   - 密集的"不是……而是……""既……又……""不仅……更是……"排比论证,以及结尾说教式金句点题("真正的勇敢,不是……而是……");
   - 概念设定壳(如"XX师"职业设定 + 工整精确的数字/条文/时间轴)或 AI 高频人名**成组出现**(如林晚/苏晚、林默/陈默、苏晴、江辰、陆珩、苏砚秋、沈砚、顾言、陆景深等;单个常见名不孤证,成组或伴随改名残留为强信号)。
5. **细节"示例化"**:生活细节、道具、职业或回忆像通用百科示例(放进任何同类本子都成立,干净符号化),缺乏具体地域、年代、方言或个人生活史的粗粝感。
6. **轻度人工润色识别**:即便经过人工改名、补音效、删减长括号或局部口语化,只要主体对话骨架、情绪推进节奏、细节泛化度或有声错位仍呈明显大模型特征,仍应如实判入中高/高分段,并在 aiSummary 中说明。

【真正有区分力的真人原创线索(必须取自**主体台词与剧情内部**,不取作者前言/鸣谢)】
- 正文台词里自然流露的鲜活口语、方言/年代/行业冷门私货、真实而不工整的生活细节与只有特定作者才会写的怪趣味;
- 真实的人性棱角、不体面/不政治正确/拧巴的吵架与执念,而非"情绪教科书"式的礼貌沟通;
- 明显的质量与节奏参差(某处极有灵气或狠辣,另一处拖沓、草率、跳脱或碎嘴);
- 正文台词内部自然的笔误/同音错字、不规整标点与强烈的"为耳朵写戏"的听觉节奏。

【AI 率刻度锚定(严格执行,避免把一切都打在中间档)】
- 0–20:主体台词具备可靠真人质感与独特棱角,无贯穿全文的强 AI 特征。
- 21–39:整体倾向真人,仅局部工整、套路或书面化,不足以指向 AI。
- 40–64:线索混杂(可能存在较深的人机混写/大幅改写,或短小套路难以区分)。
- 65–84:主体对白与推进结构明显呈 AI 生成特征(含经人工包装/轻度润色的 AI 本)。
- 85–100:高度典型的 AI 直接生成本(多项强特征密集贯穿全文,几乎无人工打磨毛刺)。

==================== 二、剧本评分规则 ====================

从 pia 戏玩家"值不值得开这个本、演起来爽不爽"的角度独立打分(不要因为像 AI 就一律打 20 分,也不要因为像真人或文笔流畅就抬高分;但空泛模板化、难念的视觉描写、工具人说教应在对应维度如实扣分):
- **plot(剧情结构, 0–10)**:核心冲突是否扎实、起承转合节奏是否利落、转折是否靠具体行动与代价成立、结局是否有余味。
- **characters(人物张力, 0–10)**:人物是否立体有棱角、关系拉扯感与对手戏空间强不强(说教/工具人扣分)。
- **playability(演播可演性, 0–10)**:台词是否顺口自然、有没有气口与情绪层次、是否真正适合纯声音演播(满篇书面长句、不可演视觉提示、无声动作行扣分)。
- **writing(文笔质感, 0–10)**:语言精准度、细节真实度与情绪感染力(套话堆砌、陈词滥调扣分)。

【总分 overall(0–100 整数)严格校准,禁止分数通胀】
- 85–100:圈内精品佳作(至少三项达到 8.5–10 水准,有鲜明记忆点与高重玩价值)
- 72–84:中上好本(完成度高、好开好演、有亮点,略有小瑕疵)
- 58–71:普通及格本(能顺利走完但偏平淡、套路化或存在明显短板;流畅却空洞模板化的 AI 本通常在此区间或更低)
- 40–57:较弱(人物扁平、说教/模板感重、视觉剧本不适合配音或节奏松散)
- 0–39:严重残缺或极难演播

输出严格中文 JSON,不要 Markdown 代码块或多余文字。aiCues 与 humanCues 每项 quote 必须是正文里的连续短原文(4–50 字,不可编造改写);若某一方没有可靠线索可输出空数组。`;

const CueSchema = {
  type: "object",
  additionalProperties: false,
  required: ["cue", "quote"],
  properties: {
    cue: { type: "string" },
    quote: { type: "string" },
  },
} as const;

export const REVIEW_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["aiRate", "aiSummary", "aiCues", "humanCues", "score"],
  properties: {
    aiRate: { type: "integer", minimum: 0, maximum: 100 },
    aiSummary: { type: "string" },
    aiCues: { type: "array", maxItems: 4, items: CueSchema },
    humanCues: { type: "array", maxItems: 4, items: CueSchema },
    score: {
      type: "object",
      additionalProperties: false,
      required: ["overall", "dimensions", "highlights", "drawbacks", "comment"],
      properties: {
        overall: { type: "integer", minimum: 0, maximum: 100 },
        dimensions: {
          type: "object",
          additionalProperties: false,
          required: ["plot", "characters", "playability", "writing"],
          properties: {
            plot: { type: "integer", minimum: 0, maximum: 10 },
            characters: { type: "integer", minimum: 0, maximum: 10 },
            playability: { type: "integer", minimum: 0, maximum: 10 },
            writing: { type: "integer", minimum: 0, maximum: 10 },
          },
        },
        highlights: { type: "array", maxItems: 3, items: { type: "string" } },
        drawbacks: { type: "array", maxItems: 3, items: { type: "string" } },
        comment: { type: "string" },
      },
    },
  },
} as const;

export const REVIEW_JSON_NOTE =
  '只输出严格 JSON:{"aiRate":0到100整数,"aiSummary":"...","aiCues":[{"cue":"...","quote":"原文短句"}],"humanCues":[{"cue":"...","quote":"原文短句"}],"score":{"overall":0到100整数,"dimensions":{"plot":0到10,"characters":0到10,"playability":0到10,"writing":0到10},"highlights":["..."],"drawbacks":["..."],"comment":"..."}}';

const CueZod = z.object({
  cue: z.string().trim().min(1),
  quote: z.string().default(""),
});

export const ScriptReviewOut = z.object({
  aiRate: z.number().int().min(0).max(100),
  aiSummary: z.string().trim().min(1),
  aiCues: z.array(CueZod).max(4).default([]),
  humanCues: z.array(CueZod).max(4).default([]),
  score: z.object({
    overall: z.number().int().min(0).max(100),
    dimensions: z.object({
      plot: z.number().int().min(0).max(10),
      characters: z.number().int().min(0).max(10),
      playability: z.number().int().min(0).max(10),
      writing: z.number().int().min(0).max(10),
    }),
    highlights: z.array(z.string().trim().min(1)).max(3).default([]),
    drawbacks: z.array(z.string().trim().min(1)).max(3).default([]),
    comment: z.string().trim().min(1),
  }),
});

export type ScriptReviewOutput = z.infer<typeof ScriptReviewOut>;

export function buildReviewInstruction(doc: ScriptDoc): string {
  const truncation = doc.maybeTruncated
    ? "注意:该剧本正文疑似截断(如付费预览),仅基于可见片段谨慎评估,不要臆测缺失段落。"
    : "";
  const inputContract =
    "输入中的#编号是定位标记;图片和分隔段被过滤会造成跳号,跳号本身不代表正文缺失。XML标签及实体转义(如&amp;、&lt;)是传输包装,不是剧本内容。";
  return truncation + inputContract + "请通读完整剧本正文后,按规则独立输出 AI 率评估与剧本评分。";
}

export function reviewConfigFingerprint(config: AppConfig): string {
  const baseUrl = config.provider === "openai" ? config.openaiCompatBaseUrl : config.anthropicBaseUrl;
  const format = config.provider === "openai" ? config.openaiCompatFormat : "";
  const reasoning = llmReasoningFingerprint(config);
  return `${config.provider}|${format}|${baseUrl}|${config.model}|reasoning:${reasoning}|review:${REVIEW_PIPELINE_VERSION}`;
}

export interface ReviewCacheIdentity {
  /** 仅用于进程内复核，历史快照默认为第 0 代。 */
  epoch?: number;
  scriptId: string;
  contentHash: string;
  promptVersion: number;
  pipelineVersion: number;
  inputFingerprint: string;
  truncated: boolean;
  key: string;
}

const reviewIdentityMemo = new WeakMap<ScriptDoc, Promise<ReviewCacheIdentity>>();

export function reviewCacheIdentity(doc: ScriptDoc): Promise<ReviewCacheIdentity> {
  let cached = reviewIdentityMemo.get(doc);
  if (!cached) {
    cached = (async () => {
      const inputFingerprint = await sha256Hex(JSON.stringify([buildAnalysisContext(doc), buildReviewInstruction(doc)]));
      const digest = await sha256Hex(JSON.stringify([
        doc.contentHash,
        REVIEW_PROMPT_VERSION,
        REVIEW_PIPELINE_VERSION,
        inputFingerprint,
      ]));
      return {
        scriptId: doc.id,
        contentHash: doc.contentHash,
        promptVersion: REVIEW_PROMPT_VERSION,
        pipelineVersion: REVIEW_PIPELINE_VERSION,
        inputFingerprint,
        truncated: doc.maybeTruncated,
        key: `${REVIEW_NAMESPACE}:${doc.id}:v1:${digest}`,
        epoch: scriptSnapshotEpoch(doc),
      };
    })().catch((err) => {
      if (reviewIdentityMemo.get(doc) === cached) reviewIdentityMemo.delete(doc);
      throw err;
    });
    reviewIdentityMemo.set(doc, cached);
  }
  return cached;
}

export function isReviewCacheValid(
  cached: ScriptReviewDoc | null | undefined,
  expected: ReviewCacheIdentity,
): cached is ScriptReviewDoc & { inputFingerprint: string } {
  return Boolean(
    cached &&
      cached.scriptId === expected.scriptId &&
      cached.contentHash === expected.contentHash &&
      cached.promptVersion === expected.promptVersion &&
      cached.pipelineVersion === expected.pipelineVersion &&
      (cached.truncated ?? false) === expected.truncated &&
      cached.inputFingerprint === expected.inputFingerprint &&
      Number.isInteger(cached.aiRate) &&
      cached.score &&
      Number.isInteger(cached.score.overall),
  );
}

async function reviewStillCurrent(store: KVStore, expected: ReviewCacheIdentity): Promise<boolean> {
  const script = await readCachedScriptDoc(store, expected.scriptId);
  if (script?.id !== expected.scriptId || script.contentHash !== expected.contentHash) return false;
  const actual = await reviewCacheIdentity(script);
  return actual.epoch === (expected.epoch ?? 0) && actual.key === expected.key && actual.inputFingerprint === expected.inputFingerprint &&
    actual.truncated === expected.truncated;
}

export async function loadReviewCacheState(
  store: KVStore,
  expected: ReviewCacheIdentity,
  options: { migrate?: boolean } = {},
): Promise<{ doc: ScriptReviewDoc | null; scriptCurrent: boolean }> {
  const result = await withScriptRead(store, expected.scriptId, async () => {
    if (!(await reviewStillCurrent(store, expected))) {
      return { doc: null, scriptCurrent: false, migrateDoc: null as ScriptReviewDoc | null };
    }
    const current = await getJson<ScriptReviewDoc>(store, expected.key);
    if (isReviewCacheValid(current, expected)) return { doc: current, scriptCurrent: true, migrateDoc: null };
    const entries = await listScriptEntries<ScriptReviewDoc>(store, REVIEW_NAMESPACE, expected.scriptId);
    const best = entries
      .filter((entry) => entry.key !== expected.key && isReviewCacheValid(entry.doc, expected))
      .sort(newestFirst)[0];
    if (!best) return { doc: null, scriptCurrent: true, migrateDoc: null };
    return { doc: best.doc, scriptCurrent: true, migrateDoc: options.migrate !== false ? best.doc : null };
  });
  if (result.migrateDoc) {
    await withScriptLifecycle(store, expected.scriptId, async () => {
      if (await reviewStillCurrent(store, expected) && await store.get(expected.key) === null) {
        await putJson(store, expected.key, result.migrateDoc!);
      }
    }).catch(() => {});
  }
  return { doc: result.doc, scriptCurrent: result.scriptCurrent };
}

export async function persistReviewCache(
  store: KVStore,
  expected: ReviewCacheIdentity,
  result: ScriptReviewDoc,
  // 兼容旧的三参数调用，用读取文档时的代际，不能在提交时补取。
  generation: ScriptGenerationToken = { store, id: expected.scriptId, epoch: expected.epoch ?? 0 },
  signal?: AbortSignal,
): Promise<ScriptReviewDoc & { inputFingerprint: string }> {
  if (
    generation.id !== expected.scriptId ||
    (result.inputFingerprint !== undefined && result.inputFingerprint !== expected.inputFingerprint) ||
    result.scriptId !== expected.scriptId ||
    result.contentHash !== expected.contentHash ||
    result.promptVersion !== expected.promptVersion ||
    result.pipelineVersion !== expected.pipelineVersion ||
    (result.truncated ?? false) !== expected.truncated
  ) {
    throw new Error("评估结果与缓存身份不匹配");
  }
  return withCurrentScriptGeneration(store, generation, async () => {
    if (!await reviewStillCurrent(store, expected)) throw new ScriptUnavailableError();
    const persisted: ScriptReviewDoc & { inputFingerprint: string } = {
      ...result,
      inputFingerprint: expected.inputFingerprint,
    };
    signal?.throwIfAborted();
    await putJson(store, expected.key, persisted);
    await pruneOtherEntries(store, REVIEW_NAMESPACE, expected.scriptId, expected.key);
    return persisted;
  });
}

export async function consolidateReviews(store: KVStore, id: string, keys?: readonly string[]): Promise<number> {
  return withScriptLifecycle(store, id, async () => {
    const script = await readCachedScriptDoc(store, id);
    if (script?.id !== id || script.parserVersion !== PARSER_VERSION) return 0;
    const entries = await listScriptEntries<ScriptReviewDoc>(store, REVIEW_NAMESPACE, id, keys);
    if (entries.length === 0) return 0;
    const expected = await reviewCacheIdentity(script);
    // 快照只给出候选键。锁内重读值，若其间刚生成了正式键，交给下次清理。
    if (keys && !keys.includes(expected.key) && await store.get(expected.key) !== null) return 0;
    const best = entries.filter((entry) => isReviewCacheValid(entry.doc, expected)).sort(newestFirst)[0];
    if (!best) return pruneOtherEntries(store, REVIEW_NAMESPACE, id, entries.slice().sort(newestFirst)[0].key, keys);
    if (best.key !== expected.key) await putJson(store, expected.key, best.doc);
    return pruneOtherEntries(store, REVIEW_NAMESPACE, id, expected.key, keys);
  });
}

const clamp = (value: string, max: number): string => {
  const chars = Array.from(value.trim());
  return chars.length > max ? chars.slice(0, max).join("") : chars.join("");
};

const normalizeForGround = (text: string) =>
  text
    .replace(/[\s"“”'‘’「」『』（）()【】[\]]/gu, "")
    .replace(/\.{3,}|…+/gu, "…");

/** 校验引文确存于正文,未命中的引文置空,避免展示模型编造的原文。 */
export function groundReviewCues(doc: ScriptDoc, cues: ScriptReviewCue[]): ScriptReviewCue[] {
  const body = normalizeForGround(doc.paragraphs.map((p) => p.text).join("\n"));
  return cues.slice(0, 4).map(({ cue, quote }) => {
    const parts = String(quote ?? "")
      .split(/…|\.{3,}|\/|\s{2,}/u)
      .map(normalizeForGround)
      .filter(Boolean);
    let cursor = 0;
    const grounded = Array.from(parts.join("")).length >= 4 && parts.every(part => {
      const at = body.indexOf(part, cursor);
      if (at < 0) return false;
      cursor = at + part.length;
      return true;
    });
    return {
      cue: clamp(cue, 140),
      quote: grounded ? clamp(quote, 80) : "",
    };
  });
}

export function parseScriptReviewOutput(text: string): ScriptReviewOutput {
  return ScriptReviewOut.parse(parseJsonObject(text));
}

export async function reviewScript(
  doc: ScriptDoc,
  config: AppConfig,
  clientOverride?: LlmClient,
  signal?: AbortSignal,
): Promise<ScriptReviewDoc> {
  const client = clientOverride ?? createLlmClient(config);
  const request: LlmRequest = {
    system: REVIEW_SYSTEM_PROMPT,
    jsonNote: REVIEW_JSON_NOTE,
    schema: REVIEW_JSON_SCHEMA,
    context: buildAnalysisContext(doc),
    // 单次全本评估按任务+提示词版本共用路由键，让长评审系统提示词跨剧本复用，同本重试仍落在同桶。
    cacheKey: promptCacheKey("rev", `v${REVIEW_PROMPT_VERSION}`),
    instruction: buildReviewInstruction(doc),
    maxOutputTokens: Math.max(24_000, reasoningOutputBudget(16_000, config.openaiReasoningEffort)),
    signal,
  };
  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let parsed: ScriptReviewOutput | undefined;
  let outputError = new Error("剧本评估输出格式不合规,请重试");

  for (let attempt = 0; attempt < 2; attempt++) {
    throwIfAborted(signal);
    let result: LlmResult;
    try {
      result = await client.complete(request);
    } catch (error) {
      throwIfAborted(signal);
      if (attempt === 0 && isRetryableLlmReadError(error)) continue;
      throw error;
    }
    throwIfAborted(signal);
    addUsage(usage, result.usage);
    if (result.truncated || result.text === null) {
      outputError = new Error("剧本评估输出被截断,请重试");
    } else {
      try {
        parsed = parseScriptReviewOutput(result.text);
        break;
      } catch (error) {
        const reason = error instanceof z.ZodError
          ? error.issues.map((issue) => `${issue.path.join(".") || "root"}:${issue.code}`).join(", ")
          : "invalid_json";
        outputError = new Error(`剧本评估输出格式不合规,请重试(${reason})`);
      }
    }
    console.warn("[review] invalid output", {
      scriptId: doc.id,
      model: config.model,
      attempt: attempt + 1,
      textLength: result.text?.length ?? 0,
      reason: outputError.message,
    });
  }
  if (!parsed) throw outputError;

  return {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: REVIEW_PROMPT_VERSION,
    pipelineVersion: REVIEW_PIPELINE_VERSION,
    model: config.model,
    configFingerprint: reviewConfigFingerprint(config),
    generatedAt: new Date().toISOString(),
    usage,
    truncated: doc.maybeTruncated,
    aiRate: parsed.aiRate,
    aiSummary: clamp(parsed.aiSummary, 280),
    aiCues: groundReviewCues(doc, parsed.aiCues),
    humanCues: groundReviewCues(doc, parsed.humanCues),
    score: {
      overall: parsed.score.overall,
      dimensions: parsed.score.dimensions,
      highlights: parsed.score.highlights.map((s) => clamp(s, 100)).filter(Boolean).slice(0, 3),
      drawbacks: parsed.score.drawbacks.map((s) => clamp(s, 100)).filter(Boolean).slice(0, 3),
      comment: clamp(parsed.score.comment, 320),
    },
  };
}
