import { z } from "zod";
import type { AppConfig } from "../config.ts";
import type { AnnotationDoc, AnnotationItem, ScriptDoc } from "../types.ts";
import { createLlmClient, type LlmClient, type LlmUsage } from "./llm.ts";
import {
  ANNOTATION_JSON_SCHEMA,
  buildCharacterContext,
  buildChunkInstruction,
  buildHintNote,
  buildScriptContext,
  JSON_FORMAT_NOTE,
  PROMPT_VERSION,
  SYSTEM_PROMPT,
} from "./prompt.ts";
import { StreamArrayParser } from "./stream-json.ts";

const AnnotationOut = z.object({
  index: z.number().int(),
  performance: z.string(),
  scene: z.string(),
  subtext: z.string(),
});

export type AnnotateEvent =
  | { type: "progress"; done: number; total: number }
  | { type: "item"; id: string; item: AnnotationItem; done: number; total: number }
  | { type: "done"; doc: AnnotationDoc; fromCache: boolean };

// 纯兜底防失控:长度主要靠提示词约束,正常输出远低于此
const clamp = (s: string) => {
  const chars = [...s.trim()];
  return chars.length > 120 ? chars.slice(0, 119).join("") + "…" : chars.join("");
};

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

/**
 * 单次 LLM 请求:流式接收,每解析出一条完整标注立刻回调 onItem。
 * 返回本次实际收到的行号集合;截断的尾部由调用方按缺行补请求。
 */
async function requestChunk(
  client: LlmClient,
  context: string,
  indices: number[],
  usage: LlmUsage,
  onItem: (index: number, item: AnnotationItem) => void,
  hint?: string,
): Promise<Set<number>> {
  const wanted = new Set(indices);
  const received = new Set<number>();
  const parser = new StreamArrayParser((obj) => {
    const parsed = AnnotationOut.safeParse(obj);
    if (!parsed.success) return;
    const a = parsed.data;
    if (!wanted.has(a.index) || received.has(a.index)) return;
    received.add(a.index);
    onItem(a.index, {
      performance: clamp(a.performance),
      scene: clamp(a.scene),
      subtext: clamp(a.subtext),
    });
  });

  const result = await client.complete(
    {
      system: SYSTEM_PROMPT,
      jsonNote: JSON_FORMAT_NOTE,
      schema: ANNOTATION_JSON_SCHEMA,
      context,
      instruction: buildChunkInstruction(indices) + buildHintNote(hint),
    },
    (delta) => parser.feed(delta),
  );
  usage.inputTokens += result.usage.inputTokens;
  usage.outputTokens += result.usage.outputTokens;
  usage.cacheReadTokens += result.usage.cacheReadTokens;
  usage.cacheWriteTokens += result.usage.cacheWriteTokens;
  return received;
}

export async function* annotateScript(
  doc: ScriptDoc,
  config: AppConfig,
  hint?: string,
  overview?: { overview?: string; characters?: { name: string; profile: string }[] },
  existingItems?: Record<string, AnnotationItem>,
): AsyncGenerator<AnnotateEvent> {
  const client = createLlmClient(config);
  const indexToId = new Map(doc.paragraphs.map((p) => [p.index, p.id]));
  const items: Record<string, AnnotationItem> = { ...(existingItems ?? {}) };
  const skipped: string[] = [];
  // 干音(预录音效)台词不标注;续标时跳过已标注的行,只标缺失的
  const allDialogue = doc.paragraphs.filter((p) => p.type === "dialogue" && !p.voiceEffect);
  if (allDialogue.length === 0) throw new Error("该剧本没有可标注的台词行");
  const total = allDialogue.length;
  const todo = allDialogue.filter((p) => !items[p.id]).map((p) => p.index);
  let done = total - todo.length; // 续标时从已标数起算

  // 全部已标过(续标但无缺失)→ 直接完成
  if (todo.length === 0) {
    const empty: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    yield { type: "done", doc: finalizeDoc(doc, config, items, skipped, empty), fromCache: false };
    return;
  }

  const chunks: number[][] = [];
  for (let i = 0; i < todo.length; i += config.chunkSize) {
    chunks.push(todo.slice(i, i + config.chunkSize));
  }

  const context = buildScriptContext(doc) + buildCharacterContext(overview);
  const usage: LlmUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  yield { type: "progress", done, total };

  // 顺序执行各块(稳定前缀命中 prompt cache);块内逐条流式产出
  for (const chunk of chunks) {
    const queue = new AsyncQueue<{ id: string; item: AnnotationItem }>();
    const onItem = (index: number, item: AnnotationItem) => {
      const id = indexToId.get(index);
      if (!id || items[id]) return;
      items[id] = item;
      queue.push({ id, item });
    };
    const task = (async () => {
      try {
        const received = await requestChunk(client, context, chunk, usage, onItem, hint);
        // 截断/漏行 → 只对缺失子集补一次请求(流式下截断前的行已经收到了)
        const missing = chunk.filter((i) => !received.has(i));
        if (missing.length > 0) await requestChunk(client, context, missing, usage, onItem, hint);
      } finally {
        queue.close();
      }
    })();

    for (let next = await queue.next(); next !== null; next = await queue.next()) {
      done += 1;
      yield { type: "item", id: next.id, item: next.item, done, total };
    }
    await task; // 把块内的请求错误抛给上层(路由负责退配额)

    for (const index of chunk) {
      const id = indexToId.get(index);
      if (id && !items[id]) skipped.push(id);
    }
  }

  if (Object.keys(items).length === 0) {
    throw new Error("标注全部失败,未生成任何结果");
  }

  yield { type: "done", doc: finalizeDoc(doc, config, items, skipped, usage), fromCache: false };
}

/** 组装"已完成"标注文档(complete:true) */
function finalizeDoc(
  doc: ScriptDoc,
  config: AppConfig,
  items: Record<string, AnnotationItem>,
  skipped: string[],
  usage: LlmUsage,
): AnnotationDoc {
  return {
    scriptId: doc.id,
    contentHash: doc.contentHash,
    promptVersion: PROMPT_VERSION,
    model: config.model,
    generatedAt: new Date().toISOString(),
    usage,
    items,
    skipped,
    complete: true,
  };
}
