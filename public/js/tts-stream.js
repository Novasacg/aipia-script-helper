/**
 * Chromium 直接播放未知长度的 MP3，常要先攒一秒多才能开口。
 * 只有首次现场合成、浏览器实际支持裸 MP3 的 MediaSource 才用这条路径。
 * 切句/关闭中止本地下载，不取消服务端合成。暂停保留缓冲和位置，恢复不用重新合成。
 */
const MP3 = "audio/mpeg";
const INITIAL_BUFFER_S = 0.36;
const SLOW_BUFFER_S = 1;
const OPEN_TIMEOUT_MS = 1000;

/** 按已解码的时间范围判断启动时机，不假设网络分块刚好对齐 MP3 帧。 */
async function feed(source, audio, src, signal, ready) {
  const buffer = source.addSourceBuffer(MP3);
  const response = await fetch(src, { signal, mode: "same-origin" });
  if (!response.ok || !response.body || response.headers.get("content-type")?.split(";")[0] !== MP3) {
    throw new Error("未取得 MP3 流");
  }
  const reader = response.body.getReader();
  let firstChunk;
  let started = false;
  for (;;) {
    const { done, value } = await reader.read();
    signal.throwIfAborted();
    if (done) break;
    firstChunk ??= performance.now();
    await new Promise((resolve, reject) => {
      buffer.onupdateend = resolve;
      buffer.onerror = buffer.onabort = reject;
      buffer.appendBuffer(value);
    });
    signal.throwIfAborted();
    if (!started && buffer.buffered.length) {
      const ahead = buffer.buffered.end(0) / Math.max(1, audio.defaultPlaybackRate);
      // 起步慢于约 1.6 倍实时，给网络抖动、句中停顿裁剪多留一点余量。
      const slow = performance.now() - firstChunk > INITIAL_BUFFER_S * 1000 / 1.6;
      if (ahead >= (slow ? SLOW_BUFFER_S : INITIAL_BUFFER_S)) {
        started = true;
        ready();
      }
    }
  }
  if (!buffer.buffered.length) throw new Error("空 MP3 流");
  source.endOfStream();
  ready(); // 短句可能在攒够启动缓冲前就已收完。
}

/** 不支持时同步返回 null。解码、下载、挂载失败均交给调用方，用同一张票据改走原生播放。 */
export function openMp3Stream(audio, src, onFailure) {
  let source, url;
  try {
    if (!globalThis.MediaSource?.isTypeSupported?.(MP3) || !globalThis.ReadableStream) return null;
    source = new MediaSource();
    url = URL.createObjectURL(source);
  } catch {
    return null;
  }
  const controller = new AbortController();
  const { signal } = controller;
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  const failed = () => { if (!signal.aborted) onFailure(); };
  const timeout = setTimeout(failed, OPEN_TIMEOUT_MS);
  source.addEventListener("sourceopen", () => {
    clearTimeout(timeout);
    URL.revokeObjectURL(url);
    void feed(source, audio, src, signal, release).catch(failed);
  }, { signal, once: true });
  function close() {
    clearTimeout(timeout);
    controller.abort();
    URL.revokeObjectURL(url);
    release();
  }
  try {
    audio.src = url;
  } catch {
    close();
    return null;
  }
  return { ready, close, src };
}
