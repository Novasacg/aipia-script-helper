import type { Context } from "hono";
import { AdminSettingsInputError } from "../core/admin-settings.ts";
import type { AppEnv } from "./context.ts";

export async function adminJson(c: Context<AppEnv>, allowEmpty = false): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (allowEmpty && raw === "") return {};
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new AdminSettingsInputError("请求体必须是合法 JSON");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AdminSettingsInputError("请求体必须是 JSON 对象");
  }
  return input as Record<string, unknown>;
}
