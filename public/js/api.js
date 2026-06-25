import { getToken } from "./settings.js";

async function req(path, opts = {}) {
  const headers = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const token = getToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(path, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export const api = {
  health: () => req("/api/health"),
  me: () => req("/api/me"),
  login: (username, password) => req("/api/login", { method: "POST", body: { username, password } }),
  logout: () => req("/api/logout", { method: "POST" }).catch(() => ({})),
  listScripts: () => req("/api/scripts"),
  addScript: (url, opts = {}) => req("/api/scripts", { method: "POST", body: { url, ...opts } }),
  getScript: (id) => req(`/api/scripts/${encodeURIComponent(id)}`),
  deleteScript: (id) => req(`/api/scripts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  getAnnotations: (id) => req(`/api/annotations/${encodeURIComponent(id)}`),
  // 分析三块各自独立:GET 一次拿三块缓存,POST 生成单块(part = score|aiprob|overview)
  getAnalysis: (id) => req(`/api/analysis/${encodeURIComponent(id)}`),
  generateAnalysisPart: (id, part, force = false, hint) =>
    req(`/api/analysis/${encodeURIComponent(id)}/${part}`, { method: "POST", body: { force, hint } }),
};

/** 读取 SSE 流并逐事件回调(EventSource 不支持 POST/自定义头,故走 fetch) */
async function pumpSSE(res, onEvent) {
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${res.status}`);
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
      let event = "message";
      let data = "";
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (event === "ping") continue;
      let parsed = null;
      try {
        parsed = data ? JSON.parse(data) : null;
      } catch {
        /* 忽略不完整帧 */
      }
      onEvent(event, parsed);
    }
  }
}

/** 标注流式 */
export async function annotateSSE(id, { force = false, hint, onEvent, signal }) {
  const headers = { "content-type": "application/json", accept: "text/event-stream" };
  const token = getToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const res = await fetch(`/api/annotations/${encodeURIComponent(id)}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ force, hint }),
    signal,
  });
  await pumpSSE(res, onEvent);
}

/** 上传文件 AI 导入(流式进度) */
export async function uploadFileSSE(file, onEvent) {
  const headers = { accept: "text/event-stream" };
  const token = getToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch("/api/import-file", { method: "POST", headers, body: fd });
  await pumpSSE(res, onEvent);
}
