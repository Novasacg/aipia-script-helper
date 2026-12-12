import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

function parseRequestedIndices(prompt: string): number[] {
  const instruction = prompt.split("</script_text>").at(-1) ?? "";
  const header = /^请只为下列 (\d+) 行台词生成标注.*\n/mu.exec(instruction);
  if (!header) return [];
  const target = instruction.slice(header.index + header[0].length);
  const matches = target.matchAll(/^#(\d+)(?:[ \t]|$)/gmu);
  const indices: number[] = [];
  for (const match of matches) {
    const value = Number(match[1]);
    if (Number.isInteger(value) && !indices.includes(value)) indices.push(value);
    if (indices.length === Number(header[1])) break;
  }
  return indices;
}

export async function startAnnotateModel() {
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ role?: string; content?: string }>;
    };
    const userPrompt = body.messages?.map((m) => m.content ?? "").join("\n") ?? "";
    // 首块复放位于更早的 user 消息，末条才是本次任务。
    const current = body.messages?.filter((m) => m.role === "user").at(-1);
    const indices = parseRequestedIndices(current?.content ?? "");
    const isSlow = userPrompt.includes("SLOW_REANNOTATE");
    const isHoldCancel = userPrompt.includes("HOLD_CANCEL");
    const prefix = isSlow ? "新演" : isHoldCancel ? "取消演" : "旧演";

    res.writeHead(200, { "content-type": "text/event-stream" });
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let closed = false;
    const writeDelta = (content: string) => {
      if (!closed) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    };
    const finish = () => {
      if (closed) return;
      writeDelta("]}");
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
      closed = true;
    };
    res.on("close", () => {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
    });

    writeDelta('{"annotations":[');
    let elapsed = 0;
    indices.forEach((index, pos) => {
      const step = isHoldCancel ? 10_000 : isSlow ? (pos === 0 ? 1200 : 3200) : 25;
      elapsed += step;
      timers.push(
        setTimeout(() => {
          const comma = pos > 0 ? "," : "";
          writeDelta(
            `${comma}${JSON.stringify({
              index,
              performance: `${prefix}#${index}`,
              scene: "",
              subtext: "",
              voice: "平稳自然开口。",
              phrasing: `第${index + 1}句台词。`,
              entry: "follow",
              intensity: 2,
              distance: "normal",
            })}`,
          );
          if (pos === indices.length - 1) {
            timers.push(setTimeout(finish, 30));
          }
        }, elapsed),
      );
    });
    if (indices.length === 0) finish();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}
