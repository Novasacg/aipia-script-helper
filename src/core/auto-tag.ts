import { activeLlmKey, type AppConfig } from "../config.ts";
import type { KVStore } from "../storage/types.ts";
import { getJson } from "../storage/types.ts";
import type { ArticleRecord, ScriptDoc } from "../types.ts";
import { fetchArticleDetail } from "./fetcher.ts";
import { clutterIsCurrent, generateClutter, saveClutter } from "./clutter.ts";
import { configForTask } from "./settings.ts";
import { generateTags, knownUpstreamTags, loadTags, saveAiTags, tagInputFingerprint, TAG_PROMPT_VERSION } from "./tags.ts";

export type AutoTagOutcome = "tagged" | "up-to-date" | "manual" | "missing" | "no-key" | "failed";

export interface AutoTaggerOptions {
  store: KVStore;
  config: AppConfig;
  /** 测试注入假模型 */
  generate?: typeof generateTags;
  /** 测试注入假的制作信息识别 */
  generateClutter?: typeof generateClutter;
  /** 新本没有上游 tag 时是否补抓(默认是;测试关掉避免联网) */
  fetchUpstream?: boolean;
  log?: (message: string) => void;
}

/**
 * 新剧本入库后在后台打分类标签(低思考强度的 tag 任务)。
 * - 串行队列:同一时间只打一本，模型调用另受全局 LLM 并发上限约束;
 * - 去重:排队中的本号重复入队会被忽略;正在打的本号再次入库只补排一次，到时按指纹判断是否需要;
 * - 指纹没变 / 人工标签 / 没配密钥都直接跳过;失败只记日志，不重试(每日定时任务兜底)。
 */
export class AutoTagger {
  readonly #opts: AutoTaggerOptions;
  readonly #queue: string[] = [];
  readonly #queued = new Set<string>();
  #running: Promise<void> | null = null;
  readonly outcomes: { id: string; outcome: AutoTagOutcome }[] = [];
  readonly clutterOutcomes: { id: string; outcome: AutoTagOutcome }[] = [];

  constructor(opts: AutoTaggerOptions) {
    this.#opts = opts;
  }

  schedule(id: string): boolean {
    if (this.#queued.has(id)) return false;
    this.#queued.add(id);
    this.#queue.push(id);
    this.#running ??= this.#drain().finally(() => {
      this.#running = null;
    });
    return true;
  }

  /** 测试用:等队列清空 */
  async idle(): Promise<void> {
    while (this.#running) await this.#running;
  }

  async #drain(): Promise<void> {
    while (this.#queue.length) {
      const id = this.#queue.shift()!;
      this.#queued.delete(id);
      let outcome: AutoTagOutcome;
      try {
        outcome = await this.tagOne(id);
      } catch (error) {
        outcome = "failed";
        this.#log(`[auto-tag] ${id} 打标签失败:${error instanceof Error ? error.message : String(error)}`);
      }
      this.outcomes.push({ id, outcome });
      if (this.outcomes.length > 200) this.outcomes.splice(0, this.outcomes.length - 200);
      // 同一队列里接着识别制作信息(各自失败互不影响，都不重试，每日定时任务兜底)
      let clutter: AutoTagOutcome;
      try {
        clutter = await this.clutterOne(id);
      } catch (error) {
        clutter = "failed";
        this.#log(`[auto-clutter] ${id} 识别制作信息失败:${error instanceof Error ? error.message : String(error)}`);
      }
      this.clutterOutcomes.push({ id, outcome: clutter });
      if (this.clutterOutcomes.length > 200) this.clutterOutcomes.splice(0, this.clutterOutcomes.length - 200);
    }
  }

  async tagOne(id: string): Promise<AutoTagOutcome> {
    const { store } = this.#opts;
    const doc = await getJson<ScriptDoc>(store, `script:${id}`);
    if (!doc) return "missing";
    const prev = await loadTags(store, id);
    if (prev?.source === "manual") return "manual";
    const article = await getJson<ArticleRecord>(store, `article:${id}`);
    let upstreamTags = knownUpstreamTags(prev, article?.upstreamTags);
    const fp = await tagInputFingerprint(doc, upstreamTags ?? []);
    if (prev && prev.tagPromptVersion === TAG_PROMPT_VERSION && prev.inputFingerprint === fp) return "up-to-date";

    const config = await configForTask(store, this.#opts.config, "tag");
    if (!activeLlmKey(config)) return "no-key";
    const source = article?.source ?? doc.source;
    if (!upstreamTags && this.#opts.fetchUpstream !== false && source !== "upload" && /^\d+$/.test(id)) {
      upstreamTags = await fetchArticleDetail(id).then((d) => d.upstreamTags).catch(() => null);
    }
    const tags = await (this.#opts.generate ?? generateTags)(doc, config, upstreamTags ?? []);
    if (!(await saveAiTags(store, id, tags))) return "manual";
    this.#log(`[auto-tag] ${id} era=${tags.era ?? "null"} genres=${tags.genres.join(",") || "-"} tokens=${tags.usage?.inputTokens ?? 0}+${tags.usage?.outputTokens ?? 0}`);
    return "tagged";
  }

  async clutterOne(id: string): Promise<AutoTagOutcome> {
    const { store } = this.#opts;
    const doc = await getJson<ScriptDoc>(store, `script:${id}`);
    if (!doc) return "missing";
    if (await clutterIsCurrent(store, doc)) return "up-to-date";
    const config = await configForTask(store, this.#opts.config, "clutter");
    if (!activeLlmKey(config)) return "no-key";
    const result = await (this.#opts.generateClutter ?? generateClutter)(doc, config);
    await saveClutter(store, id, result);
    this.#log(`[auto-clutter] ${id} 折叠区间=${result.ranges.map((r) => `${r.start}-${r.end}`).join(",") || "无"} tokens=${result.usage?.inputTokens ?? 0}+${result.usage?.outputTokens ?? 0}`);
    return "tagged";
  }

  #log(message: string): void {
    (this.#opts.log ?? console.log)(message);
  }
}
