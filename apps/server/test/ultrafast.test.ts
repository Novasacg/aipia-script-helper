import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vite-plus/test";
import { loadConfig } from "../src/config.ts";
import { FsStore } from "../src/storage/fs-store.ts";
import { getAdminSettingsView, resolvePresetProbeConfig, upsertAdminPreset, upsertAdminProvider } from "../src/core/admin-settings.ts";
import { probeModel } from "../src/core/llm-probe.ts";

for (const format of ["chat", "responses"] as const) {
  test(`Ultrafast 按模型保存并发送到 ${format} 中转`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "pia-tier-"));
    t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
    t.onTestFinished(() => { vi.unstubAllGlobals(); });
    const store = new FsStore(dir);
    const base = loadConfig({});
    const providerId = await upsertAdminProvider(store, {
      name: "测试中转", provider: "openai", openaiFormat: format,
      baseUrl: "https://relay.example/v1", apiKey: "fixture",
    });
    const model = { providerId, model: "codex/gpt-6.2-astra" };
    const id = await upsertAdminPreset(store, model);
    const other = await upsertAdminPreset(store, model);
    const sent: Array<string | undefined> = [];
    let report: string | undefined = "default";
    vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
      assert.ok(typeof init.body === "string");
      sent.push(JSON.parse(init.body).service_tier);
      const payload = format === "chat"
        ? { service_tier: report, choices: [{delta: { content: '{"ok":true}' }, finish_reason: "stop"}] }
        : { type: "response.completed", response: { status: "completed", service_tier: report, output_text: '{"ok":true}' } };
      return new Response(`data: ${JSON.stringify(payload)}\n\n`, {headers: {"content-type":"text/event-stream"}});
    });
    const probe = async (preset: string) => {
      const resolved = await resolvePresetProbeConfig(new FsStore(dir), base, {id: preset});
      assert.ok(resolved.ok);
      const result = await probeModel(resolved.config);
      assert.ok(result.ok, result.message);
      return result.message;
    };
    await probe(id);
    await upsertAdminPreset(store, { ...model, id, codexUltrafast: true });
    await upsertAdminPreset(store, { ...model, id, name: "重命名" });
    const view = await getAdminSettingsView(store, base);
    assert.equal(view.presets.find(p => p.id === id)?.codexUltrafast, true);
    assert.match(await probe(id), /中转返回 default/);
    report = undefined;
    assert.match(await probe(id), /中转未报告服务档位/);
    await probe(other);
    await upsertAdminPreset(store, { ...model, id, codexUltrafast: false });
    await probe(id);
    assert.deepEqual(sent, [undefined, "ultrafast", "ultrafast", undefined, undefined]);
    await assert.rejects(upsertAdminPreset(store, { providerId, model: "deepseek-chat", codexUltrafast: true }), /GPT \/ Codex/);
  });
}
