import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import {
  consumeQuota,
  getUsedToday,
  refundQuota,
} from "../src/core/quota.ts";
import type { KVStore } from "../src/storage/types.ts";

class DelayedMemoryStore implements KVStore {
  readonly data = new Map<string, string>();
  failNextGet = false;

  constructor() {
    this.data.set("user:alice", JSON.stringify({ slug: "alice", enabled: true }));
  }

  async get(key: string): Promise<string | null> {
    await delay(2);
    if (this.failNextGet) {
      this.failNextGet = false;
      throw new Error("injected get failure");
    }
    return this.data.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    await delay(2);
    this.data.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.data.keys()].filter((key) => key.startsWith(prefix));
  }
}

test("配额:并发扣减不会突破上限或丢失计数", async () => {
  const store = new DelayedMemoryStore();

  const results = await Promise.all(
    Array.from({ length: 20 }, () => consumeQuota(store, "alice", "analyze", 5)),
  );

  assert.equal(results.filter((result) => result.ok).length, 5);
  assert.deepEqual(
    results.filter((result) => result.ok).map((result) => result.used),
    [1, 2, 3, 4, 5],
  );
  assert.ok(results.filter((result) => result.ok).every((result) => result.charged));
  assert.ok(results.filter((result) => !result.ok).every((result) => !result.charged));
  assert.equal(await getUsedToday(store, "alice", "analyze"), 5);
  assert.ok(results.every((result) => typeof result.day === "string" && result.day.length === 10));
});

test("配额:不限量调用不标记扣费，条件退款不得回减旧记录", async () => {
  const store = new DelayedMemoryStore();
  const charged = await consumeQuota(store, "alice", "annotate", 3);
  assert.equal(charged.charged, true);
  assert.equal(await getUsedToday(store, "alice", "annotate", charged.day), 1);

  const unlimited = await consumeQuota(store, "alice", "annotate", 0);
  assert.deepEqual(unlimited, {
    ok: true,
    charged: false,
    used: 0,
    limit: 0,
    day: charged.day,
  });
  if (unlimited.charged) {
    await refundQuota(store, "alice", "annotate", unlimited.day);
  }

  assert.equal(await getUsedToday(store, "alice", "annotate", charged.day), 1);
});

test("配额:并发扣减和退款保持净计数", async () => {
  const store = new DelayedMemoryStore();
  const days: string[] = [];
  for (let index = 0; index < 10; index += 1) {
    const result = await consumeQuota(store, "alice", "annotate", 20);
    assert.equal(result.ok, true);
    days.push(result.day);
  }

  await Promise.all([
    ...Array.from({ length: 5 }, () => consumeQuota(store, "alice", "annotate", 20)),
    ...Array.from({ length: 5 }, (_, i) => refundQuota(store, "alice", "annotate", days[i])),
  ]);

  assert.equal(await getUsedToday(store, "alice", "annotate"), 10);
});

test("配额:退款必须退到消费当日,不因跨日 todayStr 变化而退错", async () => {
  const store = new DelayedMemoryStore();
  const consumed = await consumeQuota(store, "alice", "analyze", 3);
  assert.equal(consumed.ok, true);
  assert.equal(await getUsedToday(store, "alice", "analyze", consumed.day), 1);

  // 模拟任务跨过 UTC 日界后失败:退到消费日,而非"现在"的今天。
  await refundQuota(store, "alice", "analyze", consumed.day);
  assert.equal(await getUsedToday(store, "alice", "analyze", consumed.day), 0);

  // 若错误地退到另一天,消费日应仍为 1——这里确认 day 参数生效。
  const again = await consumeQuota(store, "alice", "analyze", 3);
  assert.equal(again.ok, true);
  await refundQuota(store, "alice", "analyze", "1999-01-01");
  assert.equal(await getUsedToday(store, "alice", "analyze", again.day), 1);
});

test("配额:临界区内存储异常后仍会释放后续请求", async () => {
  const store = new DelayedMemoryStore();
  store.failNextGet = true;

  await assert.rejects(
    consumeQuota(store, "alice", "upload", 2),
    /injected get failure/,
  );

  const result = await Promise.race([
    consumeQuota(store, "alice", "upload", 2),
    delay(250).then(() => {
      throw new Error("quota lock was not released");
    }),
  ]);

  assert.equal(result.ok, true);
  assert.equal(result.used, 1);
  assert.equal(result.limit, 2);
  assert.equal(typeof result.day, "string");
});
