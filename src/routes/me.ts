import { Hono } from "hono";
import { getUsedToday } from "../core/quota.ts";
import {
  getSettings,
  isBookmarkletImportOn,
  resolveTaskConfig,
} from "../core/settings.ts";
import { getOrCreateBookmarkletSession } from "../core/users.ts";
import { bearerToken } from "../http/auth-token.ts";
import type { AppDeps, AppEnv } from "../http/context.ts";

/** 当前身份、今日用量与前端需要的开关。 */
export function meRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;

  app.get("/", async (c) => {
    const identity = c.get("identity");
    const [settings, used] = await Promise.all([
      getSettings(store),
      getUsedToday(store, identity.slug, "annotate"),
    ]);
    const effective = resolveTaskConfig(config, settings, "annotate");
    const limit = identity.isAdmin ? 0 : (identity.dailyLimit ?? effective.dailyAnnotateLimit);
    const bookmarkletImportEnabled = isBookmarkletImportOn(settings);
    let bookmarkletToken: string | null = null;
    if (bookmarkletImportEnabled) {
      try {
        bookmarkletToken = await getOrCreateBookmarkletSession(
          store,
          bearerToken(c.req.header("authorization")),
          identity.slug,
        );
      } catch {
        // 可选书签凭据无法持久化时，不影响阅读器使用。
        bookmarkletToken = null;
      }
    }
    return c.json({
      name: identity.name,
      isAdmin: identity.isAdmin,
      used,
      limit,
      bookmarkletImportEnabled,
      bookmarkletToken,
    });
  });

  return app;
}
