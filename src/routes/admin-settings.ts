import { Hono } from "hono";
import type { AppDeps } from "../http/context.ts";
import {
  AdminSettingsInputError,
  deleteAdminPreset,
  deleteAdminProvider,
  getAdminSettingsView,
  patchAdminAssignments,
  patchGlobalSettings,
  resolvePresetProbeConfig,
  resolveProviderProbeInput,
  setAdminDefaultPreset,
  upsertAdminPreset,
  upsertAdminProvider,
} from "../core/admin-settings.ts";
import { probeModel, probeProvider } from "../core/llm-probe.ts";

const inputError = (error: unknown): string | null =>
  error instanceof AdminSettingsInputError ? error.message : null;

/** 管理后台的全局参数、供应商、模型与任务路由。 */
export function adminSettingsRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { store, config } = deps;

  app.get("/settings", async (c) => c.json(await getAdminSettingsView(store, config)));

  app.put("/settings", async (c) => {
    try {
      await patchGlobalSettings(store, await c.req.json().catch(() => ({})));
      return c.json({ ok: true });
    } catch (error) {
      const message = inputError(error);
      if (message) return c.json({ error: message }, 400);
      throw error;
    }
  });

  app.post("/providers", async (c) => {
    try {
      const id = await upsertAdminProvider(store, await c.req.json().catch(() => ({})));
      return c.json({ ok: true, id });
    } catch (error) {
      const message = inputError(error);
      if (message) return c.json({ error: message }, 400);
      throw error;
    }
  });

  app.delete("/providers/:id", async (c) => {
    await deleteAdminProvider(store, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/provider-probe", async (c) => {
    const input = await resolveProviderProbeInput(store, await c.req.json().catch(() => ({})));
    return c.json(await probeProvider(input));
  });

  app.post("/preset-probe", async (c) => {
    const resolved = await resolvePresetProbeConfig(store, config, await c.req.json().catch(() => ({})));
    if (!resolved.ok) return c.json({ ok: false, message: resolved.message }, resolved.status);
    return c.json(await probeModel(resolved.config, { signal: c.req.raw.signal }));
  });

  app.post("/presets", async (c) => {
    try {
      const id = await upsertAdminPreset(store, await c.req.json().catch(() => ({})));
      return c.json({ ok: true, id });
    } catch (error) {
      const message = inputError(error);
      if (message) return c.json({ error: message }, 400);
      throw error;
    }
  });

  app.delete("/presets/:id", async (c) => {
    await deleteAdminPreset(store, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.put("/default-preset", async (c) => {
    await setAdminDefaultPreset(store, await c.req.json().catch(() => ({})));
    return c.json({ ok: true });
  });

  app.put("/assignments", async (c) => {
    await patchAdminAssignments(store, await c.req.json().catch(() => ({})));
    return c.json({ ok: true });
  });

  return app;
}
