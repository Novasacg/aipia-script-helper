const FORMAT_FALLBACK_TTL_MS = 10 * 60_000;
const MAX_REMEMBERED_FORMATS = 200;
const rememberedFormatMode = new Map<string, { mode: string; expiresAt: number }>();

/** 仅供测试复位格式降级记忆。 */
export function resetFormatFallbackMemory(): void {
  rememberedFormatMode.clear();
}

function rememberedModeIndex<M extends string>(modes: readonly [M, ...M[]], memoKey?: string): number {
  if (!memoKey) return 0;
  const hit = rememberedFormatMode.get(memoKey);
  if (!hit) return 0;
  if (hit.expiresAt <= Date.now()) {
    rememberedFormatMode.delete(memoKey);
    return 0;
  }
  const index = modes.indexOf(hit.mode as M);
  return index >= 0 ? index : 0;
}

function rememberMode(memoKey: string, mode: string): void {
  rememberedFormatMode.delete(memoKey);
  rememberedFormatMode.set(memoKey, { mode, expiresAt: Date.now() + FORMAT_FALLBACK_TTL_MS });
  while (rememberedFormatMode.size > MAX_REMEMBERED_FORMATS) {
    const oldest = rememberedFormatMode.keys().next().value;
    if (oldest === undefined || oldest === memoKey) break;
    rememberedFormatMode.delete(oldest);
  }
}

/**
 * 逐级格式回退公共骨架:仅当错误被判定为"网关不支持该结构化格式"才降下一级;
 * 降级成功后按 memoKey 短期记住生效格式，避免后续分块重复探测已知不兼容模式；
 * 非兼容错误与末级错误均保留原始对象并立即抛出。
 */
export async function startWithFormatFallback<M extends string>(
  modes: readonly [M, ...M[]],
  start: (mode: M) => Promise<Response>,
  isFormatCompatibilityError: (err: unknown) => boolean,
  memoKey?: string,
): Promise<Response> {
  const initialIndex = rememberedModeIndex(modes, memoKey);
  let index = initialIndex;
  for (;;) {
    const mode = modes[index]!;
    try {
      const response = await start(mode);
      if (memoKey && index > 0 && index !== initialIndex) rememberMode(memoKey, mode);
      return response;
    } catch (err) {
      if (index === modes.length - 1 || !isFormatCompatibilityError(err)) throw err;
      index += 1;
    }
  }
}
