import { getToken } from "./settings.js?v=2";

export class HttpError extends Error {
  constructor(status, message, code = "") {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

/** 会话失效时由 main/admin 注入:清 token + 弹登录门 */
let onUnauthorized = null;
export function setUnauthorizedHandler(handler) {
  onUnauthorized = typeof handler === "function" ? handler : null;
}

function maybeUnauthorized(path, error) {
  if (!(error instanceof HttpError)) return;
  if (error.status !== 401 && error.status !== 403) return;
  // 登录本身失败不算会话过期
  if (path === "/api/login") return;
  // 本地没有令牌(新访客)被拒只是"未登录",不是会话过期,不弹"登录已失效"
  if (!getToken()) return;
  onUnauthorized?.(error);
}

async function req(path, opts = {}) {
  const headers = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const token = getToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(path, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new HttpError(res.status, data.error || `HTTP ${res.status}`, typeof data.code === "string" ? data.code : "");
    maybeUnauthorized(path, error);
    throw error;
  }
  return data;
}

export const api = {
  health: () => req("/api/health"),
  me: () => req("/api/me"),
  // 书签凭据：明文只在 rotate 响应里出现一次
  rotateBookmarkletToken: () => req("/api/me/bookmarklet-token/rotate", { method: "POST" }),
  revokeBookmarkletToken: () => req("/api/me/bookmarklet-token", { method: "DELETE" }),
  login: (username, password) => req("/api/login", { method: "POST", body: { username, password } }),
  logout: () => req("/api/logout", { method: "POST" }).catch(() => ({})),
  listScripts: () => req("/api/scripts"),
  tagVocabulary: () => req("/api/tags/vocabulary"),
  suggestTags: (id, body) => req(`/api/scripts/${encodeURIComponent(id)}/tag-suggestions`, { method: "POST", body }),
  setScriptTags: (id, body) => req(`/api/admin/scripts/${encodeURIComponent(id)}/tags`, { method: "PUT", body }),
  addScript: (url, opts = {}) => req("/api/scripts", { method: "POST", body: { url, ...opts } }),
  getScript: (id, opts = {}) => req(`/api/scripts/${encodeURIComponent(id)}`, opts),
  deleteScript: (id) => req(`/api/scripts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getAnnotations: (id, opts = {}) => req(`/api/annotations/${encodeURIComponent(id)}`, opts),
  // 暂停后台标注任务(只有发起人/管理员可以);结果通过标注流里的 cancelled 事件送达
  cancelAnnotation: (id) => req(`/api/annotations/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  // 剧本分析一次生成完整结果。
  getAnalysis: (id, opts = {}) => req(`/api/analysis/${encodeURIComponent(id)}`, opts),
  generateAnalysis: (id, force = false, opts = {}) =>
    req(`/api/analysis/${encodeURIComponent(id)}`, {
      method: "POST",
      body: { force },
      signal: opts.signal,
    }),
  // 单独补算 AI 写作可能性(旧分析缓存没有这一项时);已有结果直接返回缓存。
  generateAiStyle: (id, opts = {}) =>
    req(`/api/analysis/${encodeURIComponent(id)}/ai-style`, {
      method: "POST",
      body: { force: false },
      signal: opts.signal,
    }),
};

function parseSseFrame(frame) {
  let event = "message";
  const dataLines = [];
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      // SSE: "data:" 后可选一个前导空格;多行 data 用 \n 拼接
      const raw = line.slice(5);
      dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
    }
  }
  return { event, data: dataLines.join("\n") };
}

async function emitSseFrame(frame, onEvent) {
  const { event, data } = parseSseFrame(frame);
  if (event === "ping" || !frame.trim()) return;
  let parsed = null;
  try {
    parsed = data ? JSON.parse(data) : null;
  } catch {
    /* 忽略不完整帧 */
  }
  await onEvent(event, parsed);
}

/** 读取 SSE 流并逐事件回调(EventSource 不支持 POST/自定义头,故走 fetch) */
async function pumpSSE(res, onEvent, path = "") {
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    const error = new HttpError(res.status, data.error || `HTTP ${res.status}`, typeof data.code === "string" ? data.code : "");
    maybeUnauthorized(path, error);
    throw error;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      await emitSseFrame(frame, onEvent);
    }
  }
  // 流结束时 flush 尾部(部分代理会吞掉最后的空行)
  buf += decoder.decode();
  if (buf.trim()) await emitSseFrame(buf, onEvent);
}

/** 标注流式 */
export async function annotateSSE(id, { force = false, hint, onEvent, signal }) {
  const path = `/api/annotations/${encodeURIComponent(id)}`;
  const headers = { "content-type": "application/json", accept: "text/event-stream" };
  const token = getToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(path, {
    method: "POST",
    headers,
    body: JSON.stringify({ force, hint }),
    signal,
  });
  await pumpSSE(res, onEvent, path);
}

/** 只接回进行中的后台标注(刷新后用),不会发起新的生成;没有任务时收到 idle 事件 */
export async function watchAnnotationSSE(id, { onEvent, signal }) {
  const path = `/api/annotations/${encodeURIComponent(id)}/stream`;
  const headers = { accept: "text/event-stream" };
  const token = getToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(path, { headers, signal });
  await pumpSSE(res, onEvent, path);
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
  await pumpSSE(res, onEvent, path);
}
