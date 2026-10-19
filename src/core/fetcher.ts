const ARTICLE_HOSTS = new Set(["www.aipiaxi.com", "aipiaxi.com", "m.aipiaxi.com"]);
/**
 * 爱Pia戏详情接口的 auth-key:从环境变量 AIPIAXI_API_AUTH_KEY 注入(见 createApp / 回填命令),
 * 代码里不再保存。未配置时请求不带该头,上游会拒绝,抓取报错。
 */
let aipiaxiAuthKey = "";
export function setAipiaxiAuthKey(key: string): void {
  aipiaxiAuthKey = key.trim();
}
export const MAX_PUBLIC_FETCH_BYTES = 8 * 1024 * 1024;

export class PublicFetchError extends Error {
  constructor(detail: string, options?: ErrorOptions) {
    super(`抓取失败:${detail}`, options);
    this.name = "PublicFetchError";
  }
}

export class PublicFetchResponseTooLargeError extends PublicFetchError {
  constructor() {
    super("爱Pia戏详情接口响应过大");
    this.name = "PublicFetchResponseTooLargeError";
  }
}

interface AipiaxiArticleDetail {
  id?: number;
  name?: string;
  desc?: string;
  content?: string;
  /** 作者在原站填写的标签，如 ["轮本","游戏","历史","川剧"] */
  tag?: string[];
}

interface AipiaxiDetailResponse {
  r?: unknown;
  data?: unknown;
}

/** 从纯数字 ID 或 aipiaxi 链接(article-detail / 移动端详情页 / 旧版 Index/post)提取剧本 ID */
export function extractArticleId(input: string): string | null {
  const s = input.trim();
  if (/^\d+$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (!ARTICLE_HOSTS.has(u.hostname)) return null;
    const m =
      u.pathname.match(/^\/article-detail\/(\d+)/) ??
      u.pathname.match(/^\/article\/(\d+)\/detail/) ??
      u.pathname.match(/^\/Index\/post\/id\/(\d+)/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function articleUrl(id: string): string {
  return `https://m.aipiaxi.com/article/${id}/detail`;
}

function fetchSignal(clientSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(20_000);
  return clientSignal ? AbortSignal.any([clientSignal, timeout]) : timeout;
}

function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  if (!body) return;
  try {
    void body.cancel().catch(() => {});
  } catch {
    // 已断开的远程流可能拒绝 cancel，对外仍保持稳定的大小错误。
  }
}

async function responseTextWithinLimit(res: Response): Promise<string> {
  const declaredLength = res.headers.get("content-length")?.trim();
  if (declaredLength && /^\d+$/.test(declaredLength)) {
    if (BigInt(declaredLength) > BigInt(MAX_PUBLIC_FETCH_BYTES)) {
      cancelBody(res.body);
      throw new PublicFetchResponseTooLargeError();
    }
  }

  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > MAX_PUBLIC_FETCH_BYTES) throw new PublicFetchResponseTooLargeError();
      chunks.push(value);
    }
  } finally {
    if (!complete) {
      try {
        void reader.cancel().catch(() => {});
      } catch {
        // 读取/超限错误是权威终态，cancel 失败不应覆盖它。
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // 清理失败不能覆盖正文读取或解析结果。
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function rethrowClientAbort(clientSignal: AbortSignal | undefined, error: unknown): void {
  if (clientSignal?.aborted) throw clientSignal.reason ?? error;
}

function asArticleDetail(value: unknown): AipiaxiArticleDetail | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const detail = value as Record<string, unknown>;
  if (typeof detail.content !== "string" || !detail.content) return null;
  if (detail.name != null && typeof detail.name !== "string") return null;
  if (detail.desc != null && typeof detail.desc !== "string") return null;
  const tag = Array.isArray(detail.tag)
    ? detail.tag.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim().slice(0, 20)).slice(0, 20)
    : undefined;
  return {
    content: detail.content,
    name: typeof detail.name === "string" ? detail.name : undefined,
    desc: typeof detail.desc === "string" ? detail.desc : undefined,
    ...(tag ? { tag } : {}),
  };
}

export async function fetchArticlePage(id: string, clientSignal?: AbortSignal): Promise<string> {
  return (await fetchArticleDetail(id, clientSignal)).html;
}

/** 详情接口:正文 HTML + 上游 tag(仅作分类提示)。 */
export async function fetchArticleDetail(
  id: string,
  clientSignal?: AbortSignal,
): Promise<{ html: string; upstreamTags: string[] }> {
  const apiUrl = `https://api.aipiaxi.com/article/v2/${encodeURIComponent(id)}/detail?preview=0`;
  let res: Response;
  try {
    res = await fetch(apiUrl, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        accept: "application/json, text/plain, */*",
        "accept-language": "zh-CN,zh;q=0.9",
        ...(aipiaxiAuthKey ? { "auth-key": aipiaxiAuthKey } : {}),
        referer: articleUrl(id),
      },
      // auth-key 不能跟随跨源重定向发往非预期主机。
      redirect: "error",
      signal: fetchSignal(clientSignal),
    });
  } catch (error) {
    rethrowClientAbort(clientSignal, error);
    throw new PublicFetchError("网络请求失败", { cause: error });
  }
  if (!res.ok) {
    cancelBody(res.body);
    throw new PublicFetchError(`HTTP ${res.status}`);
  }
  let raw: string;
  try {
    raw = await responseTextWithinLimit(res);
  } catch (error) {
    if (error instanceof PublicFetchResponseTooLargeError) throw error;
    rethrowClientAbort(clientSignal, error);
    throw new PublicFetchError("响应读取失败", { cause: error });
  }
  if (clientSignal?.aborted) throw clientSignal.reason;

  let json: AipiaxiDetailResponse;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TypeError("上游 JSON 结构无效");
    }
    json = parsed as AipiaxiDetailResponse;
  } catch (error) {
    throw new PublicFetchError("接口返回非 JSON 内容", { cause: error });
  }

  if (
    json.r !== undefined &&
    !((typeof json.r === "number" || typeof json.r === "string") && Number(json.r) === 0)
  ) {
    throw new PublicFetchError("上游接口返回错误");
  }
  const detail = asArticleDetail(json.data);
  if (!detail) {
    throw new PublicFetchError("接口未返回剧本正文");
  }

  return { html: detailToHtml(id, detail), upstreamTags: detail.tag ?? [] };
}

function detailToHtml(id: string, detail: AipiaxiArticleDetail): string {
  const title = detail.name || `剧本 ${id}`;
  const description = detail.desc || "";
  return `<!doctype html><html><head><title>${esc(title)} - 爱Pia戏网</title><meta name="description" content="${escAttr(
    description,
  )}"></head><body><div class="xj-article">${detail.content}</div></body></html>`;
}

function esc(s: string): string {
  return s.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch] ?? ch);
}

function escAttr(s: string): string {
  return esc(s).replace(/"/g, "&quot;");
}
