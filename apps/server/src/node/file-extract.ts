import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";
import {
  UnsupportedFileError,
  type RichFileKind,
  type RichFileTextExtractor,
} from "../core/file-extract.ts";
import { SerialLock } from "../core/serial-lock.ts";
import { assertSafeDocxArchive, DocxArchiveError } from "./docx-guard.ts";

export const MAX_PDF_PAGES = 300;
const richFileParsing = new SerialLock<"rich-file">();

function ensureActive(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

async function extractDocx(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  ensureActive(signal);
  try {
    await assertSafeDocxArchive(bytes, signal);
  } catch (error) {
    if (error instanceof DocxArchiveError) {
      throw new UnsupportedFileError(error.message, { cause: error });
    }
    throw error;
  }
  ensureActive(signal);
  const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
  ensureActive(signal);
  return result.value;
}

async function extractPdf(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  ensureActive(signal);
  let parser: PDFParse | undefined;
  let abortDestroy: Promise<void> | undefined;
  const destroyParser = async (): Promise<void> => {
    try {
      await parser?.destroy();
    } catch {
      // 销毁是最终清理，不应覆盖原始解析错误。
    }
  };
  const onAbort = () => {
    abortDestroy ??= destroyParser();
  };
  try {
    parser = new PDFParse({ data: bytes });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    ensureActive(signal);
    const info = await parser.getInfo({ parsePageInfo: false });
    ensureActive(signal);
    if (info.total > MAX_PDF_PAGES) {
      throw new UnsupportedFileError(
        `PDF 页数过多(最多 ${MAX_PDF_PAGES} 页),请拆分后再上传`,
      );
    }

    const result = await parser.getText();
    ensureActive(signal);
    // pdf-parse 会插入 "-- N of M --" 之类的页码分隔，在适配层剔除。
    return (result.text ?? "").replace(/^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/gim, "");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await abortDestroy;
    // getInfo/load 期间的首次 destroy 可能在 doc 尚未赋值时空返；
    // finally 必须在资源可能创建后再做一次幂等清理。
    await destroyParser();
  }
}

/** Node 平台的富文档提取适配器，独占 Buffer 与第三方解析库。 */
export const nodeRichFileTextExtractor: RichFileTextExtractor = {
  async extract(kind: RichFileKind, bytes: Uint8Array, options = {}): Promise<string> {
    return richFileParsing.run(
      "rich-file",
      () => kind === "docx"
        ? extractDocx(bytes, options.signal)
        : extractPdf(bytes, options.signal),
      { signal: options.signal },
    );
  },
};
