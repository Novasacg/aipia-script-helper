/// <reference lib="dom" />
/// <reference types="node" />

import { expect, test, type Page } from "@playwright/test";

import { levelPcmToMp3 } from "../../apps/server/src/core/tts-level.ts";

type PlayEvent = { type: string; file: string; at: number };
declare global {
  interface Window {
    events: PlayEvent[];
    annotate: (pid: string, voice: string) => void;
    chooseVoice: (id: string) => void;
    signal?: AbortSignal;
    releaseBody: () => void;
  }
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

// 走真实 HTMLAudioElement 取流、暂停、ended 与解码失败事件。
function wav(short: boolean) {
  const body = Buffer.concat([
    Buffer.from("UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=", "base64"),
    Buffer.alloc(short ? 4800 : 64000, 128),
  ]);
  body.writeUInt32LE(body.length - 8, 4);
  body.writeUInt32LE(body.length - 44, 40);
  return body;
}

type Options = {
  pending?: string[];
  mine?: string;
  hold?: { pid: string; until: Promise<void> };
  expired?: string[];
  failPrefetch?: boolean;
  streaming?: boolean;
  refining?: boolean;
};

async function mount(page: Page, options: Options = {}) {
  const calls: string[] = [];
  await page.route("**/api/tts/test/*", async (route) => {
    const req = route.request();
    const pid = req.url().split("/").pop()!;
    const { prefetch, voiceId } = req.postDataJSON() ?? {};
    calls.push((prefetch ? "pre:" : "") + pid + (voiceId ? "@" + voiceId : ""));
    const src = `/api/tts/play/${pid}-${calls.length}.wav`;
    if (options.hold?.pid === pid) await options.hold.until;
    if (prefetch && options.failPrefetch)
      return route.fulfill({ status: 503, json: { code: "tts_busy" } });
    const pacing = pid === "b" ? { entry: "beat", gap: 1.2 } : {};
    await route.fulfill({
      json: {
        src,
        cached: !options.streaming,
        streaming: options.streaming,
        refining: options.refining,
        ...pacing,
      },
    });
  });
  await page.route("**/api/tts/play/*", async (route) => {
    if (options.expired?.includes(route.request().url().split("/").pop()!)) {
      return route.fulfill({ status: 404 });
    }
    await route.fulfill({
      contentType: "audio/wav",
      body: wav(options.hold?.pid === "b" && route.request().url().endsWith("a-1.wav")),
    });
  });
  await page.route("**/tts-test.html", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: '<button id="start">连读</button><button id="single">单句</button><div id="tts-bar" hidden></div><p id="error"></p>',
    }),
  );
  await page.goto("/tts-test.html");
  const speakable = await page.evaluate(
    async ({ pending, mine }) => {
      const path = "/js/tts.js";
      const tts = await import(path);
      const annotations = new Map();
      const awaited = new Set(pending);
      let selectedVoice = "";
      const lines = [
        { pid: "a", role: "甲", text: "[低声][叹气]你[关门声]回来了。" },
        { pid: "b", role: "乙", text: "是我。" },
        { pid: "c", role: "甲", text: "[抢话]等等！" },
      ];
      const ctx = {
        scriptId: "test",
        title: "回家",
        lines,
        ttsIndexByPid: new Map(lines.map((line, i) => [line.pid, i])),
        lineEl: () => null,
        myRoles: () => new Set(mine ? [mine] : []),
        awaitsAnnotation: (pid: string) => awaited.has(pid),
        annotationOf: (pid: string) => annotations.get(pid),
        voiceFor: (role: string) => (role === "乙" ? selectedVoice : ""),
        onError: (err: Error) => {
          document.getElementById("error")!.textContent = err.message;
        },
      };
      window.annotate = (pid, voice) => {
        annotations.set(pid, { voice });
        awaited.delete(pid);
        tts.annotationsChanged();
      };
      window.chooseVoice = (id) => {
        selectedVoice = id;
        tts.refreshLinePlayer();
      };
      window.events = [];
      window.Audio = class extends Audio {
        constructor() {
          super();
          for (const type of ["loadstart", "playing", "ended"]) {
            this.addEventListener(type, () => {
              const mse = this.src.startsWith("blob:");
              if (mse || this.src.includes("/api/tts/play/")) {
                window.events.push({
                  type,
                  file: mse ? "mse" : this.src.split("/").pop()!,
                  at: performance.now(),
                });
              }
            });
          }
        }
      };
      document.getElementById("start")!.onclick = () => tts.playFrom(ctx, "a");
      document.getElementById("single")!.onclick = () => tts.toggleLine(ctx, "a");
      return [lines[0].text, "【转身】[低声]…[笑][咳嗽][清嗓子]"].map(tts.isSpeakable);
    },
    { pending: options.pending || [], mine: options.mine },
  );
  expect(speakable).toEqual([true, false]);
  return calls;
}

const plays = (page: Page) =>
  page.evaluate(() => window.events.filter((e) => e.type === "playing").map((e) => e.file));

test("标注未到就取当前句，取票中暂停、重标和继续复用同一份请求", async ({ page }) => {
  const hold = gate();
  const calls = await mount(page, {
    pending: ["a", "b", "c"],
    hold: { pid: "a", until: hold.promise },
  });
  await page.locator("#start").click();
  await expect.poll(() => calls).toEqual(["a"]);
  await expect(page.locator(".tts-text")).toHaveText("[叹气]你回来了。");
  await page.locator(".tts-main").click();
  await expect(page.locator(".tts-state")).toHaveText("已暂停");
  await page.evaluate(() => window.annotate("a", "压低声音"));
  await page.locator(".tts-main").click();
  hold.resolve();
  await expect.poll(() => plays(page)).toEqual(["a-1.wav"]);
  expect(calls).toEqual(["a"]);
  await page.evaluate(() => window.annotate("b", "回应"));
  await expect.poll(() => calls).toEqual(["a", "pre:b"]);
  await page.locator(".tts-close").click();
  await page.locator("#single").click();
  await expect.poll(() => plays(page)).toEqual(["a-1.wav", "a-3.wav"]);
  expect(calls).toEqual(["a", "pre:b", "a"]);
});

test("标注长时间未就绪也提前准备紧接的台词，标注晚到不会重复预取", async ({ page }) => {
  const calls = await mount(page, { pending: ["a", "b", "c"] });
  await page.locator("#start").click();
  await expect.poll(() => plays(page)).toEqual(["a-1.wav"]);
  await expect.poll(() => calls).toEqual(["a", "pre:b"]);
  await page.evaluate(() => window.annotate("b", "紧接着回答"));
  await page.locator('[data-act="next"]').click();
  await expect.poll(() => plays(page)).toContain("b-2.wav");
  expect(calls.filter((x) => x.endsWith("b"))).toEqual(["pre:b"]);
});

test("预取晚到仍沿用本句的导演节奏，在句间停顿中加载播放地址", async ({ page }) => {
  const hold = gate();
  const calls = await mount(page, { pending: ["c"], hold: { pid: "b", until: hold.promise } });
  await page.locator("#start").click();
  await expect.poll(() => calls).toEqual(["a", "pre:b"]);
  await page.evaluate(() => window.annotate("b", "改了指导"));
  await page.waitForFunction(() => window.events.some((e) => e.type === "ended"), undefined, {
    timeout: 5000,
  });
  hold.resolve();
  await expect.poll(() => plays(page)).toContain("b-2.wav");
  // 轮到 b 后，预取窗口顺延。c 的标注仍没到，宽限时间过后只预取一次。
  await expect.poll(() => calls).toEqual(["a", "pre:b", "pre:c"]);
  const events = await page.evaluate(() => window.events);
  const end = events.find((e) => e.type === "ended")!.at;
  const load = events.find((e) => e.type === "loadstart" && e.file === "b-2.wav")!.at;
  const play = events.find((e) => e.type === "playing" && e.file === "b-2.wav")!.at;
  expect(play - end).toBeGreaterThanOrEqual(850);
  expect(play - load).toBeGreaterThan(150);
});

test("切句后旧请求不出声，预取失败不会随每次标注更新反复重试", async ({ page }) => {
  const hold = gate();
  const calls = await mount(page, { hold: { pid: "a", until: hold.promise }, failPrefetch: true });
  await page.locator("#start").click();
  await expect.poll(() => calls).toEqual(["a"]);
  await page.locator('[data-act="next"]').click();
  await expect.poll(() => calls).toEqual(["a", "b", "pre:c"]);
  hold.resolve();
  await page.evaluate(() => {
    window.annotate("a", "更新");
    window.annotate("b", "又更新");
  });
  await page.locator('[data-act="next"]').click();
  await expect.poll(() => plays(page)).toEqual(["b-2.wav", "c-4.wav"]);
  expect(calls).toEqual(["a", "b", "pre:c", "c"]);
});

test("对戏只预取搭档的台词，过期票据只换一次", async ({ page }) => {
  const calls = await mount(page, { mine: "甲", expired: ["b-1.wav"] });
  await page.locator("#start").click();
  await expect(page.locator(".tts-state")).toHaveText("轮到你了");
  await expect.poll(() => calls).toEqual(["pre:b"]);
  await page.locator(".tts-main").click();
  await expect.poll(() => plays(page)).toEqual(["b-2.wav"]);
  expect(calls).toEqual(["pre:b", "b"]);
  await expect(page.locator("#error")).toBeEmpty();
});

test("对戏暂停在我的台词时，反复换音色和收到标注不会为临时选择合成", async ({ page }) => {
  const calls = await mount(page, { mine: "甲" });
  await page.locator("#start").click();
  await expect(page.locator(".tts-state")).toHaveText("轮到你了");
  await expect.poll(() => calls).toEqual(["pre:b"]);
  await page.evaluate(() => {
    const dialog = document.createElement("dialog");
    dialog.className = "voice-dialog";
    document.body.append(dialog);
    dialog.showModal();
  });
  for (const id of ["v1", "v2", "v3"]) {
    await page.evaluate((id) => {
      window.chooseVoice(id);
      window.annotate("b", "回应");
    }, id);
  }
  await page.evaluate(() => {
    document.querySelector("dialog")!.close();
    window.chooseVoice("v3");
  });
  await page.locator(".tts-main").click();
  await expect.poll(() => plays(page)).toEqual(["b-2.wav"]);
  expect(calls).toEqual(["pre:b", "b@v3"]);
});

test("连续播放失败会停止并报告错误，不会无限换票", async ({ page }) => {
  const calls = await mount(page, { expired: ["a-1.wav", "a-2.wav"] });
  await page.locator("#single").click();
  await expect(page.locator("#error")).toHaveText("音频播放失败");
  expect(calls).toEqual(["a", "a"]);
  expect(await plays(page)).toEqual([]);
});

test("play() 先于 error 事件拒绝时仍能换票恢复", async ({ page }) => {
  const calls = await mount(page);
  await page.evaluate(() => {
    window.Audio = class extends Audio {
      override play() {
        if (this.src.endsWith("a-1.wav"))
          return Promise.reject(new DOMException("unsupported", "NotSupportedError"));
        return super.play();
      }
    };
  });
  await page.locator("#single").click();
  await expect.poll(() => plays(page)).toEqual(["a-2.wav"]);
  expect(calls).toEqual(["a", "a"]);
  await expect(page.locator("#error")).toBeEmpty();
});

// 同一条真实 MP3 处理链生成测试音，前半段和后半段分别交给浏览器，确保首播无需等完整响应。
async function holdMp3(page: Page, firstBytes: number, samples = 48000) {
  const tone = Int16Array.from({ length: samples }, (_, i) =>
    Math.round(1800 * Math.sin((Math.PI * i) / 60)),
  );
  const encoded = await new Response(
    new Blob([tone.buffer]).stream().pipeThrough(levelPcmToMp3()),
  ).arrayBuffer();
  await page.evaluate(
    ({ bytes, firstBytes }) => {
      const fetch = window.fetch;
      window.fetch = (input, options) => {
        if (typeof input !== "string" || !input.endsWith("a-1.wav")) return fetch(input, options);
        window.signal = options?.signal ?? undefined;
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(Uint8Array.from(bytes.slice(0, firstBytes)));
            window.releaseBody = () => {
              controller.enqueue(Uint8Array.from(bytes.slice(firstBytes)));
              controller.close();
            };
          },
        });
        return Promise.resolve(new Response(body, { headers: { "content-type": "audio/mpeg" } }));
      };
    },
    { bytes: Array.from(new Uint8Array(encoded)), firstBytes },
  );
}

test("即时合成只拿到前半段就能播，暂停续播复用缓冲，切句中止读取，预取走原生", async ({ page }) => {
  const calls = await mount(page, { streaming: true, pending: ["c"] });
  test.skip(!(await page.evaluate(() => globalThis.MediaSource?.isTypeSupported?.("audio/mpeg"))));
  await holdMp3(page, 16007);
  await page.locator("#start").click();
  await expect.poll(() => plays(page)).toEqual(["mse"]);
  await page.locator(".tts-main").click();
  await expect(page.locator(".tts-state")).toHaveText("已暂停");
  await page.locator(".tts-main").click();
  await expect.poll(() => plays(page)).toEqual(["mse", "mse"]);
  await page.locator('[data-act="next"]').click();
  await expect.poll(() => plays(page)).toEqual(["mse", "mse", "b-2.wav"]);
  expect(await page.evaluate(() => window.signal?.aborted)).toBe(true);
  expect(calls).toEqual(["a", "pre:b"]);
});

test("启动缓冲未满时暂停不会被异步完成唤醒，继续后能自然播完", async ({ page }) => {
  const calls = await mount(page, { streaming: true });
  test.skip(!(await page.evaluate(() => globalThis.MediaSource?.isTypeSupported?.("audio/mpeg"))));
  await holdMp3(page, 1900);
  await page.locator("#single").click();
  await page.waitForFunction(() => window.signal !== undefined);
  await page.locator(".tts-main").click();
  await page.evaluate(() => window.releaseBody());
  await expect(page.locator(".tts-state")).toHaveText("已暂停");
  expect(await plays(page)).toEqual([]);
  await page.locator(".tts-main").click();
  await expect.poll(() => plays(page)).toEqual(["mse"]);
  await expect(page.locator(".tts-main")).toHaveAttribute("aria-label", "播放这句");
  expect(await page.evaluate(() => window.signal?.aborted)).toBe(true);
  expect(calls).toEqual(["a"]);
});

test("短句不足启动缓冲时收齐便播，播完能自动接上已预取的下一句", async ({ page }) => {
  const calls = await mount(page, { streaming: true, pending: ["c"] });
  test.skip(!(await page.evaluate(() => globalThis.MediaSource?.isTypeSupported?.("audio/mpeg"))));
  await holdMp3(page, 797, 4800);
  await page.locator("#start").click();
  await page.waitForFunction(() => window.signal !== undefined);
  await page.evaluate(() => window.releaseBody());
  // 首句开播就应预取 b。轮询看到 b 播放时，c 的标注宽限期可能已经结束。
  await expect.poll(() => calls).toEqual(["a", "pre:b"]);
  await expect.poll(() => plays(page)).toEqual(["mse", "b-2.wav"]);
  await expect.poll(() => calls).toEqual(["a", "pre:b", "pre:c"]);
  await expect(page.locator("#error")).toBeEmpty();
});

test("不支持 MP3 MediaSource 时直接用原生播放器", async ({ page }) => {
  const calls = await mount(page, { streaming: true });
  await page.evaluate(() => {
    Object.defineProperty(window, "MediaSource", { value: undefined });
  });
  let requests = 0;
  page.on("request", (req) => {
    if (req.url().includes("/api/tts/play/")) requests++;
  });
  await page.locator("#single").click();
  await expect.poll(() => plays(page)).toEqual(["a-1.wav"]);
  expect(requests).toBe(1);
  expect(calls).toEqual(["a"]);
});

test("流式响应非 MP3 时同票原生播放，导演正在补录时离开该句 30 秒后更新", async ({ page }) => {
  const calls = await mount(page, { streaming: true, refining: true });
  const time = Date.now();
  await page.clock.setFixedTime(time);
  await page.locator("#single").click();
  await expect.poll(() => plays(page)).toEqual(["a-1.wav"]);
  await page.locator(".tts-close").click();
  await page.clock.setFixedTime(time + 15_000);
  await page.locator("#single").click();
  await expect.poll(() => plays(page)).toEqual(["a-1.wav", "a-1.wav"]);
  await page.locator(".tts-close").click();
  await page.clock.setFixedTime(time + 31_000);
  await page.locator("#single").click();
  await expect.poll(() => plays(page)).toEqual(["a-1.wav", "a-1.wav", "a-2.wav"]);
  expect(calls).toEqual(["a", "a"]);
  await expect(page.locator("#error")).toBeEmpty();
});
