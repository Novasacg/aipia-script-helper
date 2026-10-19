import {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_TEXT_CHARS,
  uploadTextTooLongMessage,
} from "./upload-limits.ts";

export class UnsupportedFileError extends Error {}
export class EmptyTextError extends Error {}

export { MAX_UPLOAD_BYTES } from "./upload-limits.ts";

export type RichFileKind = "docx" | "pdf";

export interface RichFileExtractOptions {
  signal?: AbortSignal;
}

/** 平台端注入的富文档文本提取端口；核心层不依赖 Node 解析库。 */
export interface RichFileTextExtractor {
  extract(
    kind: RichFileKind,
    bytes: Uint8Array,
    options: RichFileExtractOptions,
  ): Promise<string>;
}

export interface ExtractTextOptions extends RichFileExtractOptions {
  richFileTextExtractor?: RichFileTextExtractor;
}

function ensureActive(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

function rejectOversizedText(text: string): void {
  if (text.length > MAX_UPLOAD_TEXT_CHARS) {
    throw new UnsupportedFileError(uploadTextTooLongMessage());
  }
}

function richFileFailureMessage(kind: RichFileKind): string {
  return kind === "pdf"
    ? "PDF 解析失败(可能已加密、损坏或为特殊格式)"
    : "Word 解析失败(文件可能已损坏或格式异常)";
}

async function extractRichText(
  kind: RichFileKind,
  bytes: Uint8Array,
  options: ExtractTextOptions,
): Promise<string> {
  const extractor = options.richFileTextExtractor;
  if (!extractor) {
    throw new UnsupportedFileError(`当前运行环境暂不支持读取 .${kind} 文件`);
  }

  try {
    ensureActive(options.signal);
    const text = await extractor.extract(kind, bytes, { signal: options.signal });
    ensureActive(options.signal);
    if (typeof text !== "string") throw new Error("富文档提取器未返回文本");
    return text;
  } catch (error) {
    if (error instanceof UnsupportedFileError || error instanceof EmptyTextError) throw error;
    if (options.signal?.aborted) throw error;
    throw new UnsupportedFileError(richFileFailureMessage(kind), { cause: error });
  }
}

/** 按文件名后缀提取纯文本，返回去除多余空白的正文。 */
export async function extractText(
  filename: string,
  bytes: Uint8Array,
  options: ExtractTextOptions = {},
): Promise<string> {
  if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new UnsupportedFileError("文件过大(上限 20MB)");
  const ext = (filename.split(".").pop() ?? "").toLowerCase();
  let raw: string;

  ensureActive(options.signal);
  if (ext === "txt" || ext === "md") {
    raw = new TextDecoder("utf-8").decode(bytes);
  } else if (ext === "docx" || ext === "pdf") {
    raw = await extractRichText(ext, bytes, options);
  } else if (ext === "doc") {
    throw new UnsupportedFileError("旧版 .doc 暂不支持,请另存为 .docx 后再上传");
  } else {
    throw new UnsupportedFileError(`不支持的文件类型:.${ext}(支持 txt / docx / pdf)`);
  }

  // 先按原始长度拒绝，避免为超大输出继续 split/map/join 制造多份副本。
  rejectOversizedText(raw);
  // 规整:逐行 trim、合并 3+ 连续空行为 1 个空行
  const text = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  ensureActive(options.signal);
  rejectOversizedText(text);
  if (text.length < 10) {
    throw new EmptyTextError(
      ext === "pdf"
        ? "这个 PDF 没有可提取的文字层(多半是扫描件/图片版),暂不支持;请用文字版 PDF 或转成 Word/txt"
        : "没有提取到有效文字",
    );
  }
  return text;
}
