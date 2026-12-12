import {
  activeLlmKey,
  type AppConfig,
  type LlmProvider,
  type OpenAICompatFormat,
} from "../config.ts";
import { normalizeProviderUrl } from "./provider-url.ts";
import { limitResponseBody, redactSecrets } from "./llm-transport.ts";
import { createLlmClient } from "./llm.ts";
import { geminiAuthHeaders, withLightReasoning } from "./llm-compat.ts";

/** 测试一个供应商凭据 + 拉取它支持的模型列表(管理后台「测试连接 / 拉取模型」共用) */
export interface ProbeInput {
  provider: LlmProvider;
  baseUrl: string;
  apiKey: string;
  openaiFormat?: OpenAICompatFormat;
}

export interface ProbeResult {
  ok: boolean;
  /** 给管理员看的一句话结果 */
  message: string;
  /** 拉取到的可用模型 ID;失败时为空 */
  models: string[];
  latencyMs?: number;
}

const PROBE_TIMEOUT_MS = 15_000;

/**
 * 把供应商 baseUrl 规范成 /models 地址。
 * - openai 兼容:baseUrl 已含 /v1,直接拼 /models。
 * - anthropic:baseUrl 是根地址(SDK 自己补 /v1/messages),这里补 /v1/models;容错用户多填了 /v1。
 */
export function modelsEndpoint(provider: LlmProvider, baseUrl: string, openaiFormat?: OpenAICompatFormat): string {
  const { baseUrl: base } = normalizeProviderUrl(provider, openaiFormat ?? "chat", baseUrl);
  if (provider === "anthropic") {
    const root = base.replace(/\/v1$/, "");
    // Anthropic 的 /v1/models 默认每页 20 且游标分页;一次取满 1000 避免漏掉模型
    return `${root}/v1/models?limit=1000`;
  }
  return `${base}/models`;
}

/** OpenAI / Anthropic 的 /models 返回 { data: [{ id }] };Gemini 返回 { models: [{ name }] }。 */
function parseModels(json: unknown): string[] {
  const list = json as { data?: unknown; models?: unknown };
  const data = list.data ?? list.models;
  if (!Array.isArray(data)) return [];
  const ids = data
    .map((m) => {
      if (!m || typeof m !== "object") return "";
      const item = m as { id?: unknown; name?: unknown };
      const id = item.id ?? item.name;
      const raw = typeof id === "string" || typeof id === "number" ? String(id) : "";
      return raw.replace(/^models\//, "");
    })
    .filter(Boolean);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

/** 从错误响应体里抠一句人话:优先 JSON 的 error.message,否则截断原文 */
function extractError(text: string): string {
  try {
    const json = JSON.parse(text);
    const msg = json?.error?.message ?? json?.message ?? json?.error;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  } catch {
    // 非 JSON,回退原文
  }
  return text.trim().replace(/\s+/g, " ");
}

export async function probeProvider(input: ProbeInput): Promise<ProbeResult> {
  let url: string;
  try {
    url = modelsEndpoint(input.provider, input.baseUrl, input.openaiFormat);
  } catch {
    return { ok: false, models: [], message: "请填写无用户名和密码的有效 HTTP 或 HTTPS 供应商地址。" };
  }
  if (!input.apiKey) {
    return { ok: false, models: [], message: "请先填写 API Key(编辑时留空只是沿用,测试仍需提供)。" };
  }

  const headers: Record<string, string> =
    input.provider === "anthropic"
      ? { "x-api-key": input.apiKey, "anthropic-version": "2023-06-01" }
      : input.openaiFormat === "gemini"
        ? geminiAuthHeaders(url, input.apiKey)
        : { authorization: `Bearer ${input.apiKey}` };

  try {
    const startedAt = Date.now();
    const res = await fetch(url, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    const ct = res.headers.get("content-type")?.toLowerCase() ?? "";
    if (ct.includes("text/html")) {
      void res.body?.cancel().catch(() => {});
      return {
        ok: false,
        models: [],
        message: "Base URL 返回的是网页而非 API,地址可能填错(应指向 API 地址,通常以 /v1 结尾)。",
      };
    }
    const text = await limitResponseBody(res, res.ok ? 1024 * 1024 : 16 * 1024).text();
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? "(API Key 可能无效或无权限)"
          : res.status === 404
            ? "(地址可能填错)"
            : "";
      const detail = redactSecrets(extractError(text), input.apiKey).slice(0, 200);
      return {
        ok: false,
        models: [],
        message: `连接失败 HTTP ${res.status}${detail ? `:${detail}` : ""}${hint}`,
      };
    }
    // 2xx 但正文是 HTML(网页根 / 软错误页);Content-Type 未必标 text/html,按正文开头兜底
    if (/^\s*</.test(text)) {
      return {
        ok: false,
        models: [],
        message: "Base URL 返回的是网页而非 API,地址可能填错(应指向 API 地址,通常以 /v1 结尾)。",
      };
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, models: [], message: "供应商未返回合法 JSON" };
    }
    if (!json || typeof json !== "object" || "error" in json) {
      const detail = redactSecrets(extractError(text), input.apiKey).slice(0, 200);
      return { ok: false, models: [], message: `供应商返回错误 ${detail}` };
    }
    const models = parseModels(json).map((id) => redactSecrets(id, input.apiKey));
    return {
      ok: true,
      models,
      latencyMs,
      message: models.length
        ? `连接正常(${formatMs(latencyMs)}),发现 ${models.length} 个模型。`
        : `连接正常(${formatMs(latencyMs)}),但该接口未返回模型列表。`,
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const friendly = /timeout|abort/i.test(raw) ? "请求超时(网络不通或地址无响应)" : redactSecrets(raw, input.apiKey).slice(0, 240);
    return { ok: false, models: [], message: `连接失败:${friendly}` };
  }
}

const MODEL_PROBE_TIMEOUT_MS = 60_000;

export interface ModelProbeOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

function formatMs(ms: number | null | undefined): string {
  if (!Number.isFinite(ms) || ms === null || ms === undefined) return "未返回";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

/**
 * 测试某个具体模型是否真正可用:走与标注完全相同的客户端发一次极小请求,
 * 能抓出"模型名拼错/该 Key 无此模型/参数不兼容"等供应商级 /models 测不出的问题。
 * 会消耗极少量 token(平凡提示词 + 单字段输出)。
 */
export async function probeModel(config: AppConfig, options: ModelProbeOptions = {}): Promise<{
  ok: boolean;
  message: string;
  firstDeltaMs?: number | null;
  totalMs?: number;
}> {
  const controller = new AbortController();
  const forwardExternalAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) forwardExternalAbort();
  else options.signal?.addEventListener("abort", forwardExternalAbort, { once: true });
  const req = {
    system: "连通性测试。只输出 JSON,不要解释。",
    jsonNote: '只输出 JSON:{"ok": true}',
    schema: {
      type: "object",
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      additionalProperties: false,
    },
    context: "ping",
    maxOutputTokens: 1024,
    instruction: '返回 {"ok": true}。',
    signal: controller.signal,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectOnAbort: (() => void) | undefined;
  try {
    const probe = { ...withLightReasoning(config), llmResponseByteLimit: 1024 * 1024 };
    if (probe.provider === "anthropic") {
      probe.anthropicBaseUrl = normalizeProviderUrl("anthropic", "chat", probe.anthropicBaseUrl).baseUrl;
    } else {
      probe.openaiCompatBaseUrl = normalizeProviderUrl("openai", probe.openaiCompatFormat, probe.openaiCompatBaseUrl).baseUrl;
    }
    const timeoutError = new Error("测试超时(60 秒未返回)");
    const aborted = new Promise<never>((_, reject) => {
      rejectOnAbort = () => reject(controller.signal.reason);
      if (controller.signal.aborted) rejectOnAbort();
      else controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
    });
    timer = setTimeout(() => controller.abort(timeoutError), options.timeoutMs ?? MODEL_PROBE_TIMEOUT_MS);
    const result = await Promise.race([createLlmClient(probe).complete(req, () => {}), aborted]);
    if (result.truncated) return { ok: false, message: "模型回复被截断" };
    let reply: unknown;
    try {
      reply = JSON.parse(result.text ?? "");
    } catch {
      return { ok: false, message: "模型未返回完整 JSON" };
    }
    if (!reply || typeof reply !== "object" || !("ok" in reply) || reply.ok !== true || "error" in reply) {
      return { ok: false, message: "模型未返回预期的确认结果" };
    }
    const firstDeltaMs = result.timing?.firstDeltaMs ?? null;
    const totalMs = result.timing?.totalMs;
    const timing =
      totalMs === undefined
        ? ""
        : `;首字 ${formatMs(firstDeltaMs)},总耗时 ${formatMs(totalMs)}`;
    const tier = config.codexUltrafast
      ? `；已请求 ultrafast，${result.serviceTier ? `中转返回 ${result.serviceTier}` : "中转未报告服务档位"}`
      : "";
    const message = redactSecrets(`模型可用,连接正常${timing}${tier}`, activeLlmKey(config));
    return { ok: true, message, firstDeltaMs, totalMs };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: redactSecrets(msg, activeLlmKey(config)).slice(0, 240) };
  } finally {
    clearTimeout(timer);
    if (rejectOnAbort) controller.signal.removeEventListener("abort", rejectOnAbort);
    options.signal?.removeEventListener("abort", forwardExternalAbort);
  }
}
