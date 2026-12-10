/**
 * 逐级格式回退公共骨架:仅当错误被判定为"网关不支持该结构化格式"才降下一级;
 * 非兼容错误与末级错误均保留原始对象并立即抛出。
 */
export async function startWithFormatFallback<M extends string>(
  modes: readonly [M, ...M[]],
  start: (mode: M) => Promise<Response>,
  isFormatCompatibilityError: (err: unknown) => boolean,
): Promise<Response> {
  let index = 0;
  for (;;) {
    const mode = modes[index]!;
    try {
      return await start(mode);
    } catch (err) {
      if (index === modes.length - 1 || !isFormatCompatibilityError(err)) throw err;
      index += 1;
    }
  }
}
