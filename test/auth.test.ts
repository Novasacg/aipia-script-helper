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
  getOrCreateBookmarkletSession,
} from "../src/core/users.ts";
import {
  clearFailure,
  lockedSeconds,
  recordFailure,
  resetLoginRateLimitsForTests,
} from "../src/routes/auth.ts";
import { FsStore } from "../src/storage/fs-store.ts";

class PausingSessionReadStore extends FsStore {
  private armedSessionKey = "";
  private paused = false;
  private releaseRead!: () => void;
  private markSessionRead!: () => void;
  private markRefRead!: () => void;
  readonly sessionReadStarted = new Promise<void>((resolve) => {
    this.markSessionRead = resolve;
  });
  readonly bookmarkletRefRead = new Promise<void>((resolve) => {
    this.markRefRead = resolve;
  });
  private readonly readGate = new Promise<void>((resolve) => {
    this.releaseRead = resolve;
  });

  arm(sessionToken: string): void {
    this.armedSessionKey = `session:${sessionToken}`;
  }

  release(): void {
    this.releaseRead();
  }

  override async get(key: string): Promise<string | null> {
    const value = await super.get(key);
    if (this.armedSessionKey && key.startsWith("bookmarklet-session-ref:")) this.markRefRead();
    if (!this.paused && key === this.armedSessionKey) {
      this.paused = true;
      this.markSessionRead();
      await this.readGate;
    }
    return value;
  }
}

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

test("书签凭据不能作为主会话,且随主会话注销失效", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, {
    name: "bookmarklet-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: true,
  });
  assert.ok(!("error" in user));

  const session = await createSession(store, user.slug);
  const bookmarklet = await getOrCreateBookmarkletSession(store, session);
  assert.match(bookmarklet, /^pia-b-[a-f0-9]+$/);
  assert.equal(await getOrCreateBookmarkletSession(store, session), bookmarklet);
  assert.equal(await authenticate(store, config, bookmarklet), null);
  assert.equal((await authenticateBookmarklet(store, config, bookmarklet))?.slug, user.slug);

  await deleteSession(store, session);
  assert.equal(await authenticateBookmarklet(store, config, bookmarklet), null);
});

test("/me 签发与 logout 并发时不留孤儿书签凭据", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-session-race-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new PausingSessionReadStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, {
    name: "session-race-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: true,
  });
  assert.ok(!("error" in user));
  const session = await createSession(store, user.slug);
  store.arm(session);

  const issuing = getOrCreateBookmarkletSession(store, session, user.slug);
  await store.sessionReadStarted;
  const loggingOut = deleteSession(store, session);
  // 旧实现的 logout 会越过签发锁读取反向索引；新实现会在锁外等待。
  await Promise.race([
    store.bookmarkletRefRead,
    new Promise<void>((resolve) => setTimeout(resolve, 50)),
  ]);
  store.release();

  const [bookmarklet] = await Promise.all([issuing, loggingOut]);
  assert.match(bookmarklet, /^pia-b-[a-f0-9]+$/);
  assert.equal(await authenticateBookmarklet(store, config, bookmarklet), null);
  assert.deepEqual(await store.list("bookmarklet-session:"), []);
  assert.deepEqual(await store.list("bookmarklet-session-ref:"), []);
});

test("共享 ACCESS_TOKEN 退出不撤销全局书签，且 pia-s- 前缀不误判", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-shared-logout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const sharedToken = "pia-s-shared-access-token";
  const config = loadConfig({ DATA_DIR: dir, ACCESS_TOKEN: sharedToken });
  const app = createApp({ store, config });
  const headers = { authorization: `Bearer ${sharedToken}` };

  const first = await app.request("/api/me", { headers });
  const second = await app.request("/api/me", { headers });
  const firstToken = String((await first.json() as { bookmarkletToken?: unknown }).bookmarkletToken ?? "");
  const secondToken = String((await second.json() as { bookmarkletToken?: unknown }).bookmarkletToken ?? "");
  assert.match(firstToken, /^pia-b-[a-f0-9]+$/);
  assert.equal(secondToken, firstToken, "共享 parent 应复用同一受限凭据");

  const logout = await app.request("/api/logout", { method: "POST", headers });
  assert.equal(logout.status, 200);
  assert.equal((await authenticateBookmarklet(store, config, firstToken))?.slug, "__shared__");
  const afterLogout = await app.request("/api/me", { headers });
  assert.equal(
    String((await afterLogout.json() as { bookmarkletToken?: unknown }).bookmarkletToken ?? ""),
    firstToken,
  );
});

test("logout 先完成时后到的书签签发必须拒绝", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-logout-first-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const user = await createUser(store, {
    name: "logout-first-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: true,
  });
  assert.ok(!("error" in user));
  const session = await createSession(store, user.slug);

  await deleteSession(store, session);
  await assert.rejects(
    getOrCreateBookmarkletSession(store, session, user.slug),
    /主会话已失效/,
  );
  assert.deepEqual(await store.list("bookmarklet-session:"), []);
  assert.deepEqual(await store.list("bookmarklet-session-ref:"), []);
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
  const secondSession = await createSession(store, user.slug);
  const danglingRefSession = await createSession(store, user.slug);
  const firstBookmarklet = await getOrCreateBookmarkletSession(store, firstSession);
  const secondBookmarklet = await getOrCreateBookmarkletSession(store, secondSession);
  await store.put("bookmarklet-session:pia-b-orphan", JSON.stringify({
    parentToken: "missing-parent",
    slug: user.slug,
    createdAt: "2026-08-16T00:00:00.000Z",
    expiresAt: "2027-08-16T00:00:00.000Z",
  }));
  await store.put(
    `bookmarklet-session-ref:${await sha256Hex(danglingRefSession)}`,
    JSON.stringify({ token: "pia-b-missing" }),
  );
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
  assert.equal(await store.get("bookmarklet-session:pia-b-orphan"), null);
  assert.deepEqual(await store.list("bookmarklet-session-ref:"), []);
  assert.equal(await authenticate(store, config, firstSession), null);
  assert.equal(await authenticateBookmarklet(store, config, firstBookmarklet), null);
  assert.equal(await authenticateBookmarklet(store, config, secondBookmarklet), null);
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

  const me = await app.request("/api/me", {
    headers: { authorization: `Bearer ${session}` },
  });
  assert.equal(me.status, 200);
  const meBody = await me.json() as { bookmarkletToken?: unknown };
  const bookmarklet = String(meBody.bookmarkletToken ?? "");
  assert.match(bookmarklet, /^pia-b-[a-f0-9]+$/);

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

test("书签凭据无法写入时不影响前台登录", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  class FailingBookmarkletStore extends FsStore {
    override async put(key: string, value: string): Promise<void> {
      if (key.startsWith("bookmarklet-session:")) throw new Error("模拟书签凭据存储不可写");
      await super.put(key, value);
    }
  }
  const store = new FailingBookmarkletStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, {
    name: "bookmarklet-fallback-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: false,
  });
  assert.ok(!("error" in user));
  const session = await createSession(store, user.slug);

  const response = await createApp({ store, config }).request("/api/me", {
    headers: { authorization: `Bearer ${session}` },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as { bookmarkletImportEnabled?: unknown; bookmarkletToken?: unknown };
  assert.equal(body.bookmarkletImportEnabled, true);
  assert.equal(body.bookmarkletToken, null);
  assert.deepEqual(await store.list("bookmarklet-session:"), []);
  assert.deepEqual(await store.list("bookmarklet-session-ref:"), []);
});

test("书签反向索引写入失败时不留孤儿凭据", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-bookmarklet-ref-fail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  class FailingBookmarkletRefStore extends FsStore {
    override async put(key: string, value: string): Promise<void> {
      if (key.startsWith("bookmarklet-session-ref:")) throw new Error("模拟反向索引存储不可写");
      await super.put(key, value);
    }
  }
  const store = new FailingBookmarkletRefStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, {
    name: "bookmarklet-ref-failure-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: false,
  });
  assert.ok(!("error" in user));
  const session = await createSession(store, user.slug);

  const response = await createApp({ store, config }).request("/api/me", {
    headers: { authorization: `Bearer ${session}` },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { bookmarkletToken?: unknown }).bookmarkletToken, null);
  assert.deepEqual(await store.list("bookmarklet-session:"), []);
  assert.deepEqual(await store.list("bookmarklet-session-ref:"), []);
});

test("子凭据清理失败也必须先使主会话失效，重试可收敛", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-logout-cleanup-fail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  class FailingChildDeleteOnceStore extends FsStore {
    private armed = false;
    arm(): void {
      this.armed = true;
    }
    override async delete(key: string): Promise<void> {
      if (this.armed && key.startsWith("bookmarklet-session:")) {
        this.armed = false;
        throw new Error("模拟子凭据删除失败");
      }
      await super.delete(key);
    }
  }
  const store = new FailingChildDeleteOnceStore(dir);
  const config = loadConfig({ DATA_DIR: dir });
  const user = await createUser(store, {
    name: "logout-cleanup-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: true,
  });
  assert.ok(!("error" in user));
  const session = await createSession(store, user.slug);
  const bookmarklet = await getOrCreateBookmarkletSession(store, session, user.slug);
  store.arm();

  await assert.rejects(deleteSession(store, session), /模拟子凭据删除失败/);
  assert.equal(await store.get(`session:${session}`), null, "子项失败不得阻止主会话注销");
  assert.equal(await authenticateBookmarklet(store, config, bookmarklet), null);
  assert.deepEqual(await store.list("bookmarklet-session:"), []);
  assert.deepEqual(await store.list("bookmarklet-session-ref:"), []);
});

test("注销会清理指向缺失子文档的悬空反向索引", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pia-dangling-bookmarklet-ref-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FsStore(dir);
  const user = await createUser(store, {
    name: "dangling-ref-user",
    password: "secure-password",
    dailyLimit: null,
    isAdmin: true,
  });
  assert.ok(!("error" in user));
  const session = await createSession(store, user.slug);
  await store.put(
    `bookmarklet-session-ref:${await sha256Hex(session)}`,
    JSON.stringify({ token: "pia-b-missing" }),
  );

  await deleteSession(store, session);
  assert.equal(await store.get(`session:${session}`), null);
  assert.deepEqual(await store.list("bookmarklet-session-ref:"), []);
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
