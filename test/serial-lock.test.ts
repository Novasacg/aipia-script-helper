import assert from "node:assert/strict";
import test from "node:test";
import { ScopedSerialLock, SerialLock } from "../src/core/serial-lock.ts";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

test("SerialLock:同 key 串行、不同 key 并行，结束后清理", async () => {
  const lock = new SerialLock<string>();
  const gate = deferred();
  const order: string[] = [];

  const first = lock.run("a", async () => {
    order.push("a1-start");
    await gate.promise;
    order.push("a1-end");
  });
  const second = lock.run("a", async () => {
    order.push("a2");
  });
  const parallel = lock.run("b", async () => {
    order.push("b");
  });

  await parallel;
  assert.deepEqual(order, ["a1-start", "b"]);
  assert.equal(lock.has("a"), true);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["a1-start", "b", "a1-end", "a2"]);
  assert.equal(lock.idle, true);
});

test("SerialLock:排队者 abort 立即拒绝，但后到任务不越过持锁者", async () => {
  const lock = new SerialLock<string>();
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const order: string[] = [];
  let cancelledOperationRan = false;

  const first = lock.run("same", async () => {
    order.push("A-start");
    firstStarted.resolve();
    await releaseFirst.promise;
    order.push("A-end");
  });
  await firstStarted.promise;

  const controller = new AbortController();
  const cancelled = lock.run(
    "same",
    async () => {
      cancelledOperationRan = true;
      order.push("B");
    },
    { signal: controller.signal },
  );
  let cancelledSettled = false;
  let cancelledError: unknown;
  const observedCancellation = cancelled.then(
    () => {
      cancelledSettled = true;
    },
    (error: unknown) => {
      cancelledSettled = true;
      cancelledError = error;
    },
  );
  const third = lock.run("same", async () => {
    order.push("C");
  });

  controller.abort(new Error("B queue cancelled"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cancelledSettled, true, "B 不应继续等待 A 释放");
  assert.match(String(cancelledError), /B queue cancelled/);
  assert.equal(cancelledOperationRan, false);
  assert.deepEqual(order, ["A-start"], "C 不得越过仍在运行的 A");
  assert.equal(lock.has("same"), true);

  releaseFirst.resolve();
  await Promise.all([first, observedCancellation, third]);
  assert.deepEqual(order, ["A-start", "A-end", "C"]);
  assert.equal(lock.idle, true);

  await lock.run("same", async () => {
    order.push("reused");
  });
  assert.deepEqual(order, ["A-start", "A-end", "C", "reused"]);
  assert.equal(lock.idle, true);
});

test("SerialLock:已 abort 的 signal 不执行 operation，且 key 可继续使用", async () => {
  const lock = new SerialLock<string>();
  const controller = new AbortController();
  controller.abort(new Error("already cancelled"));
  let operationRan = false;

  await assert.rejects(
    lock.run(
      "same",
      async () => {
        operationRan = true;
      },
      { signal: controller.signal },
    ),
    /already cancelled/,
  );
  await Promise.resolve();
  assert.equal(operationRan, false);
  assert.equal(lock.idle, true);

  await lock.run("same", async () => {
    operationRan = true;
  });
  assert.equal(operationRan, true);
  assert.equal(lock.idle, true);
});

test("ScopedSerialLock:异常会释放且不同 scope 互不阻塞", async () => {
  const lock = new ScopedSerialLock<object, string>();
  const left = {};
  const right = {};
  const gate = deferred();
  const running = lock.run(left, "write", async () => {
    await gate.promise;
    throw new Error("boom");
  });

  await lock.run(right, "write", async () => {});
  assert.equal(lock.has(left, "write"), true);
  assert.equal(lock.has(right, "write"), false);
  gate.resolve();
  await assert.rejects(running, /boom/);
  assert.equal(lock.has(left, "write"), false);

  await lock.run(left, "write", async () => {});
  assert.equal(lock.has(left, "write"), false);
});
