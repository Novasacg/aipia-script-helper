import { normalizeOpenAICompatBaseUrl, type LlmProvider, type OpenAICompatFormat } from "../config.ts";

export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/** 不限制主机或端口，自建 HTTP 中转可用。空地址只在协议有官方默认值时合法。 */
export function normalizeProviderUrl(provider: LlmProvider, format: OpenAICompatFormat, raw: string) {
  const value = raw.trim();
  const fallback = provider === "anthropic" ? ANTHROPIC_BASE_URL : format === "gemini" ? GEMINI_BASE_URL : "";
  const target = value || fallback;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new Error("请填写有效的 HTTP 或 HTTPS 供应商地址");
  }
  if (!/^https?:\/\//i.test(target) || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("供应商地址只允许 HTTP 或 HTTPS，不能包含用户名或密码");
  }
  const canonical = url.href.replace(/\/+$/, "");
  const baseUrl = provider === "openai" ? normalizeOpenAICompatBaseUrl(canonical, format) : canonical;
  return { origin: url.origin, baseUrl };
}
