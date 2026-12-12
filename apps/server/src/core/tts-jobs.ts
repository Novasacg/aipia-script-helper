import { isCurrentScriptGeneration, ScriptUnavailableError, type ScriptGenerationToken } from "./script-lifecycle.ts";
import type { KVStore } from "../storage/types.ts";
import { TtsBusyError, TtsUpstreamError, type SpeechTake, type TtsAudio } from "./tts.ts";
import type { SpeechFeatures } from "./tts-select.ts";

/**
 * 示范朗读的合成任务:和标注任务一样不绑在 HTTP 连接上。
 * 上游边出音频边存进任务,任意多个播放请求都从头读、跟着读到结尾;读的人走了任务照常跑完落缓存,
 * 所以「预取下一句」只要发起任务、不必读。注册表与播放票据都在进程内存:多实例部署需改共享存储。
 */
export interface TtsJob {
  contentType: string;
  /** 一份从头开始的音频流;任务失败时在已收到的部分之后报错 */
  open(): ReadableStream<Uint8Array>;
  /** 收齐的整段音频;失败时 reject(TtsUpstreamError) */
  done: Promise<TtsAudio>;
}

/**
 * 把上游音频流转成任务:收着存着,同时供任意多个读者回放。
 * settle 在收齐(或失败)后、读者看到结尾之前跑完——播放流结束时缓存已经落好。
 */
export function relayTtsAudio(
  contentType: string,
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
  settle: (audio: TtsAudio | null, error: unknown) => Promise<void> = async () => {},
): TtsJob {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let ended = false;
  let failure: unknown = null;
  let waiters: (() => void)[] = [];
  const wake = () => {
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve();
  };

  const collect = async (): Promise<TtsAudio> => {
    const reader = source.getReader();
    try {
      for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        size += value.byteLength;
        if (size > maxBytes) throw new TtsUpstreamError(200, `语音服务返回的音频过大(超过 ${maxBytes} 字节)`);
        chunks.push(value);
        wake();
      }
      if (!size) throw new TtsUpstreamError(200, "语音服务返回了空音频");
    } catch (error) {
      reader.cancel().catch(() => {});
      throw error instanceof TtsUpstreamError
        ? error
        : new TtsUpstreamError(0, `语音流中断:${error instanceof Error ? error.message : String(error)}`);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { contentType, bytes };
  };

  const done = (async (): Promise<TtsAudio> => {
    let audio: TtsAudio | null = null;
    try {
      audio = await collect();
    } catch (error) {
      failure = error;
    }
    try {
      await settle(audio, failure);
    } catch (error) {
      console.warn("[tts] 合成任务收尾失败:", error);
    }
    ended = true;
    wake();
    if (!audio) throw failure;
    return audio;
  })();
  done.catch(() => {}); // 失败由调用方处理;这里只防未处理的 rejection

  return {
    contentType,
    done,
    open() {
      let index = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          while (index >= chunks.length && !ended) await new Promise<void>((resolve) => waiters.push(resolve));
          if (index < chunks.length) controller.enqueue(chunks[index++]);
          else if (failure) controller.error(failure);
          else controller.close();
        },
      });
    },
  };
}

/**
 * 同一句合成几遍、留最稳的那遍。第 0 遍边合成边播(首包不变,听的人读到的始终是一整遍);
 * 其余几遍(`more`,通常等第 0 遍响应头对了才发)后台收齐,全部结束后由 choose 量过挑一遍,
 * settle 收到挑中的那遍(全失败为 null)。任务的 done 在挑完、settle 跑完才结束,
 * 登记在注册表里的任务撤下之前缓存已落好;挑完之后才来的读者直接读挑中的那遍。
 * 只有一遍时就是 relayTtsAudio。
 */
export function relayTtsTakes(
  first: SpeechTake,
  more: Promise<SpeechTake>[],
  maxBytes: number,
  choose: (features: SpeechFeatures[]) => Promise<number>,
  settle: (audio: TtsAudio | null, error: unknown, selected: SpeechTake | null) => Promise<void>,
): TtsJob {
  if (!more.length) return relayTtsAudio(first.contentType, first.body, maxBytes, (audio, error) =>
    settle(audio, error, audio ? first : null));
  interface Relayed { take: SpeechTake; job: TtsJob; failed: boolean }
  const relay = (take: SpeechTake): Relayed => {
    const entry: Relayed = { take, job: relayTtsAudio(take.contentType, take.body, maxBytes), failed: false };
    entry.job.done.catch(() => { entry.failed = true; });
    return entry;
  };
  const takes = [relay(first)];
  let chosen: TtsJob | null = null;

  const done = (async (): Promise<TtsAudio> => {
    const started = await Promise.allSettled(more.map(async (take) => {
      const entry = relay(await take);
      takes.push(entry);
      return entry;
    }));
    for (const result of started) {
      // 排队等不到空位就不发了(见 tts-gate.ts),这句只用第一遍,不算错
      if (result.status === "rejected" && !(result.reason instanceof TtsBusyError)) console.warn("[tts] 备选那遍没合成:", errorText(result.reason));
    }
    const entries = [takes[0]!, ...started.flatMap((result) => result.status === "fulfilled" ? [result.value] : [])];
    const results = await Promise.allSettled(entries.map((entry) => entry.job.done));
    const ok: { entry: Relayed; audio: TtsAudio }[] = [];
    results.forEach((result, i) => {
      if (result.status === "fulfilled") ok.push({ entry: entries[i]!, audio: result.value });
      else if (i > 0) console.warn("[tts] 备选那遍中途失败:", errorText(result.reason));
    });
    let index = 0;
    if (ok.length > 1) {
      try {
        index = await choose(ok.map(({ entry }) => entry.take.features()));
      } catch (error) {
        console.warn("[tts] 挑选失败,留第一遍:", error);
      }
    }
    const pick = ok[index] ?? null;
    if (pick) chosen = pick.entry.job;
    const failure = pick ? null : results[0]!.status === "rejected" ? results[0]!.reason : null;
    try {
      await settle(pick?.audio ?? null, failure, pick?.entry.take ?? null);
    } catch (error) {
      console.warn("[tts] 合成任务收尾失败:", error);
    }
    if (!pick) throw failure;
    return pick.audio;
  })();
  done.catch(() => {});

  return {
    contentType: first.contentType,
    done,
    // 挑好了读挑中的;还没挑好读第 0 遍,它已失败就换一遍还在合成的
    open: () => (chosen ?? (takes.find((entry) => !entry.failed) ?? takes[0]!).job).open(),
  };
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 播放票据的有效期:够把一本剧本连读完,又不至于长期有效 */
export const TTS_TICKET_TTL_MS = 30 * 60_000;
const MAX_TICKETS = 10_000;

const FALLBACK_TTL_MS = 2 * 60_000;
const FALLBACK_BYTES = 32 * 1024 * 1024;

interface Ticket {
  generation?: ScriptGenerationToken;
  store: KVStore;
  key: string;
  expiresAt: number;
}

/**
 * 进行中的合成任务(按 store + 缓存键)和播放票据。
 * `<audio src>` 发不了 Authorization 头,所以鉴权在发票据时做:登录用户 POST 换一张随机票据,
 * 播放器拿票据 GET 音频。票据只能读那一句的音频,不能触发合成。
 */
export class TtsJobRegistry {
  private readonly jobs = new WeakMap<KVStore, Map<string, TtsJob>>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly completed = new Map<string, { generation: ScriptGenerationToken; audio: TtsAudio; until: number }>();
  private fallbackBytes = 0;

  private sweep(now: number, deleted?: { store: KVStore; id: string }) {
    for (const [key, entry] of this.completed) {
      if (entry.until <= now || (entry.generation.store === deleted?.store && entry.generation.id === deleted.id)) {
        this.completed.delete(key);
        this.fallbackBytes -= entry.audio.bytes.length;
      }
    }
  }

  remember(generation: ScriptGenerationToken, key: string, audio: TtsAudio, now = Date.now()): boolean {
    this.sweep(now);
    if (!isCurrentScriptGeneration(generation.store, generation)) return false;
    const bytes = this.fallbackBytes + audio.bytes.length - (this.completed.get(key)?.audio.bytes.length ?? 0);
    if (bytes > FALLBACK_BYTES) return false;
    this.fallbackBytes = bytes;
    this.completed.set(key, { generation, audio, until: now + FALLBACK_TTL_MS });
    return true;
  }

  fallback(store: KVStore, key: string, now = Date.now()): TtsAudio | null {
    const entry = this.completed.get(key);
    if (!entry) return null;
    if (entry.until <= now) { this.sweep(now); return null; }
    return isCurrentScriptGeneration(store, entry.generation) ? entry.audio : null;
  }

  revokeScript(store: KVStore, id: string): void {
    this.sweep(Date.now(), { store, id });
    for (const [ticketId, ticket] of this.tickets) {
      if (ticket.store === store && ticket.generation?.id === id) this.tickets.delete(ticketId);
    }
    const jobs = this.jobs.get(store);
    if (jobs) for (const key of jobs.keys()) if (key.startsWith("tts:" + id + ":")) jobs.delete(key);
  }

  running(store: KVStore, key: string): TtsJob | null {
    return this.jobs.get(store)?.get(key) ?? null;
  }

  /** 登记任务;任务结束(含 settle,如已落缓存)后才撤下,中间不会出现「既没任务也没缓存」的空档 */
  track(store: KVStore, key: string, job: TtsJob): void {
    let map = this.jobs.get(store);
    if (!map) this.jobs.set(store, map = new Map());
    map.set(key, job);
    void job.done.catch(() => {}).finally(() => {
      if (map.get(key) === job) map.delete(key);
    });
  }

  issueTicket(store: KVStore, key: string, now = Date.now(), generation?: ScriptGenerationToken): string {
    if (generation && !isCurrentScriptGeneration(store, generation)) throw new ScriptUnavailableError();
    if (this.tickets.size >= MAX_TICKETS) {
      // TTL 固定，Map 按插入顺序排列：从头部清理过期项，遇到首个未过期项即可停止。
      for (const [id, ticket] of this.tickets) {
        if (ticket.expiresAt > now) break;
        this.tickets.delete(id);
      }
      // 仍满:丢最早发的(Map 按插入顺序)
      for (const id of this.tickets.keys()) {
        if (this.tickets.size < MAX_TICKETS) break;
        this.tickets.delete(id);
      }
    }
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const id = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.tickets.set(id, { store, key, generation, expiresAt: now + TTS_TICKET_TTL_MS });
    return id;
  }

  redeem(id: string, now = Date.now()): { store: KVStore; key: string } | null {
    const ticket = this.tickets.get(id);
    if (!ticket) return null;
    if (ticket.expiresAt <= now || (ticket.generation && !isCurrentScriptGeneration(ticket.store, ticket.generation))) {
      this.tickets.delete(id);
      return null;
    }
    return { store: ticket.store, key: ticket.key };
  }
}
