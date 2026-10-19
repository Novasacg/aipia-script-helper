import assert from "node:assert/strict";
import { test } from "node:test";
import { splitChunks } from "../src/core/script-structure.ts";

test("splitChunks:短行密集文本按行数也切分(避免单块段落过多致输出膨胀)", () => {
  // 1000 个短行 —— 若只按字符切,一块会塞进几百行
  const text = Array.from({ length: 1000 }, (_, i) => `行${i}`).join("\n");
  const chunks = splitChunks(text);
  for (const c of chunks) {
    assert.ok(c.split("\n").length <= 100, "每块行数 ≤100");
    assert.ok(c.length <= 3500, "每块字符 ≤3500");
  }
  assert.ok(chunks.length >= 10, `应切出足够多的块,实际 ${chunks.length}`);
  assert.equal(chunks.join(""), text, "分块不丢内容");
});

test("splitChunks:长行文本按字符切分", () => {
  const text = Array.from({ length: 50 }, (_, i) => "字".repeat(200) + i).join("\n");
  const chunks = splitChunks(text);
  for (const c of chunks) assert.ok(c.length <= 3500, "每块字符 ≤3500");
  assert.equal(chunks.join(""), text, "分块不丢内容");
});

test("splitChunks:单个超长行也按字符硬切且不注入换行", () => {
  const text = "字".repeat(10_000);
  const chunks = splitChunks(text);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((chunk) => chunk.length <= 3500));
  assert.equal(chunks.join(""), text);
  assert.equal(chunks.some((chunk) => chunk.includes("\n")), false);
});

test("splitChunks:短文本不切", () => {
  assert.deepEqual(splitChunks("甲:你好\n乙:在的"), ["甲:你好\n乙:在的"]);
});
