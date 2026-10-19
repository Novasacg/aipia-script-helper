import assert from "node:assert/strict";
import test from "node:test";
import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";
import {
  extractText,
  UnsupportedFileError,
} from "../src/core/file-extract.ts";
import {
  MAX_PDF_PAGES,
  nodeRichFileTextExtractor,
} from "../src/node/file-extract.ts";

const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

function infoResult(total: number): Awaited<ReturnType<PDFParse["getInfo"]>> {
  return { total } as Awaited<ReturnType<PDFParse["getInfo"]>>;
}

function textResult(text: string): Awaited<ReturnType<PDFParse["getText"]>> {
  return { text } as Awaited<ReturnType<PDFParse["getText"]>>;
}

test("Node PDF:info.total=301 时不读正文、销毁 parser 并返回稳定 300 页错误", async (t) => {
  let infoCalls = 0;
  let textCalls = 0;
  let destroyCalls = 0;
  t.mock.method(PDFParse.prototype, "getInfo", async () => {
    infoCalls += 1;
    return infoResult(MAX_PDF_PAGES + 1);
  });
  t.mock.method(PDFParse.prototype, "getText", async () => {
    textCalls += 1;
    return textResult("不应读取的正文");
  });
  t.mock.method(PDFParse.prototype, "destroy", async () => {
    destroyCalls += 1;
  });

  await assert.rejects(
    extractText("too-many-pages.pdf", PDF_BYTES, {
      richFileTextExtractor: nodeRichFileTextExtractor,
    }),
    (error: unknown) => {
      assert.ok(error instanceof UnsupportedFileError);
      assert.equal(error.message, "PDF 页数过多(最多 300 页),请拆分后再上传");
      return true;
    },
  );

  assert.equal(infoCalls, 1);
  assert.equal(textCalls, 0);
  assert.equal(destroyCalls, 1);
});

test("Node PDF:getInfo 抛错仍销毁 parser，对外不泄露 SECRET", async (t) => {
  const secret = "SECRET_PDF_INFO_TOKEN_456";
  let infoCalls = 0;
  let textCalls = 0;
  let destroyCalls = 0;
  t.mock.method(PDFParse.prototype, "getInfo", async () => {
    infoCalls += 1;
    throw new Error(`metadata service failed: ${secret}`);
  });
  t.mock.method(PDFParse.prototype, "getText", async () => {
    textCalls += 1;
    return textResult("不应读取的正文");
  });
  t.mock.method(PDFParse.prototype, "destroy", async () => {
    destroyCalls += 1;
  });

  await assert.rejects(
    extractText("broken-info.pdf", PDF_BYTES, {
      richFileTextExtractor: nodeRichFileTextExtractor,
    }),
    (error: unknown) => {
      assert.ok(error instanceof UnsupportedFileError);
      assert.equal(error.message, "PDF 解析失败(可能已加密、损坏或为特殊格式)");
      assert.doesNotMatch(error.message, /SECRET_PDF_INFO_TOKEN_456/);
      return true;
    },
  );

  assert.equal(infoCalls, 1);
  assert.equal(textCalls, 0);
  assert.equal(destroyCalls, 1);
});

test("Node PDF:getText 抛错仍销毁 parser，对外不泄露 SECRET", async (t) => {
  const secret = "SECRET_PDF_TEXT_TOKEN_789";
  let destroyCalls = 0;
  t.mock.method(PDFParse.prototype, "getInfo", async () => infoResult(1));
  t.mock.method(PDFParse.prototype, "getText", async () => {
    throw new Error(`text extraction failed: ${secret}`);
  });
  t.mock.method(PDFParse.prototype, "destroy", async () => {
    destroyCalls += 1;
  });

  await assert.rejects(
    extractText("broken-text.pdf", PDF_BYTES, {
      richFileTextExtractor: nodeRichFileTextExtractor,
    }),
    (error: unknown) => {
      assert.ok(error instanceof UnsupportedFileError);
      assert.equal(error.message, "PDF 解析失败(可能已加密、损坏或为特殊格式)");
      assert.doesNotMatch(error.message, /SECRET_PDF_TEXT_TOKEN_789/);
      return true;
    },
  );

  assert.equal(destroyCalls, 1);
});

test("Node PDF:正常提取会清理页码分隔并且只销毁一次", async (t) => {
  let infoCalls = 0;
  let textCalls = 0;
  let destroyCalls = 0;
  t.mock.method(PDFParse.prototype, "getInfo", async () => {
    infoCalls += 1;
    return infoResult(2);
  });
  t.mock.method(PDFParse.prototype, "getText", async () => {
    textCalls += 1;
    return textResult(
      "  甲：第一页台词。  \n-- 1 of 2 --\n\n  乙：第二页台词。  \n  -- 2 of 2 --  \n",
    );
  });
  t.mock.method(PDFParse.prototype, "destroy", async () => {
    destroyCalls += 1;
  });

  const text = await extractText("normal.pdf", PDF_BYTES, {
    richFileTextExtractor: nodeRichFileTextExtractor,
  });

  assert.equal(text, "甲：第一页台词。\n\n乙：第二页台词。");
  assert.doesNotMatch(text, /\d+\s+of\s+\d+/i);
  assert.equal(infoCalls, 1);
  assert.equal(textCalls, 1);
  assert.equal(destroyCalls, 1);
});

test("Node PDF:已 abort 的 signal 在 getInfo/getText 前失败", async (t) => {
  let infoCalls = 0;
  let textCalls = 0;
  let destroyCalls = 0;
  t.mock.method(PDFParse.prototype, "getInfo", async () => {
    infoCalls += 1;
    return infoResult(1);
  });
  t.mock.method(PDFParse.prototype, "getText", async () => {
    textCalls += 1;
    return textResult("不应读取的正文");
  });
  t.mock.method(PDFParse.prototype, "destroy", async () => {
    destroyCalls += 1;
  });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    extractText("aborted.pdf", PDF_BYTES, {
      richFileTextExtractor: nodeRichFileTextExtractor,
      signal: controller.signal,
    }),
    /Abort|abort|中断/i,
  );

  assert.equal(infoCalls, 0);
  assert.equal(textCalls, 0);
  assert.equal(destroyCalls, 0);
});

test("Node PDF:getInfo 期间 abort 会立即销毁且不进入 getText", async (t) => {
  const controller = new AbortController();
  let textCalls = 0;
  let destroyCalls = 0;
  let resourceAcquired = false;
  let effectiveCleanups = 0;
  t.mock.method(PDFParse.prototype, "getInfo", async () => {
    controller.abort(new Error("cancel after info"));
    // 模拟 PDFParse.load():abort 回调触发时 doc 尚未赋值，随后才创建资源。
    resourceAcquired = true;
    return infoResult(1);
  });
  t.mock.method(PDFParse.prototype, "getText", async () => {
    textCalls += 1;
    return textResult("不应读取的正文");
  });
  t.mock.method(PDFParse.prototype, "destroy", async () => {
    destroyCalls += 1;
    if (resourceAcquired) effectiveCleanups += 1;
  });

  await assert.rejects(
    extractText("abort-after-info.pdf", PDF_BYTES, {
      richFileTextExtractor: nodeRichFileTextExtractor,
      signal: controller.signal,
    }),
    /cancel after info/,
  );

  assert.equal(textCalls, 0);
  assert.equal(destroyCalls, 2, "finally 必须在 abort 期间的空销毁后再清理一次");
  assert.equal(effectiveCleanups, 1);
});

test("Node rich extractor:富文档解析串行，避免并发撑大内存", async (t) => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let infoCalls = 0;
  t.mock.method(PDFParse.prototype, "getInfo", async () => {
    infoCalls += 1;
    if (infoCalls === 1) await firstGate;
    return infoResult(1);
  });
  t.mock.method(PDFParse.prototype, "getText", async () => textResult("甲：这是足够长的测试正文。"));
  t.mock.method(PDFParse.prototype, "destroy", async () => {});

  const first = extractText("first.pdf", PDF_BYTES, {
    richFileTextExtractor: nodeRichFileTextExtractor,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const second = extractText("second.pdf", PDF_BYTES, {
    richFileTextExtractor: nodeRichFileTextExtractor,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(infoCalls, 1, "第二个富文档不得与首个并发解析");

  releaseFirst();
  await Promise.all([first, second]);
  assert.equal(infoCalls, 2);
});

test("Node DOCX:损坏压缩包在 guard 阶段拒绝，不进入 mammoth", async (t) => {
  let mammothCalls = 0;
  t.mock.method(mammoth, "extractRawText", async () => {
    mammothCalls += 1;
    return { value: "不应解压的正文", messages: [] };
  });

  await assert.rejects(
    extractText("damaged.docx", new TextEncoder().encode("not a zip archive"), {
      richFileTextExtractor: nodeRichFileTextExtractor,
    }),
    (error: unknown) => {
      assert.ok(error instanceof UnsupportedFileError);
      assert.match(error.message, /Word 文件不是有效的 DOCX 压缩包/);
      return true;
    },
  );

  assert.equal(mammothCalls, 0);
});
