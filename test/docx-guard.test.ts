import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import {
  assertSafeDocxArchive,
  DocxArchiveError,
  MAX_DOCX_ARCHIVE_ENTRIES,
  MAX_DOCX_TOTAL_UNCOMPRESSED_BYTES,
  MAX_DOCX_XML_UNCOMPRESSED_BYTES,
} from "../src/node/docx-guard.ts";

interface ZipEntryInput {
  name: string;
  data?: Uint8Array;
  uncompressedSize?: number;
  flags?: number;
  method?: number;
  localExtra?: Uint8Array;
  centralExtra?: Uint8Array;
}

interface ZipOptions {
  diskNumber?: number;
  centralDirectoryDisk?: number;
  entriesOnDisk?: number;
  totalEntries?: number;
  centralDirectorySize?: number;
  centralDirectoryOffset?: number;
}

function makeZip(entries: ZipEntryInput[], options: ZipOptions = {}): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = Buffer.from(entry.data ?? Buffer.from("x"));
    const localExtra = Buffer.from(entry.localExtra ?? new Uint8Array());
    const centralExtra = Buffer.from(entry.centralExtra ?? localExtra);
    const flags = entry.flags ?? 0;
    const method = entry.method ?? 0;
    const uncompressedSize = entry.uncompressedSize ?? data.byteLength;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.byteLength, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.byteLength, 26);
    local.writeUInt16LE(localExtra.byteLength, 28);
    localParts.push(local, name, localExtra, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.byteLength, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt16LE(centralExtra.byteLength, 30);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name, centralExtra);

    localOffset += local.byteLength + name.byteLength + localExtra.byteLength + data.byteLength;
  }

  const locals = Buffer.concat(localParts);
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(options.diskNumber ?? 0, 4);
  eocd.writeUInt16LE(options.centralDirectoryDisk ?? 0, 6);
  eocd.writeUInt16LE(options.entriesOnDisk ?? entries.length, 8);
  eocd.writeUInt16LE(options.totalEntries ?? entries.length, 10);
  eocd.writeUInt32LE(options.centralDirectorySize ?? centralDirectory.byteLength, 12);
  eocd.writeUInt32LE(options.centralDirectoryOffset ?? locals.byteLength, 16);
  return Buffer.concat([locals, centralDirectory, eocd]);
}

function zipExtra(id: number): Buffer {
  const extra = Buffer.alloc(4);
  extra.writeUInt16LE(id, 0);
  extra.writeUInt16LE(0, 2);
  return extra;
}

test("DOCX guard: accepts a small internally consistent archive and Uint8Array view", async () => {
  const archive = makeZip([
    { name: "[Content_Types].xml", data: Buffer.from("types") },
    { name: "word/document.xml", data: Buffer.from("document") },
    { name: "word/media/image.png", data: Buffer.from([1, 2, 3]) },
  ]);
  const padded = Buffer.concat([Buffer.from("pad"), archive, Buffer.from("end")]);
  const view = padded.subarray(3, padded.byteLength - 3);

  await assert.doesNotReject(assertSafeDocxArchive(view));
});

test("DOCX guard: rejects an excessive EOCD entry count before traversal", async () => {
  const archive = makeZip([], {
    entriesOnDisk: MAX_DOCX_ARCHIVE_ENTRIES + 1,
    totalEntries: MAX_DOCX_ARCHIVE_ENTRIES + 1,
  });
  await assert.rejects(
    assertSafeDocxArchive(archive),
    (error) => error instanceof DocxArchiveError && /too many|过多/.test(error.message),
  );
});

test("DOCX guard: rejects cumulative XML/relationships expansion over 16 MiB", async () => {
  const archive = makeZip([
    {
      name: "_rels/.rels",
      uncompressedSize: MAX_DOCX_XML_UNCOMPRESSED_BYTES,
    },
    { name: "[Content_Types].xml", uncompressedSize: 1 },
  ]);
  await assert.rejects(
    assertSafeDocxArchive(archive),
    (error) => error instanceof DocxArchiveError && /XML/.test(error.message),
  );
});

test("DOCX guard: rejects cumulative declared archive expansion over 64 MiB", async () => {
  const archive = makeZip([
    { name: "media/a.bin", uncompressedSize: MAX_DOCX_TOTAL_UNCOMPRESSED_BYTES },
    { name: "media/b.bin", uncompressedSize: 1 },
  ]);
  await assert.rejects(
    assertSafeDocxArchive(archive),
    (error) => error instanceof DocxArchiveError && /解压后内容过大/.test(error.message),
  );
});

test("DOCX guard: rejects ZIP64 sentinels and ZIP64 extra fields", async () => {
  const sentinel = makeZip([], {
    entriesOnDisk: 0xffff,
    totalEntries: 0xffff,
  });
  await assert.rejects(assertSafeDocxArchive(sentinel), /ZIP64/);

  const extra = makeZip([
    {
      name: "word/document.xml",
      localExtra: zipExtra(0x0001),
      centralExtra: zipExtra(0x0001),
    },
  ]);
  await assert.rejects(assertSafeDocxArchive(extra), /ZIP64/);
});

test("DOCX guard: rejects encrypted entries", async () => {
  const archive = makeZip([
    { name: "word/document.xml", flags: 0x0001 },
  ]);
  await assert.rejects(
    assertSafeDocxArchive(archive),
    (error) => error instanceof DocxArchiveError && /加密/.test(error.message),
  );
});

test("DOCX guard: rejects multi-disk archives", async () => {
  const archive = makeZip([], { diskNumber: 1, centralDirectoryDisk: 1 });
  await assert.rejects(
    assertSafeDocxArchive(archive),
    (error) => error instanceof DocxArchiveError && /分卷/.test(error.message),
  );
});

test("DOCX guard: rejects damaged EOCD, central directory, and local headers", async () => {
  await assert.rejects(
    assertSafeDocxArchive(Buffer.from("not a zip")),
    DocxArchiveError,
  );

  const damagedCentral = makeZip([{ name: "word/document.xml" }]);
  const centralOffset = damagedCentral.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  damagedCentral[centralOffset] = 0;
  await assert.rejects(assertSafeDocxArchive(damagedCentral), DocxArchiveError);

  const damagedLocal = makeZip([{ name: "word/document.xml" }]);
  damagedLocal[0] = 0;
  await assert.rejects(assertSafeDocxArchive(damagedLocal), DocxArchiveError);
});

test("DOCX guard: rejects malformed extra-field lengths", async () => {
  const malformed = Buffer.from([0x34, 0x12, 0xff, 0xff]);
  const archive = makeZip([
    {
      name: "word/document.xml",
      localExtra: malformed,
      centralExtra: malformed,
    },
  ]);
  await assert.rejects(assertSafeDocxArchive(archive), DocxArchiveError);
});

test("DOCX guard: accepts a safe Deflate payload after bounded streaming validation", async () => {
  const raw = Buffer.from("<w:document>safe text</w:document>".repeat(256));
  const compressed = deflateRawSync(raw);
  const archive = makeZip([
    {
      name: "word/document.xml",
      data: compressed,
      uncompressedSize: raw.byteLength,
      method: 8,
    },
  ]);

  await assert.doesNotReject(assertSafeDocxArchive(archive));
});

test("DOCX guard: stops a tiny declared Deflate bomb after bounded output", async () => {
  const raw = Buffer.alloc(2 * 1024 * 1024, 0x61);
  const compressed = deflateRawSync(raw);
  assert.ok(compressed.byteLength < 4 * 1024, "fixture should remain a KB-scale payload");
  const archive = makeZip([
    {
      name: "word/document.xml",
      data: compressed,
      uncompressedSize: 1,
      method: 8,
    },
  ]);

  await assert.rejects(
    assertSafeDocxArchive(archive),
    (error) => error instanceof DocxArchiveError && /DOCX/.test(error.message),
  );
});

test("DOCX guard: repeated central entries cannot amplify the same compressed payload", async () => {
  const archive = makeZip(Array.from({ length: 4 }, () => ({
    name: "word/document.xml",
    data: Buffer.from("x"),
  })));
  const eocdOffset = archive.byteLength - 22;
  const centralOffset = archive.readUInt32LE(eocdOffset + 16);
  const localNameLength = archive.readUInt16LE(26);
  const dataOffset = 30 + localNameLength;
  const overlappingSize = centralOffset - dataOffset;
  archive.writeUInt32LE(overlappingSize, 18);
  archive.writeUInt32LE(overlappingSize, 22);

  let cursor = centralOffset;
  for (let index = 0; index < 4; index += 1) {
    assert.equal(archive.readUInt32LE(cursor), 0x02014b50);
    archive.writeUInt32LE(overlappingSize, cursor + 20);
    archive.writeUInt32LE(overlappingSize, cursor + 24);
    archive.writeUInt32LE(0, cursor + 42);
    cursor += 46 + archive.readUInt16LE(cursor + 28);
  }
  assert.ok(overlappingSize * 4 > archive.byteLength, "fixture must exceed the archive input budget");

  await assert.rejects(assertSafeDocxArchive(archive), DocxArchiveError);
});

test("DOCX guard: rejects damaged Deflate and unsupported compression methods", async () => {
  const damaged = makeZip([
    {
      name: "word/document.xml",
      data: Buffer.from([0xff, 0xff, 0xff, 0xff]),
      uncompressedSize: 32,
      method: 8,
    },
  ]);
  await assert.rejects(assertSafeDocxArchive(damaged), DocxArchiveError);

  const unsupported = makeZip([
    { name: "word/document.xml", data: Buffer.from("x"), method: 12 },
  ]);
  await assert.rejects(assertSafeDocxArchive(unsupported), /不支持的压缩方式/);
});

test("DOCX guard: stored payload size must equal its declaration", async () => {
  const archive = makeZip([
    {
      name: "word/document.xml",
      data: Buffer.from("x"),
      uncompressedSize: 2,
      method: 0,
    },
  ]);
  await assert.rejects(assertSafeDocxArchive(archive), DocxArchiveError);
});

test("DOCX guard: abort destroys an in-flight Deflate validation", async () => {
  const raw = Buffer.alloc(8 * 1024 * 1024, 0x62);
  const archive = makeZip([
    {
      name: "word/document.xml",
      data: deflateRawSync(raw),
      uncompressedSize: raw.byteLength,
      method: 8,
    },
  ]);
  const controller = new AbortController();
  const validation = assertSafeDocxArchive(archive, controller.signal);
  controller.abort(new Error("guard validation cancelled"));

  await assert.rejects(validation, /guard validation cancelled/);
});
