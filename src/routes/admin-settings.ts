import { Hono, type Context } from "hono";
import type { AppDeps } from "../http/context.ts";
import { recordAction } from "../http/audit.ts";
import {
  AdminSettingsInputError,
  deleteAdminPreset,
  deleteAdminProvider,
  getAdminSettingsView,
  patchAdminAssignments,
  patchGlobalSettings,
  patchTtsSettings,
  resolvePresetProbeConfig,
  resolveProviderProbeInput,
  resolveTtsProbeConfig,
  setAdminDefaultPreset,
  upsertAdminPreset,
  upsertAdminProvider,
} from "../core/admin-settings.ts";
import { probeModel, probeProvider } from "../core/llm-probe.ts";
import { getSettings, LLM_TASKS, TASK_LABELS } from "../core/settings.ts";
import { fetchVoiceSample, listBreezeVoicesCached, synthesizeSpeech, TTS_PREVIEW_REQUEST, TtsUpstreamError } from "../core/tts.ts";

const inputError = (error: unknown): string | null =>
  error instanceof AdminSettingsInputError ? error.message : null;

type JsonBody = Record<string, unknown>;

/** 管理后台的全局参数、供应商、模型与任务路由。 */
export function adminSettingsRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { store, config } = deps;
  // 配置变更进操作日志:只写改了什么,绝不写 API Key 本身
  const audit = (c: Context, target: string) => recordAction(store, c, "change-settings", target);
  const presetLabel = async (id: unknown) => {
    if (!id) return "跟随默认";
    const preset = (await getSettings(store)).presets.find((item) => item.id === String(id));
    return preset ? preset.name : String(id);
  };

  app.get("/settings", async (c) => c.json(await getAdminSettingsView(store, config)));

  app.put("/settings", async (c) => {
    try {
      const body: JsonBody = await c.req.json().catch(() => ({}));
      await patchGlobalSettings(store, body);
      await audit(c, `站点设置:${Object.keys(body).slice(0, 12).join(",") || "无变更"}`);
      return c.json({ ok: true });
    } catch (error) {
      const message = inputError(error);
      if (message) return c.json({ error: message }, 400);
      throw error;
    }
  });

  app.post("/providers", async (c) => {
    try {
      const body: JsonBody = await c.req.json().catch(() => ({}));
      const before = await getSettings(store);
      const id = await upsertAdminProvider(store, body);
      const isNew = !before.providers.some((provider) => provider.id === id);
      const keyChanged = String(body.apiKey ?? "").trim() !== "";
      await audit(c, `供应商 ${String(body.name ?? "").trim()}:${isNew ? "新增" : "修改"}${keyChanged && !isNew ? "(更换 API Key)" : ""}`);
      return c.json({ ok: true, id });
    } catch (error) {
      const message = inputError(error);
      if (message) return c.json({ error: message }, 400);
      throw error;
    }
  });

  app.delete("/providers/:id", async (c) => {
    const id = c.req.param("id");
    const name = (await getSettings(store)).providers.find((provider) => provider.id === id)?.name ?? id;
    await deleteAdminProvider(store, id);
    await audit(c, `删除供应商 ${name}(连同其下模型)`);
    return c.json({ ok: true });
  });

  app.post("/provider-probe", async (c) => {
    const input = await resolveProviderProbeInput(store, await c.req.json().catch(() => ({})));
    return c.json(await probeProvider(input));
  });

  app.post("/preset-probe", async (c) => {
    const resolved = await resolvePresetProbeConfig(store, config, await c.req.json().catch(() => ({})));
    if (!resolved.ok) return c.json({ ok: false, error: resolved.message, message: resolved.message }, resolved.status);
    return c.json(await probeModel(resolved.config, { signal: c.req.raw.signal }));
  });

  app.post("/presets", async (c) => {
    try {
      const body: JsonBody = await c.req.json().catch(() => ({}));
      const before = await getSettings(store);
      const id = await upsertAdminPreset(store, body);
      const isNew = !before.presets.some((preset) => preset.id === id);
      await audit(c, `模型 ${await presetLabel(id)}:${isNew ? "新增" : "修改"}(${String(body.model ?? "").trim()})`);
      return c.json({ ok: true, id });
    } catch (error) {
      const message = inputError(error);
      if (message) return c.json({ error: message }, 400);
      throw error;
    }
  });

  app.delete("/presets/:id", async (c) => {
    const id = c.req.param("id");
    const name = await presetLabel(id);
    await deleteAdminPreset(store, id);
    await audit(c, `删除模型 ${name}`);
    return c.json({ ok: true });
  });

  app.put("/default-preset", async (c) => {
    const body: JsonBody = await c.req.json().catch(() => ({}));
    await setAdminDefaultPreset(store, body);
    await audit(c, `默认模型 → ${body.id ? await presetLabel(body.id) : "服务器默认(.env)"}`);
    return c.json({ ok: true });
  });

  app.put("/assignments", async (c) => {
    const body: JsonBody = await c.req.json().catch(() => ({}));
    await patchAdminAssignments(store, body);
    const changes: string[] = [];
    for (const task of LLM_TASKS) {
      if (task in body) changes.push(`${TASK_LABELS[task]} → ${await presetLabel(body[task])}`);
    }
    await audit(c, `任务分配:${changes.join(";") || "无变更"}`);
    return c.json({ ok: true });
  });

  // 示范朗读(Breeze TTS 2):密钥只进不出,视图里只有打码后的样子
  app.put("/tts", async (c) => {
    try {
      const changes = await patchTtsSettings(store, await c.req.json().catch(() => ({})));
      await audit(c, `示范朗读:${changes.join(";") || "无变更"}`);
      return c.json({ ok: true });
    } catch (error) {
      const message = inputError(error);
      if (message) return c.json({ error: message }, 400);
      throw error;
    }
  });

  // 默认读缓存(同一个 Key、7 天内);refresh: true 才重新翻页拉全
  app.post("/tts-voices", async (c) => {
    const body: JsonBody = await c.req.json().catch(() => ({}));
    const resolved = await resolveTtsProbeConfig(store, config, body, { needVoice: false });
    if (!resolved.ok) return c.json({ ok: false, message: resolved.message });
    try {
      const list = await listBreezeVoicesCached(store, resolved.config.breezeApiKey, { refresh: body.refresh === true, fetchImpl: deps.ttsFetch });
      return c.json({ ok: true, ...list });
    } catch (error) {
      if (error instanceof TtsUpstreamError) return c.json({ ok: false, message: error.message });
      throw error;
    }
  });

  // 声音库自带的样音:免费,地址只取缓存列表里的,不收前端传的 URL
  app.post("/tts-sample", async (c) => {
    const resolved = await resolveTtsProbeConfig(store, config, await c.req.json().catch(() => ({})), { needVoice: true });
    if (!resolved.ok) return c.json({ error: resolved.message }, 400);
    try {
      const { breezeApiKey, ttsVoiceId, ttsVoiceLibrary } = resolved.config;
      const knownUrl = ttsVoiceLibrary.find((voice) => voice.voiceId === ttsVoiceId)?.previewUrl ?? null;
      const audio = await fetchVoiceSample(store, breezeApiKey, ttsVoiceId, deps.ttsFetch, knownUrl);
      if (!audio) return c.json({ error: "这个声音没有官方样音", code: "no_sample" }, 404);
      return c.body(audio.bytes, 200, { "content-type": audio.contentType, "cache-control": "no-store" });
    } catch (error) {
      if (error instanceof TtsUpstreamError) return c.json({ error: error.message, code: "tts_upstream" }, 502);
      throw error;
    }
  });

  // 试听会真的合成一句(约 4 个额度),只有管理员能点,不计配额
  app.on("POST", ["/tts-preview", "/tts/preview"], async (c) => {
    const resolved = await resolveTtsProbeConfig(store, config, await c.req.json().catch(() => ({})), { needVoice: true });
    if (!resolved.ok) return c.json({ error: resolved.message }, 400);
    try {
      const audio = await synthesizeSpeech(resolved.config, TTS_PREVIEW_REQUEST, deps.ttsFetch);
      return c.body(audio.bytes, 200, { "content-type": audio.contentType, "cache-control": "no-store" });
    } catch (error) {
      if (error instanceof TtsUpstreamError) return c.json({ error: error.message, code: "tts_upstream" }, 502);
      throw error;
    }
  });

  return app;
}
