import { Hono } from "hono";
import {
  bookmarkletState,
  revokeBookmarkletToken,
  rotateBookmarkletToken,
  SHARED_SLUG,
} from "../core/bookmarklet-token.ts";
import { getUsedToday } from "../core/quota.ts";
import {
  getSettings,
  isBookmarkletImportOn,
  resolveTaskConfig,
} from "../core/settings.ts";
import type { AppDeps, AppEnv } from "../http/context.ts";

/** 当前身份、今日用量与前端需要的开关。 */
export function meRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;

  app.get("/", async (c) => {
    const identity = c.get("identity");
    const [settings, used, bookmarklet] = await Promise.all([
      getSettings(store),
      getUsedToday(store, identity.slug, "annotate"),
      bookmarkletState(store, identity.slug),
    ]);
    const effective = resolveTaskConfig(config, settings, "annotate");
    const limit = identity.isAdmin ? 0 : (identity.dailyLimit ?? effective.dailyAnnotateLimit);
    return c.json({
      name: identity.name,
      isAdmin: identity.isAdmin,
      used,
      limit,
      bookmarkletImportEnabled: isBookmarkletImportOn(settings),
      bookmarklet,
    });
  });

  // 书签凭据：明文只在 rotate 响应里出现一次；不用 401/403,避免前端误判为登录失效。
  app.post("/bookmarklet-token/rotate", async (c) => {
    const identity = c.get("identity");
    if (identity.slug === SHARED_SLUG) {
      return c.json({ error: "共享口令登录不支持书签导入，请使用个人账号", code: "shared_identity_unsupported" }, 409);
    }
    if (!isBookmarkletImportOn(await getSettings(store))) {
      return c.json({ error: "书签导入已关闭", code: "bookmarklet_disabled" }, 409);
    }
    const { token, expiresAt } = await rotateBookmarkletToken(store, identity.slug);
    c.header("cache-control", "no-store");
    return c.json({ token, expiresAt, bookmarklet: { status: "active", expiresAt } });
  });

  app.delete("/bookmarklet-token", async (c) => {
    const identity = c.get("identity");
    if (identity.slug === SHARED_SLUG) {
      return c.json({ error: "共享口令登录不支持书签导入", code: "shared_identity_unsupported" }, 409);
    }
    await revokeBookmarkletToken(store, identity.slug);
    return c.json({ ok: true, bookmarklet: await bookmarkletState(store, identity.slug) });
  });

  return app;
}
