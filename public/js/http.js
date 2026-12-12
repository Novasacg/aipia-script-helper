export class HttpError extends Error {
  constructor(status, message, code = "") {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

/** 爱Pia戏的 meta 简介以「标题,X发布的一个pia戏剧本,在爱pia戏网。剧情:」开头,只留剧情部分 */
export function cleanDescription(description, title) {
  const text = String(description || "").trim();
  const plot = text.match(/发布的一个pia戏剧本[，,]\s*在爱pia戏网[。.]\s*(?:剧情[:：])?\s*([\s\S]*)$/i);
  const cleaned = (plot ? plot[1] : text).trim();
  return cleaned === String(title || "").trim() ? "" : cleaned;
}

/** 错误页可以是纯文本，成功响应则必须能确认返回了 JSON 数据。 */
export async function readJsonResponse(response) {
  let data;
  try {
    data = await response.json();
  } catch (error) {
    if (error.name === "AbortError") throw error;
    if (response.ok) throw new Error("服务器返回了无效的 JSON，无法确认操作结果，请刷新核对");
  }
  if (response.ok && (!data || typeof data !== "object")) throw new Error("服务器返回的 JSON 数据格式异常，请刷新核对");
  return data ?? {};
}
