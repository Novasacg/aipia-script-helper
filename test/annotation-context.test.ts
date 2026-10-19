import assert from "node:assert/strict";
import { test } from "node:test";
import { buildAnnotationContext } from "../src/core/annotator.ts";
import type { ScriptDoc } from "../src/types.ts";

function longDoc(): ScriptDoc {
  return {
    id: "long",
    url: "x",
    title: "长本测试",
    description: "",
    source: "upload",
    fetchedAt: "2026-07-10T00:00:00Z",
    parserVersion: 1,
    contentHash: "hash",
    maybeTruncated: false,
    roles: [
      { name: "甲", roleId: null, colorIndex: 0, lineCount: 120 },
      { name: "乙", roleId: null, colorIndex: 1, lineCount: 120 },
    ],
    paragraphs: Array.from({ length: 240 }, (_, index) => ({
      id: `p${index}`,
      index,
      type: "dialogue" as const,
      role: index % 2 ? "乙" : "甲",
      text: index === 0 ? "远端伏笔" : index === 239 ? "终局揭示" : `第${index}行`,
    })),
  };
}

test("标注上下文始终包含完整剧本", () => {
  const context = buildAnnotationContext(longDoc());
  assert.match(context, /远端伏笔/);
  assert.match(context, /#120 甲：第120行/);
  assert.match(context, /终局揭示/);
});
