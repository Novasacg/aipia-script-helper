import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeAnnotationItem } from "../src/core/annotation-output.ts";
import type { AnnotationItem } from "../src/types.ts";

const item = (performance: string): AnnotationItem => ({
  performance, scene: "他停在门边。", subtext: "我想留住你。",
});

test("标注格式：统一混合引号、标签、Markdown、空白和句末标点", () => {
  const input = {
    performance: "- **表演指导：**同样逐字咬准，'桎梏'两字放慢加力",
    scene: '景：他背对着她立在门边,\n  不肯回头.',
    subtext: '1. 心：我怕你把「再见」当成永别...',
  };
  const output = normalizeAnnotationItem(input);
  assert.deepEqual(output, {
    performance: "同样逐字咬准，“桎梏”两字放慢加力。",
    scene: "他背对着她立在门边，不肯回头。",
    subtext: "我怕你把“再见”当成永别……",
  });
  assert.deepEqual(normalizeAnnotationItem(output!), output, "再次处理不能继续改变文字");
  assert.equal(input.scene, '景：他背对着她立在门边,\n  不肯回头.', "不修改源对象");
});

test("标注引用：外双内单、相邻引用、英文撇号和数字符号互不干扰", () => {
  const cases = [
    ['咬重「他说『别走』」', '咬重“他说‘别走’”。'],
    ["'小心翼翼''越沉越深'轻咬重", '“小心翼翼”“越沉越深”轻咬重。'],
    ['轻读“他说\'don\'t\'”，别抢拍。', '轻读“他说‘don\'t’”，别抢拍。'],
    ['读出 actors\' breath，在 00:34 停 0.5 秒。', '读出 actors\' breath，在 00:34 停 0.5 秒。'],
    ['念准 6\'2" 和 1,000，再读“3”。', '念准 6\'2" 和 1,000，再读“3”。'],
    ['追问“为什么？”', '追问“为什么？”'],
    ['咬重“别 过 来”，字间停顿', '咬重“别 过 来”，字间停顿。'],
    ['轻声读出“Mr.”', '轻声读出“Mr.”'],
    ['先放轻声，再念“U.S.”', '先放轻声，再念“U.S.”'],
    ['轻读James’眼神里的恳求', '轻读James’眼神里的恳求。'],
    ['Hello.', 'Hello.'],
    ['【演】：压低声音', '压低声音。'],
  ];
  for (const [input, expected] of cases) {
    const output = normalizeAnnotationItem(item(input));
    assert.equal(output?.performance, expected, input);
    assert.deepEqual(normalizeAnnotationItem(output!), output);
  }
});

test("标注校验：空字段、占位、半个引文和超长内容不能冒充完成", () => {
  for (const text of [" ", "演：", "……", "暂无。", "N/A", "（无）", "“暂无”", "【N/A。】", "压低“回来", "回头”再说", "缓".repeat(65)]) {
    assert.equal(normalizeAnnotationItem(item(text)), null, text);
  }
  assert.equal(normalizeAnnotationItem({ ...item("放轻声音。"), subtext: " \n " }), null);
  const long = "先把声音压下来让对方听清，" + "不要把后面的真实原因丢掉".repeat(6);
  assert.equal(normalizeAnnotationItem(item(long)), null, "不得在前面的逗号处截断后伪装成功");
  assert.equal(normalizeAnnotationItem(item("缓".repeat(63) + "。"))?.performance.length, 64);
  assert.equal(normalizeAnnotationItem(item("缓".repeat(63)))?.performance.length, 64);
  assert.equal(normalizeAnnotationItem(item("缓".repeat(64))), null, "补标点也必须遵守最终长度上限");
  assert.equal(normalizeAnnotationItem(item("𠮷".repeat(63) + "。"))?.performance, "𠮷".repeat(63) + "。", "按字符而非 UTF-16 单元计长");
});
