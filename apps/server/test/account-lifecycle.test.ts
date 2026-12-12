import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { AccountUnavailableError } from "../src/core/account-lifecycle.ts";
import { bookmarkletState, rotateBookmarkletToken } from "../src/core/bookmarklet-token.ts";
import { consumeQuota, getUsedToday, refundQuota } from "../src/core/quota.ts";
import { ingestPage } from "../src/core/script-service.ts";
import { legacySessionKey, sessionKey } from "../src/core/session-key.ts";
import { getSuggestion, reviewSuggestion, submitSuggestion } from "../src/core/tag-suggestions.ts";
import {
  authenticate, authenticateBookmarklet, createSession, createUser, deleteUser, updateUser, verifyLogin,
} from "../src/core/users.ts";
import { resetLoginRateLimitsForTests } from "../src/routes/auth.ts";
import { putJson } from "../src/storage/types.ts";
import { MemoryStore } from "./memory-store.ts";

const config = loadConfig({});
const input = { name: "Alice", password: "secret123", isAdmin: false, dailyLimit: null };

async function account(store: MemoryStore, name = input.name) {
  const user = await createUser(store, { ...input, name });
  assert.ok(!("error" in user));
  return user;
}

for (const [label, patch] of [
  ["改密", { password: "other123" }],
  ["停用再启用", { enabled: false }],
  ["提权", { isAdmin: true }],
] as const) {
  test(`${label}后残留会话和书签均失效，旧快照不能再签发凭据`, async () => {
    const store = new MemoryStore();
    const user = await account(store);
    const snapshot = await verifyLogin(store, input.name, input.password);
    assert.ok(snapshot);
    const session = await createSession(store, user.slug, snapshot);
    const bookmark = await rotateBookmarkletToken(store, user.slug);
    assert.ok(await authenticateBookmarklet(store, config, bookmark.token));
    const old = [...store.data].filter(([key]) => !key.startsWith("user:"));
    const updated = await updateUser(store, user.slug, patch);
    assert.ok(updated && !("error" in updated));
    assert.equal(updated.credentialVersion, 1);
    for (const [key, value] of old) {
      assert.equal(await store.get(key), null);
      await store.put(key, value); // 模拟清理未完成
    }
    if (!updated.enabled) await updateUser(store, user.slug, { enabled: true });
    assert.equal(await authenticate(store, config, session), null);
    assert.equal(await authenticateBookmarklet(store, config, bookmark.token), null);
    await assert.rejects(createSession(store, user.slug, snapshot), AccountUnavailableError);
    await assert.rejects(rotateBookmarkletToken(store, user.slug, Date.now(), 0), AccountUnavailableError);
  });
}

test("登录响应直接带回与会话一致的 slug，兼容账号改名", async () => {
  const store = new MemoryStore();
  const user = await account(store);
  await updateUser(store, user.slug, { name: "Renamed" });
  const app = createApp({ store, config });
  const response = await app.request("/api/login", {
    method: "POST", body: JSON.stringify({ username: "RENAMED", password: input.password }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const { token, slug } = await response.json() as { token: string; slug: string };
  assert.equal(slug, user.slug);
  assert.equal((await authenticate(store, config, token))?.slug, slug);
});

test("验密尚未结束时重置密码，登录请求拒绝签发旧密码会话", async (t) => {
  const store = new MemoryStore();
  const user = await account(store);
  const app = createApp({ store, config });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const derive = crypto.subtle.deriveBits.bind(crypto.subtle);
  const spy = vi.spyOn(crypto.subtle, "deriveBits").mockImplementationOnce(async (...args) => {
    started.resolve();
    await release.promise;
    return derive(...args);
  });
  t.onTestFinished(() => { spy.mockRestore(); });
  const pending = app.request("/api/login", { method: "POST", body: JSON.stringify({ username: user.name, password: input.password }) });
  await started.promise;
  await updateUser(store, user.slug, { password: "new-secret" });
  release.resolve();
  assert.equal((await pending).status, 401);
  assert.deepEqual(await store.list("session:"), []);
});

test("历史明文会话与无版本书签按 0 读取，非法及到期时间拒绝认证", async () => {
  const store = new MemoryStore();
  const { credentialVersion: _version, ...legacy } = await account(store);
  await putJson(store, `user:${legacy.slug}`, legacy);
  const token = "pia-s-" + "a".repeat(48);
  const now = Date.now();
  await putJson(store, legacySessionKey(token), { slug: legacy.slug, expiresAt: new Date(now + 60_000).toISOString() });
  assert.equal((await authenticate(store, config, token))?.slug, legacy.slug);
  assert.equal(await store.get(legacySessionKey(token)), null);
  for (const expiresAt of ["invalid", new Date(now).toISOString()]) {
    await putJson(store, await sessionKey(token), { slug: legacy.slug, expiresAt });
    assert.equal(await authenticate(store, config, token), null);
  }
  const bookmark = await rotateBookmarkletToken(store, legacy.slug, now);
  const key = `bmtoken:${legacy.slug}`;
  const meta = JSON.parse(store.data.get(key)!);
  delete meta.credentialVersion;
  await putJson(store, key, meta);
  assert.ok(await authenticateBookmarklet(store, config, bookmark.token));
  assert.equal((await bookmarkletState(store, legacy.slug, Date.parse(meta.expiresAt))).status, "expired");
  await putJson(store, key, { ...meta, expiresAt: "invalid" });
  assert.equal(await authenticateBookmarklet(store, config, bookmark.token), null);
  const read = vi.spyOn(store, "get");
  for (const bad of ["pia-s-" + "x".repeat(500), "pia-s-" + "/".repeat(48), "pia-s-\ud800"]) {
    assert.equal(await authenticate(store, config, bad), null);
  }
  assert.equal(read.mock.calls.length, 0);
});

test("保留 slug 避让，等价用户名不可新建，索引随改名与删除更新", async () => {
  const store = new MemoryStore();
  for (const reserved of ["__shared__", "__admin__", "__system__"]) {
    assert.notEqual((await account(store, reserved)).slug, reserved);
  }
  const user = await account(store);
  assert.ok("error" in await createUser(store, { ...input, name: "ＡＬＩＣＥ" }));
  const list = vi.spyOn(store, "list");
  assert.equal((await verifyLogin(store, "ａｌｉｃｅ", input.password))?.slug, user.slug);
  assert.equal(list.mock.calls.length, 0);
  await updateUser(store, user.slug, { name: "Renamed" });
  assert.equal(await verifyLogin(store, input.name, input.password), null);
  assert.equal((await verifyLogin(store, "RENAMED", input.password))?.slug, user.slug);
  await deleteUser(store, user.slug);
  assert.notEqual((await account(store, "Renamed")).slug, user.slug);
});

test("历史等价重名只接受原名精确命中，成功、停用与未知用户执行等量哈希", async (t) => {
  const store = new MemoryStore();
  const user = await account(new MemoryStore());
  await putJson(store, "user:a", { ...user, slug: "a" });
  await putJson(store, "user:b", { ...user, slug: "b", name: "Ａlice" });
  await putJson(store, "user:c", { ...user, slug: "c", name: "disabled", enabled: false });
  const spy = vi.spyOn(crypto.subtle, "deriveBits");
  t.onTestFinished(() => { spy.mockRestore(); });
  for (const [name, slug] of [["Alice", "a"], ["Ａlice", "b"], ["alice", undefined], ["disabled", undefined], ["missing", undefined]] as const) {
    spy.mockClear();
    assert.equal((await verifyLogin(store, name, "secret１２３"))?.slug, slug);
    assert.equal(spy.mock.calls.length, 2);
  }
});

test("旧账号与共享口令同 slug 时，登出按会话来源撤销", async () => {
  const store = new MemoryStore();
  const user = await account(store);
  await putJson(store, "user:__shared__", { ...user, slug: "__shared__" });
  const session = await createSession(store, "__shared__");
  const shared = loadConfig({ ACCESS_TOKEN: "shared" });
  const app = createApp({ store, config: shared });
  for (const token of ["shared", session]) {
    const res = await app.request("/api/logout", { method: "POST", headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
  assert.equal(await authenticate(store, shared, session), null);
  assert.ok(await authenticate(store, shared, "shared"));
});

test("登录同步占位限制同账户和同 IP 并发，结束释放，超长用户名返回 400", async (t) => {
  resetLoginRateLimitsForTests();
  t.onTestFinished(resetLoginRateLimitsForTests);
  const store = new MemoryStore();
  const app = createApp({ store, config });
  const login = async (username: string) => app.request("/api/login", { method: "POST", body: JSON.stringify({ username, password: "bad" }) });
  assert.equal((await login("x".repeat(129))).status, 400);
  const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) => login(i % 2 ? "Alice" : "Ａlice")));
  assert.equal(attempts.filter((r) => r.status === 429).length, 7);
  assert.equal((await login("Alice")).status, 401);
  const many = await Promise.all(Array.from({ length: 12 }, (_, i) => login(`other${i}`)));
  assert.equal(many.filter((r) => r.status === 429).length, 4);
  assert.ok(many.every((r) => r.headers.get("cache-control") === "private, no-store"));
});

test("停用时可退原日配额，零用量和删号后不生成退款记录", async () => {
  const store = new MemoryStore();
  const { slug } = await account(store);
  const quota = await consumeQuota(store, slug, "analyze", 2);
  await updateUser(store, slug, { enabled: false });
  assert.equal(await refundQuota(store, slug, "analyze", quota.day), true);
  assert.equal(await getUsedToday(store, slug, "analyze", quota.day), 0);
  assert.equal(await refundQuota(store, slug, "analyze", quota.day), false);
  await deleteUser(store, slug);
  assert.equal(await refundQuota(store, slug, "analyze", quota.day), false);
  assert.deepEqual(await store.list("quota:"), []);
});

test("删号清除待审建议、匿名保留已审结果，阻止迟到的建议和书签写入", async () => {
  const store = new MemoryStore();
  const user = await account(store);
  const value = { era: null, subEra: null, genres: [] };
  for (const id of ["1", "2"]) {
    await ingestPage(store, { id, source: "bookmarklet", fullHtml: '<div class="xj-article"><p>测试正文</p></div>' });
    await submitSuggestion(store, id, user, value, "隐私备注");
  }
  await reviewSuggestion(store, "1", user.slug, "accept", "管理员");
  await deleteUser(store, user.slug);
  const reviewed = await getSuggestion(store, "1", user.slug);
  assert.equal(reviewed?.status, "accepted");
  assert.equal(reviewed?.userName, "已注销用户");
  assert.equal(reviewed?.note, "");
  assert.equal(await getSuggestion(store, "2", user.slug), null);
  await assert.rejects(submitSuggestion(store, "2", user, value, "late"), AccountUnavailableError);
  await assert.rejects(rotateBookmarkletToken(store, user.slug), AccountUnavailableError);
  assert.deepEqual(await store.list("bmtoken-hash:"), []);
});

test("书签轮换写到一半遇到删号，删除等待账号锁并清除正反向索引", async () => {
  const store = new MemoryStore();
  const user = await account(store);
  const hold = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const put = store.put.bind(store);
  vi.spyOn(store, "put").mockImplementation(async (key, value) => {
    if (key.startsWith("bmtoken:")) {
      entered.resolve();
      await hold.promise;
    }
    return put(key, value);
  });
  const rotating = rotateBookmarkletToken(store, user.slug, Date.now(), 0);
  await entered.promise;
  const deleting = deleteUser(store, user.slug);
  hold.resolve();
  const [{ token }] = await Promise.all([rotating, deleting]);
  assert.equal(await authenticateBookmarklet(store, config, token), null);
  assert.deepEqual(await store.list("bmtoken:"), []);
  assert.deepEqual(await store.list("bmtoken-hash:"), []);
});
