import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { AnalysisDraft, AnalysisPart } from "../core/analysis-preview.ts";
import type { AppEnv } from "./context.ts";
import type { AnalysisView } from "./views.ts";

export type AnalysisResult = { data: AnalysisView } | { error: string; status: 404 | 429 | 502 };

export function streamAnalysis(
  c: Context<AppEnv>,
  run: (signal: AbortSignal, preview: (draft: AnalysisDraft) => void) => Promise<AnalysisResult>,
) {
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (stream) => {
    const disconnect = new AbortController();
    stream.onAbort(() => disconnect.abort());
    if (stream.aborted) disconnect.abort();
    const signal = AbortSignal.any([disconnect.signal, c.req.raw.signal]);
    const send = (event: string, data: unknown) => stream.writeSSE({ event, data: JSON.stringify(data) });
    let writing: Promise<void> | undefined;
    let pingWriting = true;
    const ping = setInterval(() => {
      if (signal.aborted || pingWriting || writing) return;
      pingWriting = true;
      void send("ping", null).catch(() => disconnect.abort()).finally(() => { pingWriting = false; });
    }, 15_000);
    let pending: AnalysisDraft | undefined;
    let previous: AnalysisDraft | undefined;
    const sent = new Map<string, string>();
    let tick: ReturnType<typeof setTimeout> | undefined;

    function schedule() {
      if (tick || writing || !pending || signal.aborted) return;
      tick = setTimeout(() => { tick = undefined; flush(); }, 40);
    }

    // 每条连接至多一个在途写入。慢读者只保留最新草稿，追上时一次补发缺少的字。
    function flush() {
      if (!pending || writing || signal.aborted) return;
      const draft = pending;
      pending = undefined;
      const reset = previous !== undefined && (previous !== draft ||
        [...sent].some(([id, text]) => !draft.get(id)?.text.startsWith(text)));
      previous = draft;
      if (reset) sent.clear();
      const parts: AnalysisPart[] = [];
      for (const [id, part] of draft) {
        const offset = sent.get(id)?.length ?? 0;
        if (part.text.length <= offset) continue;
        parts.push({ ...part, text: part.text.slice(offset) });
        sent.set(id, part.text);
      }
      if (reset || parts.length) writing = send("preview", { reset, parts }).finally(() => {
        writing = undefined;
        schedule();
      });
    }

    try {
      await send("ping", null);
      pingWriting = false;
      const result = await run(signal, (draft) => {
        pending = draft;
        if (!previous) flush();
        else schedule();
      });
      clearTimeout(tick);
      if (signal.aborted) return;
      await writing;
      if ("error" in result) {
        await send("error", result);
        return;
      }
      flush();
      await writing;
      await send("done", result.data);
    } finally {
      clearInterval(ping);
      clearTimeout(tick);
    }
  });
}
