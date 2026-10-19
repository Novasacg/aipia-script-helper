import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { clientIp, recordAction } from "../src/http/audit.ts";
import type { AppEnv } from "../src/http/context.ts";
import { getJson, type KVStore } from "../src/storage/types.ts";
import type { AuditEvent } from "../src/core/audit.ts";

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

test("HTTP audit 取 X-Forwarded-For 最后一跳，再回落 X-Real-IP", async () => {
  const app = new Hono();
  app.get("/", (c) => c.json({ ip: clientIp(c) }));

  const forwarded = await app.request("/", {
    headers: {
      "x-forwarded-for": "198.51.100.7, 203.0.113.9, 10.0.0.8",
      "x-real-ip": "192.0.2.1",
    },
  });
  assert.deepEqual(await forwarded.json(), { ip: "10.0.0.8" });

  const real = await app.request("/", { headers: { "x-real-ip": " 192.0.2.2 " } });
  assert.deepEqual(await real.json(), { ip: "192.0.2.2" });
  assert.deepEqual(await (await app.request("/")).json(), { ip: "" });
});

test("HTTP audit 仅适配 Context，字段保持且写入失败不阻断主流程", async () => {
  const store = new MemoryStore();
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("identity", {
      slug: "__shared__",
      name: "共享口令",
      isAdmin: false,
      dailyLimit: null,
      analysisLimit: null,
      uploadLimit: null,
    });
    return next();
  });
  app.get("/", async (c) => {
    await recordAction(store, c, "upload", "测试本(s1)");
    return c.json({ ok: true });
  });

  const response = await app.request("/", { headers: { "x-forwarded-for": "198.51.100.7, 10.0.0.9" } });
  assert.equal(response.status, 200);
  const keys = await store.list("audit:");
  assert.equal(keys.length, 1);
  const event = await getJson<AuditEvent>(store, keys[0]);
  assert.ok(event);
  assert.deepEqual({
    slug: event.slug,
    name: event.name,
    action: event.action,
    target: event.target,
    ip: event.ip,
    region: event.region,
  }, {
    slug: "__shared__",
    name: "共享口令",
    action: "upload",
    target: "测试本(s1)",
    ip: "10.0.0.9",
    region: "本地/内网",
  });

  class FailingAuditStore extends MemoryStore {
    override async put(key: string, value: string): Promise<void> {
      if (key.startsWith("audit:")) throw new Error("模拟审计写入失败");
      await super.put(key, value);
    }
  }
  const failingStore = new FailingAuditStore();
  const failureApp = new Hono<AppEnv>();
  failureApp.use("*", async (c, next) => {
    c.set("identity", {
      slug: "__shared__",
      name: "共享口令",
      isAdmin: false,
      dailyLimit: null,
      analysisLimit: null,
      uploadLimit: null,
    });
    return next();
  });
  failureApp.get("/", async (c) => {
    await recordAction(failingStore, c, "upload");
    return c.json({ ok: true });
  });
  assert.equal((await failureApp.request("/", { headers: { "x-real-ip": "127.0.0.1" } })).status, 200);
});
