import { Hono } from "hono";
import {
  bookmarkletState,
  revokeBookmarkletToken,
  rotateBookmarkletToken,
  SHARED_SLUG,
} from "../core/bookmarklet-token.ts";
import { loadOnboardingDemo } from "../core/onboarding-demo.ts";
import { completeOnboarding, getOnboardingState } from "../core/onboarding.ts";
import { getUsedToday } from "../core/quota.ts";
import {
  getSettings,
  isBookmarkletImportOn,
  resolveTaskConfig,
  resolveTtsConfig,
} from "../core/settings.ts";
import { ttsEnabled } from "../core/tts.ts";
import type { AppDeps, AppEnv } from "../http/context.ts";

/** 当前身份、今日用量与前端需要的开关。 */
export function meRoutes(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { store, config } = deps;

  app.get("/", async (c) => {
    const identity = c.get("identity");
    const [settings, used, analyzeUsed, uploadUsed, ttsUsed, bookmarklet, onboarding] = await Promise.all([
      getSettings(store),
      getUsedToday(store, identity.slug, "annotate"),
      getUsedToday(store, identity.slug, "analyze"),
      getUsedToday(store, identity.slug, "upload"),
      getUsedToday(store, identity.slug, "tts"),
      bookmarkletState(store, identity.slug),
      getOnboardingState(store, identity.slug),
    ]);
    const effective = resolveTaskConfig(config, settings, "annotate");
    const ttsConfig = resolveTtsConfig(config, settings);
    const limit = identity.isAdmin ? 0 : (identity.dailyLimit ?? effective.dailyAnnotateLimit);
    const analyzeLimit = identity.isAdmin ? 0 : (identity.analysisLimit ?? effective.dailyAnalysisLimit);
    const uploadLimit = identity.isAdmin ? 0 : (identity.uploadLimit ?? effective.dailyUploadLimit);
    const ttsLimit = identity.isAdmin ? 0 : ttsConfig.dailyTtsLimit;
    return c.json({
      onboarding,
      slug: identity.slug,
      name: identity.name,
      isAdmin: identity.isAdmin,
      used,
      limit,
      quotas: {
        annotate: { used, limit },
        analyze: { used: analyzeUsed, limit: analyzeLimit },
        upload: { used: uploadUsed, limit: uploadLimit },
        tts: { used: ttsUsed, limit: ttsLimit },
      },
      bookmarkletImportEnabled: isBookmarkletImportOn(settings),
      bookmarklet,
      tts: ttsEnabled(ttsConfig),
    });
  });

  app.get("/onboarding-demo", async (c) => c.json(await loadOnboardingDemo(store, config.onboardingDemoScriptId)));

  app.post("/onboarding", async (c) => {
    const raw = await c.req.text();
    let body;
    try {
      body = raw === "" ? {} : JSON.parse(raw);
    } catch {
      body = null;
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        (body.action !== undefined && body.action !== "complete" && body.action !== "skip")) {
      return c.json({ error: "无效的引导状态参数" }, 400);
    }
    const onboarding = await completeOnboarding(store, c.get("identity").slug, body.action);
    return c.json({ ok: true, onboarding });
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
