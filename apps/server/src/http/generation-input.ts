import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "./context.ts";

const generationBody = z.object({
  force: z.boolean().optional(),
  hint: z.string().optional(),
  jobId: z.string().min(1).optional(),
});

/** 保留无正文的旧调用。已发送的 JSON 必须是对象，禁止把字符串强制转为布尔值。 */
export async function generationInput(c: Context<AppEnv>) {
  const text = await c.req.text();
  try {
    const parsed = generationBody.safeParse(text === "" ? {} : JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
