import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const analysisFixture = {
  overview: "雨夜的电台还亮着灯。两位主持人在开播前寻找遗失的台本。".repeat(12),
  characters: ["阿澄", "小舟", "青禾", "陆白", "林川", "方乔"].map((name) => ({
    name,
    profile: "听见走廊的脚步，先稳住搭档，再低声追问来人。".repeat(9),
  })),
  performanceTips: ["先压低声音，再放开气息。", "等雨声落下才开口。", "最后一句留给搭档接。"],
};

export async function startAnalysisModel() {
  const text = JSON.stringify(analysisFixture);
  const server = createServer((req, res) => {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    let offset = 0;
    const timer = setInterval(() => {
      const content = text.slice(offset, offset + 7);
      if (!content) {
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      offset += content.length;
    }, 25);
    res.on("close", () => clearInterval(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}
