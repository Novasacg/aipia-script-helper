import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import {
  EmptyTextError,
  extractText,
  MAX_UPLOAD_BYTES,
  type RichFileKind,
  type RichFileTextExtractor,
  UnsupportedFileError,
} from "../src/core/file-extract.ts";
import { MAX_UPLOAD_TEXT_CHARS } from "../src/core/upload-limits.ts";
import type { KVStore } from "../src/storage/types.ts";

const encoder = new TextEncoder();

class MemoryStore implements KVStore {
  readonly data = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.data.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}

function safeUnsupported(pattern: RegExp, forbidden?: RegExp) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof UnsupportedFileError);
    assert.match(error.message, pattern);
    if (forbidden) assert.doesNotMatch(error.message, forbidden);
    return true;
  };
}

for (const ext of ["TXT", "md"]) {
  test(`extractText:${ext} 用 Web 标准解码并规整换行、行空白与连续空行`, async () => {
    const bytes = encoder.encode("\ufeff  第一行  \r\n\r\n \r\n\r  第二行  \r  第三行  ");

    const text = await extractText(`script.${ext}`, bytes);

    assert.equal(text, "第一行\n\n第二行\n第三行");
  });
}

test("extractText:空白或过短文本以 EmptyTextError 拒绝", async () => {
  await assert.rejects(extractText("empty.txt", encoder.encode(" \r\n \t \n ")), EmptyTextError);
  await assert.rejects(extractText("short.md", encoder.encode("123456789")), EmptyTextError);

  const tenChars = await extractText("boundary.txt", encoder.encode("1234567890"));
  assert.equal(tenChars, "1234567890");
});

test("extractText:未知后缀和旧 .doc 以安全业务错误拒绝", async () => {
  await assert.rejects(
    extractText("script.xyz", encoder.encode("这是一段足够长的文本")),
    safeUnsupported(/不支持的文件类型/),
  );
  await assert.rejects(
    extractText("legacy.doc", encoder.encode("这是一段足够长的文本")),
    safeUnsupported(/旧版 \.doc 暂不支持/),
  );
});

test("extractText:20MB 正好允许，多 1 byte 在调用富文档端口前拒绝", async () => {
  let calls = 0;
  const extractor: RichFileTextExtractor = {
    async extract() {
      calls += 1;
      return "甲：这是大小边界测试正文。";
    },
  };
  const atLimit = new Uint8Array(MAX_UPLOAD_BYTES);

  const text = await extractText("boundary.docx", atLimit, { richFileTextExtractor: extractor });
  assert.equal(text, "甲：这是大小边界测试正文。");
  assert.equal(calls, 1);

  await assert.rejects(
    extractText("too-large.docx", new Uint8Array(MAX_UPLOAD_BYTES + 1), {
      richFileTextExtractor: extractor,
    }),
    safeUnsupported(/20MB/),
  );
  assert.equal(calls, 1, "超限文件不得进入平台端口");
});

test("upload route:单文件超过 20MB 直接 413，不进入提取或 LLM", async (t) => {
  let extractorCalls = 0;
  let llmCalls = 0;
  const accessToken = "oversized-file-route-token";
  const app = createApp({
    store: new MemoryStore(),
    config: loadConfig({ ACCESS_TOKEN: accessToken }),
    richFileTextExtractor: {
      async extract() {
        extractorCalls += 1;
        return "不应读取的正文";
      },
    },
  });
  t.mock.method(globalThis, "fetch", async () => {
    llmCalls += 1;
    throw new Error("LLM should not be called");
  });
  const form = new FormData();
  form.set(
    "file",
    new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "too-large.docx"),
  );

  const response = await app.request("/api/import-file", {
    method: "POST",
    headers: { authorization: `Bearer ${accessToken}` },
    body: form,
  });

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "文件过大(上限 20MB)" });
  assert.equal(extractorCalls, 0);
  assert.equal(llmCalls, 0);
});

for (const kind of ["docx", "pdf"] as const satisfies readonly RichFileKind[]) {
  test(`extractText:${kind} 委派 kind、同一 bytes 对象和同一 AbortSignal`, async () => {
    const bytes = new Uint8Array([1, 3, 5, 7]);
    const controller = new AbortController();
    let calls = 0;
    const extractor: RichFileTextExtractor = {
      async extract(receivedKind, receivedBytes, options) {
        calls += 1;
        assert.equal(receivedKind, kind);
        assert.strictEqual(receivedBytes, bytes);
        assert.strictEqual(options?.signal, controller.signal);
        return "  甲：第一句。\r\n  乙：第二句。  ";
      },
    };

    const text = await extractText(`SCRIPT.${kind.toUpperCase()}`, bytes, {
      richFileTextExtractor: extractor,
      signal: controller.signal,
    });

    assert.equal(text, "甲：第一句。\n乙：第二句。");
    assert.equal(calls, 1);
  });
}

for (const kind of ["docx", "pdf"] as const) {
  test(`extractText:${kind} 缺少平台端口时安全失败`, async () => {
    await assert.rejects(
      extractText(`script.${kind}`, new Uint8Array([1, 2, 3])),
      safeUnsupported(new RegExp(`当前运行环境暂不支持读取 \\.${kind}`)),
    );
  });

  test(`extractText:${kind} 包装端口原始异常，对外 message 不泄露 SECRET`, async () => {
    const secret = "SECRET_FILE_EXTRACTOR_TOKEN_123";
    const extractor: RichFileTextExtractor = {
      async extract() {
        throw new Error(`upstream failed with ${secret}`);
      },
    };

    await assert.rejects(
      extractText(`script.${kind}`, new Uint8Array([1, 2, 3]), {
        richFileTextExtractor: extractor,
      }),
      safeUnsupported(/解析失败/, /SECRET_FILE_EXTRACTOR_TOKEN_123/),
    );
  });
}

test("extractText:原始超长空白不得通过规整绕过 150000 字门禁", async () => {
  const extractor: RichFileTextExtractor = {
    async extract() {
      return " ".repeat(MAX_UPLOAD_TEXT_CHARS + 1) + "甲：有效正文。";
    },
  };

  await assert.rejects(
    extractText("whitespace-bypass.docx", new Uint8Array([1, 2, 3]), {
      richFileTextExtractor: extractor,
    }),
    safeUnsupported(/文件内容过长.*150000/),
  );
});

test("extractText:富文档端口返回超过 150000 字时在上传服务与 LLM 前安全拒绝", async (t) => {
  let extractorCalls = 0;
  let llmCalls = 0;
  const extractor: RichFileTextExtractor = {
    async extract() {
      extractorCalls += 1;
      return "x".repeat(MAX_UPLOAD_TEXT_CHARS + 1);
    },
  };
  t.mock.method(globalThis, "fetch", async () => {
    llmCalls += 1;
    throw new Error("LLM should not be called");
  });
  const store = new MemoryStore();
  const accessToken = "file-extract-contract-token";
  const app = createApp({
    store,
    config: loadConfig({
      ACCESS_TOKEN: accessToken,
      ANNOTATE_PROVIDER: "openai",
      OPENAI_COMPAT_BASE_URL: "https://file-extract.example.test/v1",
      OPENAI_COMPAT_API_KEY: "unused-test-key",
      ANNOTATE_MODEL: "unused-test-model",
    }),
    richFileTextExtractor: extractor,
  });
  const form = new FormData();
  form.set("file", new File([new Uint8Array([1, 2, 3])], "too-long.docx"));

  const response = await app.request("/api/import-file", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "text/event-stream",
    },
    body: form,
  });
  const body = await response.text();

  assert.equal(response.status, 200);
  assert.equal(extractorCalls, 1);
  assert.equal(llmCalls, 0);
  assert.match(body, /event: error/);
  assert.match(body, /文件内容过长\(.*150000/);
  assert.doesNotMatch(body, /unused-test-key|SECRET|stack/i);
  assert.deepEqual(await store.list("quota:"), []);
  assert.deepEqual(await store.list("article:"), []);
  assert.deepEqual(await store.list("script:"), []);
  assert.deepEqual(await store.list("lib:"), []);
});
