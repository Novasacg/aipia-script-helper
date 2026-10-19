import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import {
  annotationLockHeld,
  withAnnotationKeyLock,
} from "../src/core/annotation-lock.ts";

test("标注锁:同 key 串行,不同 key 可并行", async () => {
  const log: string[] = [];

  const a = withAnnotationKeyLock("ann:1", async () => {
    log.push("a-start");
    await delay(30);
    log.push("a-end");
    return 1;
  });
  const a2 = withAnnotationKeyLock("ann:1", async () => {
    log.push("a2-start");
    await delay(5);
    log.push("a2-end");
    return 2;
  });
  const b = withAnnotationKeyLock("ann:2", async () => {
    log.push("b-start");
    await delay(5);
    log.push("b-end");
    return 3;
  });

  assert.deepEqual(await Promise.all([a, a2, b]), [1, 2, 3]);
  // a 必须先于 a2; b 可与 a 重叠(b-start 在 a-end 前)
  const aStart = log.indexOf("a-start");
  const aEnd = log.indexOf("a-end");
  const a2Start = log.indexOf("a2-start");
  const bStart = log.indexOf("b-start");
  assert.ok(aStart < aEnd && aEnd <= a2Start, `同 key 串行: ${log.join(",")}`);
  assert.ok(bStart < aEnd, `不同 key 应并行: ${log.join(",")}`);
  assert.equal(annotationLockHeld("ann:1"), false);
  assert.equal(annotationLockHeld("ann:2"), false);
});

test("标注锁:临界区抛错仍释放后续", async () => {
  await assert.rejects(
    withAnnotationKeyLock("ann:err", async () => {
      throw new Error("boom");
    }),
    /boom/,
  );

  const result = await Promise.race([
    withAnnotationKeyLock("ann:err", async () => "ok"),
    delay(200).then(() => {
      throw new Error("lock not released");
    }),
  ]);
  assert.equal(result, "ok");
  assert.equal(annotationLockHeld("ann:err"), false);
});

test("标注锁:断连的排队者立即出队且不执行临界区", async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const order: string[] = [];
  const key = "ann:abort-waiter";

  const first = withAnnotationKeyLock(key, async () => {
    order.push("first-start");
    firstStarted();
    await firstGate;
    order.push("first-end");
  });
  await started;

  const controller = new AbortController();
  let cancelledRan = false;
  const cancelled = withAnnotationKeyLock(key, async () => {
    cancelledRan = true;
  }, controller.signal);
  const third = withAnnotationKeyLock(key, async () => {
    order.push("third");
  });

  const reason = new Error("annotation waiter disconnected");
  controller.abort(reason);
  await assert.rejects(
    Promise.race([
      cancelled,
      delay(100).then(() => {
        throw new Error("cancelled waiter did not leave promptly");
      }),
    ]),
    (error: unknown) => error === reason,
  );
  assert.equal(cancelledRan, false);
  assert.deepEqual(order, ["first-start"], "后来者不得越过仍持锁的请求");

  releaseFirst();
  await Promise.all([first, third]);
  assert.deepEqual(order, ["first-start", "first-end", "third"]);
  assert.equal(annotationLockHeld(key), false);
});
