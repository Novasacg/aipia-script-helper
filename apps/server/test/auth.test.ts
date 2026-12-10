import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vite-plus/test";
import { loadConfig } from "../src/config.ts";
import { authenticate, createSession, createUser } from "../src/core/users.ts";
import { FsStore } from "../src/storage/fs-store.ts";

test("ADMIN_TOKEN 不再授权,且空配置不回退匿名管理员", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-auth-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir, ADMIN_TOKEN: "legacy-admin-token" });

  assert.equal("adminToken" in config, false);
  assert.equal(await authenticate(store, config, "legacy-admin-token"), null);
  assert.equal(await authenticate(store, config, ""), null);
});

test("管理员账号的既有会话仍可访问管理员身份", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-auth-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir, ACCESS_TOKEN: "shared-token" });
  const user = await createUser(store, {
    name: "admin",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: true,
  });
  assert.ok(!("error" in user));

  const session = await createSession(store, user.slug);
  const identity = await authenticate(store, config, session);
  assert.equal(identity?.slug, user.slug);
  assert.equal(identity?.isAdmin, true);

  const shared = await authenticate(store, config, "shared-token");
  assert.equal(shared?.isAdmin, false);
});
