import { createInflateRaw } from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_FILE_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;
const STRONG_ENCRYPTION_EXTRA_FIELD_ID = 0x0017;
const AES_ENCRYPTION_EXTRA_FIELD_ID = 0x9901;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const EOCD_FIXED_BYTES = 22;
const CENTRAL_FILE_FIXED_BYTES = 46;
const LOCAL_FILE_FIXED_BYTES = 30;
const MAX_ZIP_COMMENT_BYTES = 0xffff;
const STORED_METHOD = 0;
const DEFLATE_METHOD = 8;
const INFLATE_CHUNK_BYTES = 16 * 1024;

export const MAX_DOCX_ARCHIVE_ENTRIES = 2_048;
export const MAX_DOCX_XML_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_DOCX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

export class DocxArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocxArchiveError";
  }
}

function invalidArchive(): never {
  throw invalidArchiveError();
}

function invalidArchiveError(): DocxArchiveError {
  return new DocxArchiveError("Word 文件不是有效的 DOCX 压缩包,请用 Word / WPS 重新另存为 .docx 后重试");
}

function rejectZip64(): never {
  throw new DocxArchiveError("Word 文件使用了不支持的 ZIP64 格式,请用 Word / WPS 重新另存为 .docx 后重试");
}

function rejectEncryption(): never {
  throw new DocxArchiveError("Word 文件包含密码保护或加密内容,请取消保护后再上传");
}

function readUint16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readUint32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function findEndOfCentralDirectory(view: DataView): number {
  const length = view.byteLength;
  if (length < EOCD_FIXED_BYTES) invalidArchive();

  const minimumOffset = Math.max(
    0,
    length - EOCD_FIXED_BYTES - MAX_ZIP_COMMENT_BYTES,
  );
  for (let offset = length - EOCD_FIXED_BYTES; offset >= minimumOffset; offset -= 1) {
    if (readUint32(view, offset) !== EOCD_SIGNATURE) continue;
    const commentLength = readUint16(view, offset + 20);
    if (offset + EOCD_FIXED_BYTES + commentLength === length) return offset;
  }
  return invalidArchive();
}

function hasEncryptionFlag(flags: number): boolean {
  // bit 0: encrypted; bit 6: strong encryption; bit 13: masked header values.
  return (flags & (0x0001 | 0x0040 | 0x2000)) !== 0;
}

function validateExtraFields(view: DataView, start: number, length: number): void {
  const end = start + length;
  let offset = start;
  while (offset < end) {
    if (offset + 4 > end) invalidArchive();
    const id = readUint16(view, offset);
    const dataLength = readUint16(view, offset + 2);
    offset += 4;
    if (offset + dataLength > end) invalidArchive();
    if (id === ZIP64_EXTRA_FIELD_ID) rejectZip64();
    if (
      id === STRONG_ENCRYPTION_EXTRA_FIELD_ID ||
      id === AES_ENCRYPTION_EXTRA_FIELD_ID
    ) {
      rejectEncryption();
    }
    offset += dataLength;
  }
}

function equalBytes(
  bytes: Uint8Array,
  leftStart: number,
  rightStart: number,
  length: number,
): boolean {
  for (let index = 0; index < length; index += 1) {
    if (bytes[leftStart + index] !== bytes[rightStart + index]) return false;
  }
  return true;
}

function isXmlEntry(bytes: Uint8Array): boolean {
  // OOXML's structural names are ASCII. Replacement decoding for legacy ZIP names
  // leaves those ASCII prefixes/suffixes unchanged while avoiding a CP437 dependency.
  const name = new TextDecoder("utf-8")
    .decode(bytes)
    .replaceAll("\\", "/")
    .toLowerCase();
  return name.endsWith(".xml") || name.endsWith(".rels");
}

interface CentralEntry {
  compressedSize: number;
  uncompressedSize: number;
  flags: number;
  method: number;
  crc32: number;
  localHeaderOffset: number;
  nameOffset: number;
  nameLength: number;
}

interface ValidatedEntry extends CentralEntry {
  dataOffset: number;
  xml: boolean;
}

function validateLocalFile(
  bytes: Uint8Array,
  view: DataView,
  entry: CentralEntry,
  centralDirectoryOffset: number,
): number {
  const offset = entry.localHeaderOffset;
  if (offset + LOCAL_FILE_FIXED_BYTES > centralDirectoryOffset) invalidArchive();
  if (readUint32(view, offset) !== LOCAL_FILE_SIGNATURE) invalidArchive();

  const flags = readUint16(view, offset + 6);
  const method = readUint16(view, offset + 8);
  const crc32 = readUint32(view, offset + 14);
  const compressedSize = readUint32(view, offset + 18);
  const uncompressedSize = readUint32(view, offset + 22);
  const nameLength = readUint16(view, offset + 26);
  const extraLength = readUint16(view, offset + 28);

  if (hasEncryptionFlag(flags)) rejectEncryption();
  if (compressedSize === UINT32_MAX || uncompressedSize === UINT32_MAX) rejectZip64();
  if (flags !== entry.flags || method !== entry.method || nameLength !== entry.nameLength) {
    invalidArchive();
  }

  const nameOffset = offset + LOCAL_FILE_FIXED_BYTES;
  const extraOffset = nameOffset + nameLength;
  const dataOffset = extraOffset + extraLength;
  if (dataOffset > centralDirectoryOffset) invalidArchive();
  if (!equalBytes(bytes, nameOffset, entry.nameOffset, nameLength)) invalidArchive();
  validateExtraFields(view, extraOffset, extraLength);

  // With a data descriptor (bit 3), local sizes may be zero. Otherwise the local
  // and central metadata must agree exactly.
  if (
    (flags & 0x0008) === 0 &&
    (crc32 !== entry.crc32 ||
      compressedSize !== entry.compressedSize ||
      uncompressedSize !== entry.uncompressedSize)
  ) {
    invalidArchive();
  }
  if (dataOffset + entry.compressedSize > centralDirectoryOffset) invalidArchive();
  return dataOffset;
}

interface InflateResult {
  inputBytes: number;
  outputBytes: number;
}

function abortReason(signal: AbortSignal): unknown {
  try {
    signal.throwIfAborted();
  } catch (error) {
    return error;
  }
  return new Error("文件读取已中断");
}

function inflateRawBounded(
  payload: Uint8Array,
  outputLimit: number,
  limitError: () => DocxArchiveError,
  signal?: AbortSignal,
): Promise<InflateResult> {
  signal?.throwIfAborted();

  return new Promise<InflateResult>((resolve, reject) => {
    const inflater = createInflateRaw({ chunkSize: INFLATE_CHUNK_BYTES });
    let outputBytes = 0;
    let settled = false;

    const removeAbortListener = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      removeAbortListener();
      reject(error);
      if (!inflater.destroyed) inflater.destroy();
    };
    const resolveOnce = () => {
      if (settled) return;
      settled = true;
      removeAbortListener();
      resolve({ inputBytes: inflater.bytesWritten, outputBytes });
    };
    const onAbort = () => rejectOnce(abortReason(signal!));

    inflater.on("data", (chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.byteLength;
      if (outputBytes > outputLimit) rejectOnce(limitError());
    });
    // Never expose zlib's parser details to the public error surface.
    inflater.once("error", () => rejectOnce(invalidArchiveError()));
    inflater.once("end", resolveOnce);
    inflater.once("close", () => {
      if (!settled) rejectOnce(invalidArchiveError());
    });
    signal?.addEventListener("abort", onAbort, { once: true });

    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      inflater.end(payload);
    } catch {
      rejectOnce(invalidArchiveError());
    }
  });
}

function outputBound(
  entry: ValidatedEntry,
  actualTotalBytes: number,
  actualXmlBytes: number,
): { limit: number; error: () => DocxArchiveError } {
  let limit = entry.uncompressedSize;
  let error = invalidArchiveError;

  const totalRemaining = MAX_DOCX_TOTAL_UNCOMPRESSED_BYTES - actualTotalBytes;
  if (totalRemaining < limit) {
    limit = totalRemaining;
    error = () => new DocxArchiveError("Word 文件解压后内容过大");
  }
  const xmlRemaining = MAX_DOCX_XML_UNCOMPRESSED_BYTES - actualXmlBytes;
  if (entry.xml && xmlRemaining < limit) {
    limit = xmlRemaining;
    error = () => new DocxArchiveError("Word 文件中的 XML 内容过大");
  }
  return { limit, error };
}

async function validateEntryPayloads(
  bytes: Uint8Array,
  entries: readonly ValidatedEntry[],
  signal?: AbortSignal,
): Promise<void> {
  let actualTotalBytes = 0;
  let actualXmlBytes = 0;

  for (const entry of entries) {
    signal?.throwIfAborted();
    const payload = bytes.subarray(
      entry.dataOffset,
      entry.dataOffset + entry.compressedSize,
    );
    const bound = outputBound(entry, actualTotalBytes, actualXmlBytes);
    let actualBytes: number;

    if (entry.method === STORED_METHOD) {
      actualBytes = payload.byteLength;
    } else {
      const inflated = await inflateRawBounded(payload, bound.limit, bound.error, signal);
      if (inflated.inputBytes !== entry.compressedSize) invalidArchive();
      actualBytes = inflated.outputBytes;
    }

    if (actualBytes !== entry.uncompressedSize || actualBytes > bound.limit) {
      invalidArchive();
    }
    actualTotalBytes += actualBytes;
    if (actualTotalBytes > MAX_DOCX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new DocxArchiveError("Word 文件解压后内容过大");
    }
    if (entry.xml) {
      actualXmlBytes += actualBytes;
      if (actualXmlBytes > MAX_DOCX_XML_UNCOMPRESSED_BYTES) {
        throw new DocxArchiveError("Word 文件中的 XML 内容过大");
      }
    }
  }
  signal?.throwIfAborted();
}

/**
 * Validates DOCX ZIP metadata and then streams each payload through a bounded
 * decoder before a Node-side document parser is allowed to see the archive.
 */
export async function assertSafeDocxArchive(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view);

  const diskNumber = readUint16(view, eocdOffset + 4);
  const centralDirectoryDisk = readUint16(view, eocdOffset + 6);
  const entriesOnDisk = readUint16(view, eocdOffset + 8);
  const totalEntries = readUint16(view, eocdOffset + 10);
  const centralDirectorySize = readUint32(view, eocdOffset + 12);
  const centralDirectoryOffset = readUint32(view, eocdOffset + 16);

  if (
    entriesOnDisk === UINT16_MAX ||
    totalEntries === UINT16_MAX ||
    centralDirectorySize === UINT32_MAX ||
    centralDirectoryOffset === UINT32_MAX
  ) {
    rejectZip64();
  }
  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    entriesOnDisk !== totalEntries
  ) {
    throw new DocxArchiveError("Word 文件使用了不支持的分卷压缩格式");
  }
  if (totalEntries > MAX_DOCX_ARCHIVE_ENTRIES) {
    throw new DocxArchiveError("Word 文件包含过多压缩条目");
  }

  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  if (centralDirectoryEnd !== eocdOffset) invalidArchive();

  let offset = centralDirectoryOffset;
  let totalCompressedBytes = 0;
  let totalUncompressedBytes = 0;
  let xmlUncompressedBytes = 0;
  const entries: ValidatedEntry[] = [];

  for (let index = 0; index < totalEntries; index += 1) {
    signal?.throwIfAborted();
    if (offset + CENTRAL_FILE_FIXED_BYTES > centralDirectoryEnd) invalidArchive();
    if (readUint32(view, offset) !== CENTRAL_FILE_SIGNATURE) invalidArchive();

    const flags = readUint16(view, offset + 8);
    const method = readUint16(view, offset + 10);
    const crc32 = readUint32(view, offset + 16);
    const compressedSize = readUint32(view, offset + 20);
    const uncompressedSize = readUint32(view, offset + 24);
    const nameLength = readUint16(view, offset + 28);
    const extraLength = readUint16(view, offset + 30);
    const commentLength = readUint16(view, offset + 32);
    const diskStart = readUint16(view, offset + 34);
    const localHeaderOffset = readUint32(view, offset + 42);

    if (hasEncryptionFlag(flags)) rejectEncryption();
    if (
      compressedSize === UINT32_MAX ||
      uncompressedSize === UINT32_MAX ||
      localHeaderOffset === UINT32_MAX ||
      diskStart === UINT16_MAX
    ) {
      rejectZip64();
    }
    if (diskStart !== 0) {
      throw new DocxArchiveError("Word 文件使用了不支持的分卷压缩格式");
    }
    if (method !== STORED_METHOD && method !== DEFLATE_METHOD) {
      throw new DocxArchiveError("Word 文件使用了不支持的压缩方式");
    }
    if (nameLength === 0) invalidArchive();
    totalCompressedBytes += compressedSize;
    // 真实 ZIP 的 entry payload 不会重叠；该粗界阻止伪造的多个
    // central entry 重复指向同一大 payload，将解压 CPU 放大到 entries 倍。
    if (totalCompressedBytes > bytes.byteLength) invalidArchive();

    const nameOffset = offset + CENTRAL_FILE_FIXED_BYTES;
    const extraOffset = nameOffset + nameLength;
    const nextOffset = extraOffset + extraLength + commentLength;
    if (nextOffset > centralDirectoryEnd) invalidArchive();
    validateExtraFields(view, extraOffset, extraLength);

    totalUncompressedBytes += uncompressedSize;
    if (totalUncompressedBytes > MAX_DOCX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new DocxArchiveError("Word 文件解压后内容过大");
    }
    const xml = isXmlEntry(
      bytes.subarray(nameOffset, nameOffset + nameLength),
    );
    if (xml) {
      xmlUncompressedBytes += uncompressedSize;
      if (xmlUncompressedBytes > MAX_DOCX_XML_UNCOMPRESSED_BYTES) {
        throw new DocxArchiveError("Word 文件中的 XML 内容过大");
      }
    }

    const centralEntry: CentralEntry = {
      compressedSize,
      uncompressedSize,
      flags,
      method,
      crc32,
      localHeaderOffset,
      nameOffset,
      nameLength,
    };
    const dataOffset = validateLocalFile(
      bytes,
      view,
      centralEntry,
      centralDirectoryOffset,
    );
    entries.push({ ...centralEntry, dataOffset, xml });
    offset = nextOffset;
  }

  if (offset !== centralDirectoryEnd) invalidArchive();
  await validateEntryPayloads(bytes, entries, signal);
}
