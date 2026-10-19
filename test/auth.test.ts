import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { sha256Hex } from "../src/core/hash.ts";
import { recordLogin } from "../src/core/audit.ts";
import {
  authenticate,
  authenticateBookmarklet,
  createSession,
  createUser,
  deleteSession,
  deleteUser,
  updateUser,
} from "../src/core/users.ts";
import { purgeLegacyBookmarkletSessions, rotateBookmarkletToken } from "../src/core/bookmarklet-token.ts";
import {
  clearFailure,
  lockedSeconds,
  recordFailure,
  resetLoginRateLimitsForTests,
} from "../src/routes/auth.ts";
import { FsStore } from "../src/storage/fs-store.ts";


test("ADMIN_TOKEN 不再授权,且空配置不回退匿名管理员", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir, ADMIN_TOKEN: "legacy-admin-token" });

  assert.equal("adminToken" in config, false);
  assert.equal(await authenticate(store, config, "legacy-admin-token"), null);
  assert.equal(await authenticate(store, config, ""), null);
});

test("管理员账号的既有会话仍可访问管理员身份", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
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

test("不能删除或取消最后一个启用中的管理员", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const { updateUser, deleteUser } = await import("../src/core/users.ts");
  const admin = await createUser(store, {
    name: "only-admin",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: true,
  });
  assert.ok(!("error" in admin));

  const demote = await updateUser(store, admin.slug, { isAdmin: false });
  assert.ok(demote && "error" in demote);

  const disable = await updateUser(store, admin.slug, { enabled: false });
  assert.ok(disable && "error" in disable);

  const removed = await deleteUser(store, admin.slug);
  assert.ok(removed && "error" in removed);

  const second = await createUser(store, {
    name: "second-admin",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: true,
  });
  assert.ok(!("error" in second));
  const okDelete = await deleteUser(store, second.slug);
  assert.ok(okDelete && !("error" in okDelete));
});

test("删除账号级联清理会话、书架、配额、安全与审计数据", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-delete-user-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, {
    name: "erasable-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: false,
  });
  assert.ok(!("error" in user));
  const firstSession = await createSession(store, user.slug);
  await createSession(store, user.slug);
  const { token: firstBookmarklet } = await rotateBookmarkletToken(store, user.slug);
  await store.put(`lib:${user.slug}:shared-script`, JSON.stringify({ id: "shared-script" }));
  await store.put(`quota:${user.slug}:annotate:2026-08-15`, JSON.stringify({ used: 2 }));
  await store.put(`quota:${user.slug}:upload:2026-08-16`, JSON.stringify({ used: 1 }));
  await store.put(`seclogin:${user.slug}`, JSON.stringify({ slug: user.slug, name: user.name, regions: {} }));
  await store.put("audit:target", JSON.stringify({ slug: user.slug, name: user.name }));
  await store.put("audit:other", JSON.stringify({ slug: "other", name: "其他人" }));
  await store.put("script:shared-script", JSON.stringify({ id: "shared-script", contentHash: "shared" }));

  const removed = await deleteUser(store, user.slug);
  assert.ok(removed && !("error" in removed));
  assert.deepEqual(await store.list(`lib:${user.slug}:`), []);
  assert.deepEqual(await store.list(`quota:${user.slug}:`), []);
  assert.equal(await store.get(`seclogin:${user.slug}`), null);
  assert.equal(await store.get("audit:target"), null);
  assert.notEqual(await store.get("audit:other"), null);
  assert.deepEqual([...await store.list("bmtoken:"), ...await store.list("bmtoken-hash:")], []);
  assert.deepEqual(await store.list("session:"), []);
  assert.equal(await authenticate(store, config, firstSession), null);
  assert.equal(await authenticateBookmarklet(store, config, firstBookmarklet), null);
  assert.notEqual(await store.get("script:shared-script"), null, "全局剧本缓存不属于单个账号");

  const recreated = await createUser(store, {
    name: "erasable-user",
    password: "new-secure-password",
    dailyLimit: null,
    isAdmin: false,
  });
  assert.ok(!("error" in recreated));
  assert.notEqual(recreated.slug, user.slug, "已删除 slug 不得复用，避免旧请求污染新账号");
  assert.deepEqual(await store.list(`lib:${recreated.slug}:`), []);
  assert.deepEqual(await store.list(`quota:${recreated.slug}:`), []);
});

test("删号期间尚在查询地理位置的旧登录不得回写新数据", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-delete-race-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let geoStarted!: () => void;
  let releaseGeo!: () => void;
  const started = new Promise<void>((resolve) => {
    geoStarted = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    releaseGeo = resolve;
  });
  class BlockingGeoStore extends FsStore {
    override async get(key: string): Promise<string | null> {
      if (key === "geo:203.0.113.10") {
        geoStarted();
        await blocked;
        return JSON.stringify({ region: "测试地区", regionKey: "test/region" });
      }
      return super.get(key);
    }
  }
  const store = new BlockingGeoStore(dir);
  const user = await createUser(store, {
    name: "login-race-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: false,
  });
  assert.ok(!("error" in user));

  const lateLogin = recordLogin(store, user, "203.0.113.10");
  await started;
  const removed = await deleteUser(store, user.slug);
  assert.ok(removed && !("error" in removed));
  const recreated = await createUser(store, {
    name: "login-race-user",
    password: "different-password",
    dailyLimit: null,
    isAdmin: false,
  });
  assert.ok(!("error" in recreated));
  assert.notEqual(recreated.slug, user.slug);

  releaseGeo();
  await assert.rejects(lateLogin, /账号已被删除/);
  assert.equal(await store.get(`seclogin:${user.slug}`), null);
  assert.deepEqual(await store.list("audit:"), []);
});

test("书签导入路由只接受受限凭据与精确来源", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, {
    name: "bookmarklet-route-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: false,
  });
  assert.ok(!("error" in user));
  const session = await createSession(store, user.slug);
  const app = createApp({ store, config });

  const rotated = await app.request("/api/me/bookmarklet-token/rotate", {
    method: "POST",
    headers: { authorization: `Bearer ${session}` },
  });
  assert.equal(rotated.status, 200);
  const bookmarklet = String((await rotated.json() as { token?: unknown }).token ?? "");
  assert.match(bookmarklet, /^pia-b-[a-f0-9]{48}$/);

  const scopedAsBearer = await app.request("/api/me", {
    headers: { authorization: `Bearer ${bookmarklet}` },
  });
  assert.equal(scopedAsBearer.status, 401);

  const importBody = {
    token: bookmarklet,
    url: "https://www.aipiaxi.com/article-detail/123",
    html: "<html><body>测试</body></html>",
  };
  const lookalikeOrigin = await app.request("/api/import", {
    method: "POST",
    headers: { origin: "https://fakeaipiaxi.com", "content-type": "application/json" },
    body: JSON.stringify(importBody),
  });
  assert.equal(lookalikeOrigin.status, 403);

  const lookalikeUrl = await app.request("/api/import", {
    method: "POST",
    headers: { origin: "https://www.aipiaxi.com", "content-type": "application/json" },
    body: JSON.stringify({ ...importBody, url: "https://fakeaipiaxi.com/article-detail/123" }),
  });
  assert.equal(lookalikeUrl.status, 400);

  const mainSessionCredential = await app.request("/api/import", {
    method: "POST",
    headers: { origin: "https://www.aipiaxi.com", "content-type": "application/json" },
    body: JSON.stringify({ ...importBody, token: session }),
  });
  assert.equal(mainSessionCredential.status, 401);
});

test("登录限速:同账号连错后锁定,成功后清零", async (t) => {
  resetLoginRateLimitsForTests();
  t.after(() => resetLoginRateLimitsForTests());

  const dir = await mkdtemp(join(tmpdir(), "pia-auth-"));
  // 审计是 best-effort 异步写入,可能与清理并发
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const store = new FsStore(dir);
  // 登录成功会异步记录审计并查询 IP 归属地;预置缓存,测试不访问外网(ip-api.com)。
  await store.put("geo:203.0.113.10", JSON.stringify({ region: "测试地区", regionKey: "test/region" }));
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, {
    name: "rate-limit-user",
    password: "correct-password",
    dailyLimit: null,
    isAdmin: false,
  });
  assert.ok(!("error" in user));
  const app = createApp({ store, config });

  const tryLogin = (password: string, ip = "203.0.113.10") =>
    app.request("/api/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": ip,
      },
      body: JSON.stringify({ username: "rate-limit-user", password }),
    });

  for (let i = 0; i < 8; i += 1) {
    const res = await tryLogin("wrong");
    assert.equal(res.status, 401, `第 ${i + 1} 次失败应为 401`);
  }
  const locked = await tryLogin("wrong");
  assert.equal(locked.status, 429);
  const lockedBody = await locked.json() as { error?: string };
  assert.match(String(lockedBody.error), /尝试次数过多/);

  // 正确密码在锁定期内也不放行
  const stillLocked = await tryLogin("correct-password");
  assert.equal(stillLocked.status, 429);

  // 清掉进程内限速后可登录
  resetLoginRateLimitsForTests();
  const ok = await tryLogin("correct-password");
  assert.equal(ok.status, 200);
  const okBody = await ok.json() as { token?: string };
  assert.ok(okBody.token);
});

test("登录限速:IP 维度独立计数", () => {
  resetLoginRateLimitsForTests();
  const map = new Map();
  const now = Date.now();
  for (let i = 0; i < 19; i += 1) recordFailure(map, "1.2.3.4", 20, now);
  assert.equal(lockedSeconds(map.get("1.2.3.4"), now), 0);
  recordFailure(map, "1.2.3.4", 20, now);
  assert.ok(lockedSeconds(map.get("1.2.3.4"), now) > 0);
  // 另一 IP 不受影响
  assert.equal(lockedSeconds(map.get("9.9.9.9"), now), 0);
  // clearFailure 可单独清某一桶
  clearFailure(map, "1.2.3.4");
  assert.equal(lockedSeconds(map.get("1.2.3.4"), now), 0);
});

test("书签凭据 v2:/api/me 只给状态;rotate 一次性返回明文并作废旧凭据;DELETE 吊销", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-bm-v2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, { name: "bm-v2-user", password: "secure-password", dailyLimit: null, isAdmin: false });
  assert.ok(!("error" in user));
  const session = await createSession(store, user.slug);
  const app = createApp({ store, config });
  const auth = { authorization: `Bearer ${session}` };
  const me = async () => (await (await app.request("/api/me", { headers: auth })).json()) as Record<string, any>;

  const before = await me();
  assert.equal("bookmarkletToken" in before, false, "/api/me 不再返回明文");
  assert.deepEqual(before.bookmarklet, { status: "none", expiresAt: null });

  const first = await (await app.request("/api/me/bookmarklet-token/rotate", { method: "POST", headers: auth })).json() as { token: string; expiresAt: string };
  const ttl = new Date(first.expiresAt).getTime() - Date.now();
  assert.ok(ttl > 89 * 86400_000 && ttl <= 90 * 86400_000, "90 天有效");
  assert.equal((await me()).bookmarklet.status, "active");
  assert.equal((await authenticateBookmarklet(store, config, first.token))?.slug, user.slug);
  // 只存哈希：数据目录里找不到明文
  const keys = [...await store.list("bmtoken:"), ...await store.list("bmtoken-hash:")];
  assert.equal(keys.length, 2);
  for (const key of keys) {
    assert.equal(key.includes(first.token), false);
    assert.equal(String(await store.get(key)).includes(first.token), false);
  }

  const second = await (await app.request("/api/me/bookmarklet-token/rotate", { method: "POST", headers: auth })).json() as { token: string };
  assert.notEqual(second.token, first.token);
  assert.equal(await authenticateBookmarklet(store, config, first.token), null, "重新生成后旧书签立即失效");
  assert.equal((await authenticateBookmarklet(store, config, second.token))?.slug, user.slug);
  assert.equal(await authenticate(store, config, second.token), null, "书签凭据不能当主会话");

  // 注销主会话不影响书签(独立凭据);改密/停用会吊销
  const imported = () => app.request("/api/import", {
    method: "POST",
    headers: { origin: "https://www.aipiaxi.com", "content-type": "application/json" },
    body: JSON.stringify({ token: first.token, url: "https://www.aipiaxi.com/article-detail/1", html: "<html></html>" }),
  });
  const invalid = await imported();
  assert.equal(invalid.status, 401);
  assert.equal((await invalid.json() as { code?: string }).code, "bookmarklet_token_invalid");

  const revoked = await app.request("/api/me/bookmarklet-token", { method: "DELETE", headers: auth });
  assert.equal(revoked.status, 200);
  assert.equal(await authenticateBookmarklet(store, config, second.token), null);
  assert.equal((await me()).bookmarklet.status, "none");

  const third = await rotateBookmarkletToken(store, user.slug);
  await updateUser(store, user.slug, { password: "another-password" });
  assert.equal(await authenticateBookmarklet(store, config, third.token), null, "改密后书签失效");
});

test("书签凭据 v2:过期状态;共享口令 rotate 返回 409", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-bm-v2-shared-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir, ACCESS_TOKEN: "shared-secret-token" });
  const app = createApp({ store, config });
  const shared = { authorization: "Bearer shared-secret-token" };
  const me = await (await app.request("/api/me", { headers: shared })).json() as { bookmarklet: unknown };
  assert.deepEqual(me.bookmarklet, { status: "unsupported", expiresAt: null });
  const rotate = await app.request("/api/me/bookmarklet-token/rotate", { method: "POST", headers: shared });
  assert.equal(rotate.status, 409);
  assert.equal((await rotate.json() as { code: string }).code, "shared_identity_unsupported");

  const user = await createUser(store, { name: "bm-expire", password: "secure-password", dailyLimit: null, isAdmin: false });
  assert.ok(!("error" in user));
  const old = await rotateBookmarkletToken(store, user.slug, Date.now() - 91 * 86400_000);
  assert.equal(await authenticateBookmarklet(store, config, old.token), null);
  const session = await createSession(store, user.slug);
  const view = await (await app.request("/api/me", { headers: { authorization: `Bearer ${session}` } })).json() as { bookmarklet: { status: string; expiresAt: string } };
  assert.equal(view.bookmarklet.status, "expired");
  assert.equal(view.bookmarklet.expiresAt, old.expiresAt);
});

test("书签凭据 v2 迁移：旧明文凭据全部删除，归属账号提示「旧书签已失效」,重新生成后清除提示", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-bm-v2-legacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, { name: "bm-legacy", password: "secure-password", dailyLimit: null, isAdmin: false });
  assert.ok(!("error" in user));
  const session = await createSession(store, user.slug);
  await store.put("bookmarklet-session:pia-b-aaaa", JSON.stringify({ parentToken: session, createdAt: "x", expiresAt: "2099-01-01T00:00:00.000Z" }));
  await store.put("bookmarklet-session:pia-b-bbbb", JSON.stringify({ parentToken: "shared", slug: "__shared__", createdAt: "x", expiresAt: "2099-01-01T00:00:00.000Z" }));
  await store.put(`bookmarklet-session-ref:${await sha256Hex(session)}`, JSON.stringify({ token: "pia-b-aaaa" }));
  assert.deepEqual(await purgeLegacyBookmarkletSessions(store), { removed: 2, flagged: 1 });
  assert.deepEqual([...await store.list("bookmarklet-session:"), ...await store.list("bookmarklet-session-ref:")], []);
  assert.deepEqual(await purgeLegacyBookmarkletSessions(store), { removed: 0, flagged: 0 }, "幂等");
  assert.equal(await authenticateBookmarklet(store, config, "pia-b-aaaa"), null);
  const app = createApp({ store, config });
  const auth = { authorization: `Bearer ${session}` };
  const me = async () => ((await (await app.request("/api/me", { headers: auth })).json()) as { bookmarklet: Record<string, unknown> }).bookmarklet;
  assert.deepEqual(await me(), { status: "none", expiresAt: null, legacyRevoked: true });
  await app.request("/api/me/bookmarklet-token/rotate", { method: "POST", headers: auth });
  assert.equal((await me()).legacyRevoked, undefined);
});
