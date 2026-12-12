import { getToken } from "./settings.js?v=10";
import { HttpError } from "./http.js?v=2";
export { HttpError };

/** 会话失效时由 main/admin 注入:清 token + 弹登录门 */
let onUnauthorized = null;
export function setUnauthorizedHandler(handler) {
  onUnauthorized = typeof handler === "function" ? handler : null;
}

function checkSession(token) {
  if (token !== getToken()) throw new DOMException("Session changed", "AbortError");
}

function maybeUnauthorized(path, error) {
  if (!(error instanceof HttpError)) return;
  if (error.status !== 401) return;
  if (error.code === "admin_required") return;
  // 登录本身失败不算会话过期
  if (path === "/api/login") return;
  // 本地没有令牌(新访客)被拒只是"未登录",不是会话过期,不弹"登录已失效"
  if (!getToken()) return;
  onUnauthorized?.(error);
}

async function parseResponseJson(res, path, token, opts) {
  const text = await res.text();
  let data = {};
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      if (path !== "/api/login") checkSession(token);
      if (res.ok) throw new Error("服务返回的数据不完整，请重试");
      data = {};
    }
  } else if (res.ok && res.status !== 204) {
    if (path !== "/api/login") checkSession(token);
    throw new Error("服务返回的数据不完整，请重试");
  }
  if (path !== "/api/login") checkSession(token);
  if (!res.ok) {
    const error = new HttpError(res.status, data?.error || `HTTP ${res.status}`, typeof data?.code === "string" ? data.code : "");
    if (!opts.silentAuth) maybeUnauthorized(path, error);
    throw error;
  }
  return data;
}

async function req(path, opts = {}) {
  const token = getToken();
  let res;
  if (opts.prefetched && opts.prefetchedToken === token && !opts.signal?.aborted) {
    res = await opts.prefetched;
  } else {
    const headers = {};
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.etag) headers["if-none-match"] = opts.etag;
    if (token) headers["authorization"] = `Bearer ${token}`;
    res = await fetch(path, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
      ...(opts.keepalive ? { keepalive: true } : {}),
      ...(opts.priority ? { priority: opts.priority } : {}),
      ...(opts.cache ? { cache: opts.cache } : {}),
    });
  }
  return parseResponseJson(res, path, token, opts);
}

async function listScriptsConditional(opts = {}) {
  const path = "/api/scripts";
  const token = getToken();
  const sentEtag = typeof opts.etag === "string" ? opts.etag : "";
  let res;
  if (opts.prefetched && opts.prefetchedToken === token && !opts.signal?.aborted) {
    res = await opts.prefetched;
  } else {
    const headers = {};
    if (sentEtag) headers["if-none-match"] = sentEtag;
    if (token) headers["authorization"] = `Bearer ${token}`;
    res = await fetch(path, {
      method: "GET",
      headers,
      signal: opts.signal,
      ...(opts.priority ? { priority: opts.priority } : {}),
    });
  }
  if (res.status === 304) {
    checkSession(token);
    return { notModified: true, etag: res.headers.get("etag") || sentEtag, sentEtag, items: null };
  }
  const items = await parseResponseJson(res, path, token, opts);
  return { notModified: false, etag: res.headers.get("etag") || "", sentEtag, items };
}

export const api = {
  health: () => req("/api/health"),
  me: (opts = {}) => req("/api/me", opts),
  getOnboardingDemo: (opts) => req("/api/me/onboarding-demo", opts),
  completeOnboarding: (action = "complete") =>
    req("/api/me/onboarding", { method: "POST", body: { action }, silentAuth: true, keepalive: true }),
  // 书签凭据：明文只在 rotate 响应里出现一次
  rotateBookmarkletToken: () => req("/api/me/bookmarklet-token/rotate", { method: "POST" }),
  revokeBookmarkletToken: () => req("/api/me/bookmarklet-token", { method: "DELETE" }),
  login: (username, password, opts = {}) => req("/api/login", { method: "POST", body: { username, password }, signal: opts.signal }),
  logout: () => req("/api/logout", { method: "POST" }).catch(() => ({})),
  listScripts: (opts = {}) => req("/api/scripts", opts),
  listScriptsConditional,
  tagVocabulary: (opts = {}) => req("/api/tags/vocabulary", opts),
  suggestTags: (id, body, { signal } = {}) => req(`/api/scripts/${encodeURIComponent(id)}/tag-suggestions`, { method: "POST", body, signal }),
  setScriptTags: (id, body, { signal } = {}) => req(`/api/admin/scripts/${encodeURIComponent(id)}/tags`, { method: "PUT", body, signal }),
  addScript: (url, opts = {}) => req("/api/scripts", { method: "POST", body: { url, ...opts } }),
  // 服务器没有这个本时(addScript 回 code fetch_in_browser):把浏览器取到的详情交给服务器入库
  addScriptFromBrowser: (url, detail, opts = {}) => req("/api/scripts/from-browser", { method: "POST", body: { url, detail, ...opts } }),
  getScript: (id, opts = {}) => req(`/api/scripts/${encodeURIComponent(id)}`, opts),
  async fetchAipiaxiMeta(id, signal) {
    const res = await fetchAipiaxiResponse(id, signal, { priority: "low" });
    if (res.status === 400 && (await res.json().catch(() => null))?.msg === "剧本不存在") {
      return { photo: "", missing: true };
    }
    const json = await readAipiaxiResponse(res);
    if (json?.r !== 0 || String(json.data?.id) !== id) throw new Error("原站详情与本号不符");
    return { photo: json.data.photo };
  },
  saveCover: (id, url, signal) =>
    req(`/api/scripts/${encodeURIComponent(id)}/cover`, { method: "PUT", body: { url }, silentAuth: true, signal, priority: "low" }),
  saveReadProgress: (id, pos, opts = {}) =>
    req(`/api/scripts/${encodeURIComponent(id)}/progress`, { method: "PUT", body: pos, silentAuth: true, ...opts }),
  deleteScript: (id) => req(`/api/scripts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  // 书架管理:批量移出 / 撤销放回(只动自己的书架)
  removeScripts: (ids) => req("/api/scripts/remove", { method: "POST", body: { ids } }),
  restoreScripts: (ids, entries) =>
    req("/api/scripts/restore", { method: "POST", body: entries?.length ? { ids, entries } : { ids } }),
  getAnnotations(id, opts = {}) {
    const timeout = AbortSignal.timeout(20_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    return req(`/api/annotations/${encodeURIComponent(id)}`, { cache: "no-store", ...opts, signal });
  },
  // 暂停后台标注任务(只有发起人/管理员可以);结果通过标注流里的 cancelled 事件送达
  cancelAnnotation: (id, jobId) => req(`/api/annotations/${encodeURIComponent(id)}/cancel`, {
    method: "POST", body: jobId ? { jobId } : undefined, signal: AbortSignal.timeout(20_000),
  }),
  // 剧本分析:一次生成简介、人物小传、演绎建议。
  getAnalysis: (id, opts = {}) => req(`/api/analysis/${encodeURIComponent(id)}`, opts),
  async generateAnalysis(id, force = false, { signal, onPreview } = {}) {
    const path = `/api/analysis/${encodeURIComponent(id)}`;
    if (!onPreview) {
      const timeout = AbortSignal.timeout(45_000);
      return req(path, { method: "POST", body: { force }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    }
    const headers = { "content-type": "application/json", accept: "text/event-stream" };
    let result;
    await openSSE(path, { method: "POST", headers, body: JSON.stringify({ force }) }, {
      signal,
      idleMs: 45_000,
      onJson: data => { result = data; },
      onEvent(event, data) {
        if (event === "preview") {
          if (!Array.isArray(data?.parts)) throw new Error("分析连接返回了不完整的数据，请重试");
          onPreview(data);
        } else if (event === "error") {
          throw new HttpError(data?.status || 502, data?.error || "分析生成失败，请重试");
        } else if (event === "done") result = data;
      },
    });
    if (!result) throw new Error("分析连接中断，请重试");
    return result;
  },
  // AI 率与剧本评分:独立按需查询。
  getScriptReview: (id, opts = {}) => req(`/api/analysis/${encodeURIComponent(id)}/review`, opts),
  generateScriptReview: (id, force = false, opts = {}) =>
    req(`/api/analysis/${encodeURIComponent(id)}/review`, {
      method: "POST",
      body: { force },
      signal: opts.signal,
    }),
  // 示范朗读的默认声音 + 后台预设音色库(玩家给角色挑声音)
  ttsVoices: () => req("/api/tts/voices"),
};

function parseSseFrame(frame) {
  let event = "message";
  const dataLines = [];
  let hasData = false;
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      // SSE: "data:" 后可选一个前导空格;多行 data 用 \n 拼接
      const raw = line.slice(5);
      dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
      hasData = true;
    }
  }
  return { event, data: dataLines.join("\n"), hasData };
}

async function emitSseFrame(frame, onEvent) {
  const { event, data, hasData } = parseSseFrame(frame);
  if (!frame.trim() || !hasData) return;
  let parsed = null;
  if (data) {
    try {
      parsed = JSON.parse(data);
    } catch {
      // 忽略截断或不完整的 JSON 帧,绝不拿 null 覆盖前端状态
      return;
    }
  }
  return onEvent(event, parsed);
}

const SSE_IDLE_TIMEOUT_MS = 45_000;

/** 读取 SSE 流并逐事件回调(EventSource 不支持 POST/自定义头,故走 fetch) */
async function pumpSSE(res, onEvent, path, token, { signal, idleMs = SSE_IDLE_TIMEOUT_MS, onActivity } = {}) {
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    const error = new HttpError(res.status, data.error || `HTTP ${res.status}`, typeof data.code === "string" ? data.code : "");
    checkSession(token);
    maybeUnauthorized(path, error);
    throw error;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let failed = false;
  const readChunk = () => {
    if (!idleMs || idleMs <= 0) return reader.read();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("连接长时间无响应"));
      }, idleMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
      };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (chunk) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(chunk);
        },
        (err) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  };
  try {
    for (;;) {
      const { done, value } = await readChunk();
      if (done) break;
      onActivity?.();
      buf += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buf))) {
        const frame = buf.slice(0, match.index);
        buf = buf.slice(match.index + match[0].length);
        if (await emitSseFrame(frame, onEvent) === true) {
          void reader.cancel().catch(() => {});
          return;
        }
      }
    }
    // 流结束时 flush 尾部(部分代理会吞掉最后的空行)
    buf += decoder.decode();
    if (buf.trim()) await emitSseFrame(buf, onEvent);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (failed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function openSSE(path, init, { onEvent, onJson, signal, idleMs = SSE_IDLE_TIMEOUT_MS, onActivity } = {}) {
  const token = getToken();
  const headers = { ...init.headers };
  if (token) headers["authorization"] = `Bearer ${token}`;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener("abort", forwardAbort, { once: true });
  let headerTimedOut = false;
  const headerTimer = idleMs > 0
    ? setTimeout(() => {
      headerTimedOut = true;
      controller.abort(new Error("连接超时"));
    }, idleMs)
    : null;
  try {
    const res = await fetch(path, { ...init, headers, cache: "no-store", signal: controller.signal });
    onActivity?.();
    if (res.ok && onJson && res.headers.get("content-type")?.includes("application/json")) {
      const data = await res.json();
      checkSession(token);
      onJson(data);
      return;
    }
    if (res.ok) clearTimeout(headerTimer);
    await pumpSSE(res, (event, data) => {
      checkSession(token);
      return onEvent(event, data);
    }, path, token, { signal: controller.signal, idleMs, onActivity });
  } catch (error) {
    clearTimeout(headerTimer);
    if (!controller.signal.aborted) controller.abort();
    if (headerTimedOut && !signal?.aborted) throw new Error("连接超时", { cause: error });
    throw error;
  } finally {
    clearTimeout(headerTimer);
    signal?.removeEventListener("abort", forwardAbort);
  }
}

/**
 * 示范朗读:换一张这句的播放票据 → { src, cached };src 交给 <audio> 边下边播。
 * opts.voiceId = 玩家给这个角色挑的声音;不传 / 已不在音色库里 = 默认声音。
 * opts.speed = 玩家给这个角色调的语速;不传 / 不在档位里 = 1 倍速。
 * opts.prefetch = 连读预取的;服务端排队时让正要播的那句先合成。
 * 语音服务忙时报 HttpError,code 为 "tts_busy"。
 */
export async function requestLineAudio(id, pid, opts = {}) {
  const path = `/api/tts/${encodeURIComponent(id)}/${encodeURIComponent(pid)}`;
  const headers = { accept: "application/json" };
  const token = getToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const choice = {};
  if (opts.voiceId) choice.voiceId = opts.voiceId;
  if (opts.speed && opts.speed !== 1) choice.speed = opts.speed;
  if (opts.prefetch) choice.prefetch = true;
  const body = Object.keys(choice).length ? JSON.stringify(choice) : undefined;
  if (body) headers["content-type"] = "application/json";
  const res = await fetch(path, { method: "POST", headers, body, signal: opts.signal });
  const data = await res.json().catch(() => ({}));
  checkSession(token);
  if (!res.ok || typeof data.src !== "string") {
    const error = new HttpError(res.status, data.error || `HTTP ${res.status}`, typeof data.code === "string" ? data.code : "");
    maybeUnauthorized(path, error);
    throw error;
  }
  return data;
}

/** 标注流式 */
export async function annotateSSE(id, { force = false, hint, onEvent, onActivity, signal }) {
  const path = `/api/annotations/${encodeURIComponent(id)}`;
  await openSSE(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ force, hint }),
  }, { onEvent, onActivity, signal });
}

/** 只接回进行中的后台标注(刷新后用),不会发起新的生成;没有任务时收到 idle 事件 */
export async function watchAnnotationSSE(id, { onEvent, onActivity, signal }) {
  const path = `/api/annotations/${encodeURIComponent(id)}/stream`;
  await openSSE(path, {
    headers: { accept: "text/event-stream" },
  }, { onEvent, onActivity, signal });
}

/** 上传文件 AI 导入(流式进度) */
export async function uploadFileSSE(file, onEvent, opts = {}) {
  const path = "/api/import-file";
  const headers = { accept: "text/event-stream" };
  const token = getToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch(path, {
    method: "POST",
    headers,
    body: fd,
    signal: opts.signal,
  });
  await pumpSSE(res, onEvent, path, token, { signal: opts.signal });
}

/** 音色库里某个声音的官方样音(免费)→ Blob */
export async function fetchVoiceSample(voiceId, opts = {}) {
  const path = `/api/tts/voices/${encodeURIComponent(voiceId)}/sample`;
  const headers = {};
  const token = getToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(path, { method: "POST", headers, signal: opts.signal });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const error = new HttpError(res.status, data.error || `HTTP ${res.status}`, typeof data.code === "string" ? data.code : "");
    checkSession(token);
    maybeUnauthorized(path, error);
    throw error;
  }
  return res.blob();
}

/**
 * 浏览器直接取爱Pia戏剧本详情(服务器不连爱Pia戏;上游放行本站跨域)。
 * 返回上游 JSON 的 data,原样交给 api.addScriptFromBrowser,由服务器校验入库。
 */
async function fetchAipiaxiResponse(id, signal, opts = {}) {
  const timeout = AbortSignal.timeout(20_000);
  try {
    return await fetch(`https://api.aipiaxi.com/article/v2/${encodeURIComponent(id)}/detail?preview=0`, {
      headers: { accept: "application/json" },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(opts.priority ? { priority: opts.priority } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error("抓取失败:连不上原站，可以改用书签导入");
  }
}

async function readAipiaxiResponse(res) {
  if (!res.ok) throw new Error(`抓取失败:原站返回 HTTP ${res.status}`);
  return res.json().catch(() => null);
}

export async function fetchAipiaxiDetail(id) {
  const json = await readAipiaxiResponse(await fetchAipiaxiResponse(id));
  const failed = !json || (json.r !== undefined && Number(json.r) !== 0);
  if (failed || typeof json.data?.content !== "string" || !json.data.content) {
    throw new Error(`抓取失败:${typeof json?.msg === "string" && json.msg ? json.msg : "原站没有返回剧本正文"}`);
  }
  return json.data;
}
