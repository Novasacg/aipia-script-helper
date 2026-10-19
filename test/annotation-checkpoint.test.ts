import assert from "node:assert/strict";
import { test } from "node:test";
import { AnnotationCheckpointSchedule } from "../src/core/annotator.ts";

test("标注 checkpoint:1000 条快速输出的全量落盘不超过 15 次", () => {
  let now = 0;
  const schedule = new AnnotationCheckpointSchedule(() => now);
  let writes = 0;

  for (let produced = 1; produced <= 1_000; produced += 1) {
    if (!schedule.shouldSave(produced)) continue;
    writes += 1;
    schedule.markSaved(produced);
  }

  assert.ok(writes <= 15, `自适应 checkpoint 写入过多: ${writes}`);
  assert.ok(writes < Math.floor(1_000 / 12), "必须显著低于旧版每 12 条写一次");
  assert.ok(schedule.savedItems < 1_000, "尾部不满一批时应留给 final/失败收尾");

  // 路由在 abort/异常收尾时会强制保存这一批，因此可恢复边界是最新已产出条目。
  writes += 1;
  schedule.markSaved(1_000);
  assert.equal(schedule.savedItems, 1_000);
  assert.ok(writes <= 16, `含中断 partial 收尾仍应受控: ${writes}`);
});

test("标注 checkpoint:慢速输出按可控时钟在 30 秒边界落盘", () => {
  let now = 10_000;
  const schedule = new AnnotationCheckpointSchedule(() => now);

  assert.equal(schedule.shouldSave(1), false);
  now += 29_999;
  assert.equal(schedule.shouldSave(2), false);
  now += 1;
  assert.equal(schedule.shouldSave(3), true);
  schedule.markSaved(3);

  now += 29_999;
  assert.equal(schedule.shouldSave(4), false);
  now += 1;
  assert.equal(schedule.shouldSave(4), true);
});
