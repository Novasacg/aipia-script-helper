import { addUsage } from "./llm-usage.ts";
import { z } from "zod";
import type { AppConfig, OpenAIReasoningEffort } from "../config.ts";
import type { AnnotationDoc, AnnotationItem, ScriptDoc, StoredIntensityCurve } from "../types.ts";
import { sha256Hex } from "./hash.ts";
import { createLlmClient } from "./llm.ts";
import {
  DEFAULT_FIRST_CHUNK_REPLY,
  formatCacheHitRate,
  supportsFirstChunkReplay,
  llmReasoningFingerprint,
  promptCacheKey,
  reasoningOutputBudget,
  REPAIR_FIRST_CHUNK_REPLY,
  shouldReplayFirstChunk,
  WarmAnchorCache,
} from "./llm-compat.ts";
import type { LlmClient, LlmContextCache, LlmUsage } from "./llm-types.ts";
import {
  ANNOTATION_JSON_SCHEMA,
  ANNOTATION_REPAIR_NOTE,
  buildChunkInstruction,
  buildHintNote,
  buildScriptContext,
  JSON_FORMAT_NOTE,
  normalizedHint,
  PHRASING_MAX_CHARS,
  PROMPT_VERSION,
  SYSTEM_PROMPT,
} from "./prompt.ts";
import { parseJsonValue } from "./json-repair.ts";
import { StreamArrayParser } from "./stream-json.ts";
import { isRetryableLlmReadError } from "./llm-stream.ts";
import { normalizeAnnotationItem } from "./annotation-output.ts";
import {
  CURVE_INSTRUCTION_NOTE,
  curveTag,
  type IntensityCurve,
  planIntensityCurve,
  storeCurve,
} from "./intensity-curve.ts";

const AnnotationOut = z.object({
  index: z.preprocess((value) => {
    if (typeof value === "number") return value;
    if (typeof value !== "string" || !/^\s*#?\d+\s*$/u.test(value)) return value;
    return Number(value.trim().replace(/^#/u, ""));
  }, z.number().int().nonnegative()),
  performance: z.string(),
  scene: z.string().optional().default(""),
  subtext: z.string().optional().default(""),
  // 朗读信号由 normalizeAnnotationItem 校验,不合格只丢信号
  voice: z.unknown().optional(),
  phrasing: z.unknown().optional(),
  entry: z.unknown().optional(),
  intensity: z.unknown().optional(),
  distance: z.unknown().optional(),
});

export type AnnotateEvent =
  | { type: "progress"; done: number; total: number; chunk?: number; chunks?: number }
  | { type: "item"; id: string; item: AnnotationItem; done: number; total: number }
  /** 开着强度曲线时排好曲线后发一次,路由把它存进续标进度 */
  | { type: "curve"; curve: StoredIntensityCurve }
  | { type: "done"; doc: AnnotationDoc; fromCache: boolean };

const DEFAULT_STARTER_CHUNK_SIZE = 10;
const DEFAULT_FOLLOWUP_CHUNK_SIZE = 20;
const DEFAULT_PREFETCH_CONCURRENCY = 3;
const CHECKPOINT_INITIAL_ITEMS = 12;
const CHECKPOINT_MAX_ITEMS = 96;
const CHECKPOINT_MAX_DELAY_MS = 30_000;
/** 5 = 全文上下文 + 统一输出格式；空值/超长/错误行号不再作为成功条目。 */
export const ANNOTATION_PIPELINE_VERSION = 5;

const annotationWarmAnchors = new WarmAnchorCache();

/** 仅供测试复位标注首块缓存锚点记忆。 */
export function resetAnnotationWarmAnchors(): void {
  annotationWarmAnchors.clear();
}

/**
 * 标注 partial 的自适应落盘节流器。
 *
 * 首批仍保持旧版 12 条的恢复边界，随后批量翻倍并封顶 96 条；
 * 慢速生成时最多 30 秒就在下一条到达时落盘。正常中断仍由路由强制保存最新全量 partial。
 */
export class AnnotationCheckpointSchedule {
  readonly #now: () => number;
  #savedItems = 0;
  #batchItems = CHECKPOINT_INITIAL_ITEMS;
  #savedAt: number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
    this.#savedAt = now();
  }

  shouldSave(producedItems: number): boolean {
    const pending = producedItems - this.#savedItems;
    return pending >= this.#batchItems ||
      (pending > 0 && this.#now() - this.#savedAt >= CHECKPOINT_MAX_DELAY_MS);
  }

  markSaved(producedItems: number): void {
    this.#savedItems = producedItems;
    this.#savedAt = this.#now();
    this.#batchItems = Math.min(CHECKPOINT_MAX_ITEMS, this.#batchItems * 2);
  }

  get savedItems(): number {
    return this.#savedItems;
  }
}

export function annotationConfigFingerprint(config: AppConfig): string {
  const baseUrl = config.provider === "openai" ? config.openaiCompatBaseUrl : config.anthropicBaseUrl;
  const format = config.provider === "openai" ? config.openaiCompatFormat : "";
  const reasoning = llmReasoningFingerprint(config);
  return `${config.provider}|${format}|${baseUrl}|${config.model}|reasoning:${reasoning}|pipeline:${ANNOTATION_PIPELINE_VERSION}`;
}

export function buildAnnotationChunks(
  indices: number[],
  configOrChunkSize: number | Pick<AppConfig, "chunkSize" | "annotationStarterChunkSize" | "annotationFollowupChunkSize">,
): number[][] {
  let config: Pick<AppConfig, "chunkSize" | "annotationStarterChunkSize" | "annotationFollowupChunkSize"> | null = null;
  let rawSize: number;
  if (typeof configOrChunkSize === "number") {
    rawSize = configOrChunkSize;
  } else {
    config = configOrChunkSize;
    rawSize = config.chunkSize;
  }
  const size = Math.max(1, Math.floor(rawSize));
  const starterSize = Math.max(1, Math.floor(config?.annotationStarterChunkSize ?? DEFAULT_STARTER_CHUNK_SIZE));
  const followupCap = Math.max(starterSize, Math.floor(config?.annotationFollowupChunkSize ?? DEFAULT_FOLLOWUP_CHUNK_SIZE));
  if (indices.length === 0) return [];
  if (size < starterSize || indices.length <= size) {
    const chunks: number[][] = [];
    for (let i = 0; i < indices.length; i += size) chunks.push(indices.slice(i, i + size));
    return chunks;
  }

  const chunks: number[][] = [indices.slice(0, starterSize)];
  // 云端实测 gpt-5.5 一次吐 40 条 JSON 会超过 2 分钟;小块更早出结果,靠预取保持吞吐。
  const followupSize = Math.max(starterSize, Math.min(followupCap, size));
  for (let i = starterSize; i < indices.length; i += followupSize) {
    chunks.push(indices.slice(i, i + followupSize));
  }
  return chunks;
}

/** 标注上下文始终是完整剧本正文；所有分组复用同一稳定前缀。 */
export function buildAnnotationContext(doc: ScriptDoc): string {
  return buildScriptContext(doc);
}

/** 简单异步队列:LLM 流式解析出的标注逐条推入,生成器逐条取出 */
class AsyncQueue<T> {
  private items: T[] = [];
  private resolvers: ((v: T | null) => void)[] = [];
  private closed = false;

  push(item: T): void {
    const r = this.resolvers.shift();
    if (r) r(item);
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    for (const r of this.resolvers.splice(0)) r(null);
  }

  async next(): Promise<T | null> {
    if (this.items.length > 0) return this.items.shift()!;
    if (this.closed) return null;
    return new Promise((r) => this.resolvers.push(r));
  }
}

type IndexedScript = {
  byIndex: Map<number, ScriptDoc["paragraphs"][number]>;
  phrasingTokens: Map<number, number>;
};

/** 预览可以随时发送。只有 complete 正常返回的本轮结果能交给续标进度。 */
async function requestChunk(
  client: LlmClient,
  doc: ScriptDoc,
  indexed: IndexedScript,
  provider: AppConfig["provider"],
  model: string,
  context: string,
  cacheKey: string,
  chunkIndex: number,
  totalChunks: number,
  attempt: number,
  indices: number[],
  usage: LlmUsage,
  onItem: (index: number, item: AnnotationItem) => void,
  hint?: string,
  signal?: AbortSignal,
  repair = false,
  effort: OpenAIReasoningEffort = "high",
  curve?: IntensityCurve,
  contextCacheName?: string,
  firstChunkInstruction?: string,
  onWarmAnchor?: (instruction: string) => void,
): Promise<Map<number, AnnotationItem>> {
  const wanted = new Set(indices);
  const received = new Map<number, AnnotationItem>();
  const phrasingTokens = Math.ceil(indices.reduce((sum, i) => sum + (indexed.phrasingTokens.get(i) ?? 0), 0));
  const instruction = buildChunkInstruction(doc, indices, curve && ((index) => {
    const point = curve.get(index);
    return point ? curveTag(point) : "";
  }), indexed.byIndex)
    + (curve ? CURVE_INSTRUCTION_NOTE : "") + buildHintNote(hint) + (repair ? ANNOTATION_REPAIR_NOTE : "");
  let anchored = Boolean(firstChunkInstruction);
  const markAnchored = () => {
    if (anchored) return;
    anchored = true;
    onWarmAnchor?.(instruction);
  };
  const acceptObject = (obj: unknown) => {
    const parsed = AnnotationOut.safeParse(obj);
    if (!parsed.success) return;
    const a = parsed.data;
    if (!wanted.has(a.index) || received.has(a.index)) return;
    const item = normalizeAnnotationItem(a);
    if (!item) return;
    const point = curve?.get(a.index);
    if (point) item.intensity = point.intensity;
    received.set(a.index, item);
    // 流式阶段已收到有效条目，说明上游预填充已完成并写下前缀缓存；即便随后断流也可安全复用锚点。
    markAnchored();
    onItem(a.index, item);
  };
  const parser = new StreamArrayParser(acceptObject);

  const replay = shouldReplayFirstChunk(model, { firstChunkInstruction, instruction });
  const result = await client.complete(
    {
      system: SYSTEM_PROMPT,
      jsonNote: JSON_FORMAT_NOTE,
      schema: ANNOTATION_JSON_SCHEMA,
      context,
      cacheKey,
      ...(contextCacheName ? { contextCacheName } : {}),
      instruction,
      firstChunkInstruction,
      firstChunkReply: repair ? REPAIR_FIRST_CHUNK_REPLY : DEFAULT_FIRST_CHUNK_REPLY,
      // 可见输出约 360 token/行(三项 + voice),phrasing 再把台词抄一遍(按字数加),封顶 10k;
      // 再按思考强度追加 reasoning 余量,防止高强度时被截断。
      maxOutputTokens: reasoningOutputBudget(Math.min(10_000, Math.max(1_600, indices.length * 360 + phrasingTokens)), effort),
      signal,
    },
    (delta) => parser.feed(delta),
  );
  // 明确的长度截断终态允许保留已闭合元素。正常终态以完整正文为准，连缺失行也重新计算。
  if (!result.truncated || result.text) {
    received.clear();
    if (result.text) for (const obj of annotationObjectsFromText(result.text)) acceptObject(obj);
  }
  if (result.usage.inputTokens > 0 || (!result.truncated && received.size > 0)) {
    markAnchored();
  }
  addUsage(usage, result.usage);
  if (result.usage.inputTokens > 0 || result.usage.outputTokens > 0 || result.usage.cacheReadTokens > 0) {
    const hitRate = formatCacheHitRate(provider, result.usage);
    console.log(
      `[annotate] ${doc.id} chunk=${chunkIndex + 1}/${totalChunks} attempt=${attempt + 1} lines=${received.size}/${indices.length} model=${model} replay=${replay ? 1 : 0} in=${result.usage.inputTokens} cached=${result.usage.cacheReadTokens}(${hitRate}) write=${result.usage.cacheWriteTokens} out=${result.usage.outputTokens} ${result.timing?.totalMs ?? 0}ms${result.truncated ? " truncated" : ""}`,
    );
  }
  return received;
}

function annotationObjectsFromText(text: string): unknown[] {
  let value: unknown;
  try {
    value = parseJsonValue(text);
  } catch {
    // 带有多段说明的中转可能无法整体解析，只在终态正文内重新定位正式数组。
    const rows: unknown[] = [];
    new StreamArrayParser(row => rows.push(row)).feed(text);
    return rows;
  }
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  const obj = value as Record<string, unknown>;
  if (Array.isArray(obj.annotations)) return obj.annotations;
  if (obj.index !== undefined) return [obj];
  if (obj.annotations && typeof obj.annotations === "object") {
    return Object.entries(obj.annotations as Record<string, unknown>).map(([index, item]) =>
      item && typeof item === "object" ? { index, ...(item as Record<string, unknown>) } : item
    );
  }
  return [];
}

export function annotationComplete(skipped: string[]): boolean {
  return skipped.length === 0;
}

type Row = { id: string; item: AnnotationItem };
type ChunkUpdate = Row | { batch: Row[] };

export interface AnnotateOptions {
  existingUsage?: LlmUsage;
  /** 每次请求通过终态校验后，串行通知持久化方。预览不走此路径。 */
  onConfirmed?: (batch: readonly Row[], usage: LlmUsage) => Promise<void>;
  hint?: string;
  existingItems?: Record<string, AnnotationItem>;
  client?: LlmClient;
  signal?: AbortSignal;
  /** 实验:整本强度曲线,交给每个分组请求;续标时传开始时排的那条 */
  curve?: IntensityCurve;
  /** 没传 curve 时先排一条(后台开着强度曲线的新标注) */
  planCurve?: boolean;
}

export async function* annotateScript(
  doc: ScriptDoc,
  config: AppConfig,
  options: AnnotateOptions = {},
): AsyncGenerator<AnnotateEvent> {
  const { hint, existingItems, client: clientOverride, signal, planCurve } = options;
  let curve = options.curve;
  const client = clientOverride ?? createLlmClient(config);
  const indexed: IndexedScript = { byIndex: new Map(), phrasingTokens: new Map() };
  for (const paragraph of doc.paragraphs) {
    indexed.byIndex.set(paragraph.index, paragraph);
    const chars = Array.from(paragraph.text).length;
    indexed.phrasingTokens.set(paragraph.index, Math.min(PHRASING_MAX_CHARS, chars) * 1.5 + (chars >= 40 ? 200 : 0));
  }
  const items: Record<string, AnnotationItem> = Object.create(null);
  const skipped: string[] = [];
  // 干音(预录音效)台词不标注;续标时跳过已标注的行,只标缺失的
  const allDialogue = doc.paragraphs.filter((p) => p.type === "dialogue" && !p.voiceEffect);
  if (allDialogue.length === 0) throw new Error("该剧本没有可标注的台词行");
  const total = allDialogue.length;
  // 旧版断流可能留下“全部行都有”的 partial，不能在无模型确认时直接转正。
  if (existingItems && allDialogue.some(p => !Object.hasOwn(existingItems, p.id))) {
    for (const p of allDialogue) if (Object.hasOwn(existingItems, p.id)) items[p.id] = existingItems[p.id]!;
  }
  const todo = allDialogue.filter(p => !Object.hasOwn(items, p.id)).map(p => p.index);
  let done = total - todo.length;

  const workController = new AbortController();
  let hasAuthoritativeError = false;
  let authoritativeError: unknown;
  const stopAll = (error: unknown) => {
    if (!hasAuthoritativeError) {
      hasAuthoritativeError = true;
      authoritativeError = error;
    }
    if (!workController.signal.aborted) workController.abort(error);
  };
  const stopForExternalAbort = () => {
    const error = signal?.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error("标注连接已中断"), { name: "AbortError" });
    stopAll(error);
  };
  if (signal?.aborted) stopForExternalAbort();
  else signal?.addEventListener("abort", stopForExternalAbort, { once: true });
  const ensureNotAborted = () => {
    if (workController.signal.aborted) throw authoritativeError ?? workController.signal.reason;
  };

  const chunks = buildAnnotationChunks(todo, config);
  const context = buildAnnotationContext(doc);
  const cacheKey = promptCacheKey("ann", await sha256Hex(context));

  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  if (options.existingUsage) addUsage(usage, options.existingUsage);

  type ChunkJob = {
    queue: AsyncQueue<ChunkUpdate>;
    task: Promise<void>;
    error: () => unknown;
  };

  const prefetchLimit = Math.max(
    1,
    Math.floor(config.annotationPrefetchConcurrency || DEFAULT_PREFETCH_CONCURRENCY),
  );
  const jobs = new Map<number, ChunkJob>();
  let nextChunkToStart = 0;
  let contextCache: LlmContextCache | null = null;
  // 冷启动预热闸门:显式缓存未建立时先单独跑完首块写稳 KV 前缀缓存,再放行并发预取,避免多块同时 miss。
  let cacheWarmed = false;
  let anchorKey = "";
  let firstChunkInstruction: string | undefined;
  const recordWarmAnchor = (instruction: string) => {
    if (!anchorKey || firstChunkInstruction) return;
    firstChunkInstruction = instruction;
    annotationWarmAnchors.set(anchorKey, instruction);
  };

  const startChunkJob = (chunkIndex: number, chunk: number[]): ChunkJob => {
    const queue = new AsyncQueue<ChunkUpdate>();
    const ready = new Map<number, Row>();
    const shown = new Map<number, AnnotationItem>();
    let nextPosition = 0;
    let taskError: unknown;
    const flushReady = (skipGaps = false) => {
      while (nextPosition < chunk.length) {
        const index = chunk[nextPosition];
        const next = ready.get(index);
        if (!next) {
          if (!skipGaps) break;
          nextPosition += 1;
          continue;
        }
        ready.delete(index);
        shown.set(index, next.item);
        nextPosition += 1;
        queue.push(next);
      }
    };
    const onItem = (index: number, item: AnnotationItem) => {
      if (workController.signal.aborted) return;
      const id = indexed.byIndex.get(index)?.id;
      if (!id) return;
      const previous = shown.get(index);
      if (previous) {
        if (JSON.stringify(previous) !== JSON.stringify(item)) {
          shown.set(index, item);
          queue.push({ id, item });
        }
        return;
      }
      ready.set(index, { id, item });
      flushReady();
    };
    const task = (async () => {
      try {
        let pending = chunk;
        let verificationError: unknown;
        // 缺行和暂时断流共用一次补请求预算，不层叠无限重试。
        for (let attempt = 0; attempt < 2; attempt++) {
          ensureNotAborted();
          try {
            const received = await requestChunk(
              client,
              doc,
              indexed,
              config.provider,
              config.model,
              context,
              cacheKey,
              chunkIndex,
              chunks.length,
              attempt,
              pending,
              usage,
              onItem,
              hint,
              workController.signal,
              attempt > 0,
              config.openaiReasoningEffort,
              curve,
              contextCache?.name,
              firstChunkInstruction,
              recordWarmAnchor,
            );
            const batch: Row[] = [];
            for (const [index, item] of received) {
              const id = indexed.byIndex.get(index)!.id;
              items[id] = item;
              batch.push({ id, item });
            }
            queue.push({ batch });
            pending = pending.filter(index => !received.has(index));
            if (verificationError && pending.length) throw verificationError;
          } catch (error) {
            if (workController.signal.aborted || attempt > 0 || !isRetryableLlmReadError(error)) throw error;
            // 本轮预览全部未经确认，必须重试整轮，不能只重试尚未预览的行。
            verificationError = error;
            continue;
          }
          if (pending.length === 0) break;
        }
      } catch (err) {
        stopAll(err);
        taskError = authoritativeError;
      } finally {
        // 缺行重试仍失败时跳过缺口，把已经拿到的后续行继续按正文顺序交给上层保存。
        flushReady(true);
        queue.close();
      }
    })();
    return { queue, task, error: () => taskError };
  };

  const fillPrefetch = () => {
    ensureNotAborted();
    const limit = cacheWarmed ? prefetchLimit : 1;
    while (nextChunkToStart < chunks.length && jobs.size < limit) {
      jobs.set(nextChunkToStart, startChunkJob(nextChunkToStart, chunks[nextChunkToStart]));
      nextChunkToStart += 1;
    }
  };

  const displayed = new Set<string>();
  async function* drain(job: ChunkJob): AsyncGenerator<AnnotateEvent> {
    for (let next = await job.queue.next(); next !== null; next = await job.queue.next()) {
      if ("batch" in next) {
        await options.onConfirmed?.(next.batch, { ...usage });
      } else {
        if (!displayed.has(next.id)) done++;
        displayed.add(next.id);
        yield { type: "item", id: next.id, item: next.item, done, total };
      }
    }
  }

  // 首块预热写稳缓存后并发预取最多 prefetchLimit 组;消费仍按 chunkIndex 顺序,后组先完成也不会越序上屏。
  try {
    yield { type: "progress", done, total };
    if (!curve && planCurve) {
      try {
        const planned = await planIntensityCurve(client, doc, context, usage, config.openaiReasoningEffort, workController.signal);
        if (planned.planned > 0) curve = planned.curve;
        else console.warn("[annotate] intensity curve empty, annotating without it", { scriptId: doc.id });
      } catch (error) {
        // 排曲线失败不拖垮标注:照常标,只是没有曲线
        if (workController.signal.aborted) throw error;
        console.warn("[annotate] intensity curve failed, annotating without it", { scriptId: doc.id });
      }
      if (curve) yield { type: "curve", curve: storeCurve(curve) };
    }
    if (supportsFirstChunkReplay(config)) {
      const curveKey = curve ? await sha256Hex(JSON.stringify(storeCurve(curve))) : "";
      anchorKey = [cacheKey, annotationConfigFingerprint(config), await sha256Hex(normalizedHint(hint)), curveKey].join("|");
      firstChunkInstruction = annotationWarmAnchors.get(anchorKey);
    }
    if (chunks.length >= 2 && client.createContextCache) {
      try {
        contextCache = await client.createContextCache({
          system: SYSTEM_PROMPT,
          jsonNote: JSON_FORMAT_NOTE,
          context,
          ttlSeconds: 600,
          signal: workController.signal,
        });
        if (contextCache) cacheWarmed = true;
      } catch (error) {
        if (workController.signal.aborted) throw error;
      }
    }
    for (const [chunkIndex, chunk] of chunks.entries()) {
      ensureNotAborted();
      yield { type: "progress", done, total, chunk: chunkIndex + 1, chunks: chunks.length };
      fillPrefetch();
      const job = jobs.get(chunkIndex) ?? startChunkJob(chunkIndex, chunk);
      jobs.set(chunkIndex, job);

      yield* drain(job);
      await job.task;
      const taskError = job.error();
      if (hasAuthoritativeError) throw authoritativeError;
      if (taskError) throw taskError; // 把块内的请求错误抛给上层(路由负责退配额)
      jobs.delete(chunkIndex);
      if (!cacheWarmed) cacheWarmed = true;
      fillPrefetch();

      for (const index of chunk) {
        const id = indexed.byIndex.get(index)?.id;
        if (id && !Object.hasOwn(items, id)) skipped.push(id);
      }
    }
  } catch (error) {
    stopAll(error);
    await Promise.allSettled([...jobs.values()].map((job) => job.task));
    // 预取组也可能已产出有效条目。失败时按组序排空所有队列，交给路由落 partial；
    // 不能只保存当前组，否则后组已消耗 token 的结果会丢失并在续标时重复生成。
    if (!signal?.aborted) {
      for (const job of jobs.values()) yield* drain(job);
    }
    throw authoritativeError;
  } finally {
    signal?.removeEventListener("abort", stopForExternalAbort);
    // 任一块失败、断连或消费者提前停止时，立即取消所有未收尾预取，避免继续烧 token。
    if (jobs.size > 0) {
      if (!workController.signal.aborted) {
        stopAll(Object.assign(new Error("标注生成已停止"), { name: "AbortError" }));
      }
      await Promise.allSettled([...jobs.values()].map((job) => job.task));
    }
    if (contextCache) await contextCache.release();
  }

  if (Object.keys(items).length === 0) {
    throw new Error("标注全部失败,未生成任何结果");
  }

  yield {
    type: "done",
    doc: finalizeDoc(doc, config, items, skipped, usage, curve),
    fromCache: false,
  };
}

/** 组装"已完成"标注文档(complete:true) */
function finalizeDoc(
  doc: ScriptDoc,
  config: AppConfig,
  items: Record<string, AnnotationItem>,
  skipped: string[],
  usage: LlmUsage,
  curve?: IntensityCurve,
): AnnotationDoc {
  return {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: PROMPT_VERSION,
    model: config.model,
    configFingerprint: annotationConfigFingerprint(config),
    generatedAt: new Date().toISOString(),
    usage,
    items,
    skipped,
    complete: annotationComplete(skipped),
    ...(curve ? { intensityCurve: storeCurve(curve) } : {}),
  };
}
