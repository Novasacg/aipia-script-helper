import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";

export class UnsupportedFileError extends Error {}
export class EmptyTextError extends Error {}

const MAX_BYTES = 20 * 1024 * 1024; // 单文件上限 20MB

/** 按文件名后缀提取纯文本;txt 原生 / docx 用 mammoth / pdf 取文字层。返回去除多余空白的正文。 */
export async function extractText(filename: string, bytes: Uint8Array): Promise<string> {
  if (bytes.byteLength > MAX_BYTES) throw new UnsupportedFileError("文件过大(上限 20MB)");
  const ext = (filename.split(".").pop() ?? "").toLowerCase();
  let raw: string;

  if (ext === "txt" || ext === "md") {
    raw = new TextDecoder("utf-8").decode(bytes);
  } else if (ext === "docx") {
    const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
    raw = result.value;
  } else if (ext === "pdf") {
    try {
      const parser = new PDFParse({ data: bytes });
      const result = await parser.getText();
      // pdf-parse 会插入 "-- N of M --" 之类的页码分隔,去掉
      raw = (result.text ?? "").replace(/^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/gim, "");
    } catch (err) {
      throw new UnsupportedFileError(
        `PDF 解析失败(可能已加密、损坏或为特殊格式):${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (ext === "doc") {
    throw new UnsupportedFileError("旧版 .doc 暂不支持,请另存为 .docx 后再上传");
  } else {
    throw new UnsupportedFileError(`不支持的文件类型:.${ext}(支持 txt / docx / pdf)`);
  }

  // 规整:逐行 trim、合并 3+ 连续空行为 1 个空行
  const text = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length < 10) {
    throw new EmptyTextError(
      ext === "pdf"
        ? "这个 PDF 没有可提取的文字层(多半是扫描件/图片版),暂不支持;请用文字版 PDF 或转成 Word/txt"
        : "没有提取到有效文字",
    );
  }
  return text;
}
