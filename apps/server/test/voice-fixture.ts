import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { createApp, type AppDeps } from "../src/app.ts";
import { PARSER_VERSION } from "../src/core/parser.ts";
import type { LlmResult } from "../src/core/llm-types.ts";
import { createSession, createUser } from "../src/core/users.ts";
import { putJson, type BlobStore } from "../src/storage/types.ts";
import type { ScriptDoc } from "../src/types.ts";
import { MemoryStore } from "./memory-store.ts";

export class MemoryBlobs implements BlobStore {
  readonly data = new Map<string, Uint8Array<ArrayBuffer>>();
  async get(key: string) {
    const bytes = this.data.get(key);
    return bytes ? { bytes: bytes.slice(), contentType: "audio/mpeg" } : null;
  }
  async put(key: string, bytes: Uint8Array, _contentType: string) { this.data.set(key, new Uint8Array(bytes)); }
  async delete(key: string) { this.data.delete(key); }
  async list(prefix: string) { return [...this.data.keys()].filter(k => k.startsWith(prefix)).sort(); }
}

export const pcm = (bytes = new Uint8Array(4800).fill(21)) =>
  new Response(bytes, { headers: { "Content-Type": "audio/pcm" } });

export function reply(...indices: number[]): LlmResult {
  return {
    text: JSON.stringify({ beats: [], lines: indices.map(index => ({ index, voice: "平静作答" + index })) }),
    truncated: false, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
}

export function dialogue(count = 2): ScriptDoc {
  return {
    id: "s4", title: "测试", url: "", source: "public-fetch", description: "",
    fetchedAt: "2026-12-01T00:00:00Z", parserVersion: PARSER_VERSION, contentHash: "hash", maybeTruncated: false,
    roles: [{ name: "甲", roleId: null, colorIndex: 0, lineCount: count }],
    paragraphs: Array.from({ length: count }, (_, index) => ({
      id: "p" + index, type: "dialogue", role: "甲", text: "（停顿）第" + index + "句。", index,
    })),
  };
}

export async function fixture(overrides: Partial<AppDeps> = {}, doc = dialogue()) {
  const store = new MemoryStore();
  const blobs = new MemoryBlobs();
  const config = {
    ...loadConfig({}), accessToken: "reader", ttsConcurrency: 2, ttsDirector: false, ttsVoiceId: "voice",
    breezeApiKey: "main-key", dailyTtsLimit: 1, ttsCandidates: 1,
  };
  const deps = {
    config, blobs, store, ttsFetch: async () => pcm(), resumeStudioJobs: false,
    directorClient: () => ({ complete: async () => reply(0, 1) }),
    ...overrides,
  };
  await putJson(store, "script:" + doc.id, doc);
  const app = createApp(deps);
  const post = (path = "s4/p0", ticket = true) => app.request("/api/tts/" + path, {
    method: "POST", body: "{}", headers: { authorization: "Bearer reader", accept: ticket ? "application/json" : "audio/mpeg" },
  });
  const admin = async () => {
    const user = await createUser(store, { name: "admin", password: "fixture-only", isAdmin: true, dailyLimit: null });
    assert.ok(!("error" in user));
    const token = await createSession(store, user.slug, user);
    return (path = "/s4", method = "GET", body?: unknown) => app.request("/api/admin" + (path.startsWith("!") ? path.slice(1) : "/studio" + path), {
      method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  };
  return { store, blobs, config, app, doc, post, admin };
}

export function delayedAudio() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  return {
    entered: entered.promise, release: release.resolve, count: () => calls,
    fetch: async () => {
      calls++;
      entered.resolve();
      await release.promise;
      return pcm();
    },
  };
}
