import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { StreamArrayParser } from "../src/core/stream-json.ts";

const collect = () => {
  const objects: unknown[] = [];
  const parser = new StreamArrayParser((o) => objects.push(o));
  return { parser, objects };
};

test("整段一次喂入:解析所有对象", () => {
  const { parser, objects } = collect();
  parser.feed('{"annotations":[{"index":1,"a":"x"},{"index":2,"a":"y"}]}');
  assert.deepEqual(objects, [
    { index: 1, a: "x" },
    { index: 2, a: "y" },
  ]);
});

test("逐字符喂入:对象闭合即回调", () => {
  const { parser, objects } = collect();
  const text = '{"annotations":[{"index":1,"a":"第一"},{"index":2,"a":"第二"}]}';
  let firstAt = -1;
  for (let i = 0; i < text.length; i++) {
    parser.feed(text[i]);
    if (objects.length === 1 && firstAt < 0) firstAt = i;
  }
  assert.equal(objects.length, 2);
  // 第一个对象应在其 } 闭合时立刻产出,而不是等到整段结束
  assert.ok(firstAt < text.length - 5, `第一条产出过晚:${firstAt}/${text.length}`);
});

test("字符串值里的花括号/引号/转义不干扰解析", () => {
  const { parser, objects } = collect();
  parser.feed('{"annotations":[{"index":1,"t":"他说:\\"管{它}呢\\",然后[走了]"},');
  parser.feed('{"index":2,"t":"换\\n行"}]}');
  assert.equal(objects.length, 2);
  assert.equal((objects[0] as { t: string }).t, '他说:"管{它}呢",然后[走了]');
});

test("截断的尾部对象不产出、不报错", () => {
  const { parser, objects } = collect();
  parser.feed('{"annotations":[{"index":1,"a":"完整"},{"index":2,"a":"被截');
  assert.equal(objects.length, 1);
});

test("数组前的思考前缀文本被忽略", () => {
  const { parser, objects } = collect();
  parser.feed('{"annotations": ');
  parser.feed('[ {"index": 7, "a": "x"} ]}');
  assert.equal(objects.length, 1);
  assert.equal((objects[0] as { index: number }).index, 7);
});
