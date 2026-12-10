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
