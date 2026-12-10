import { SerialLock } from "./serial-lock.ts";

/**
 * 同一进程内按标注缓存键串行化生成,避免多用户并发双烧 LLM / checkpoint 互相覆盖。
 * 多实例部署仍需外部分布式锁;这里覆盖单机 systemd 场景。
 *
 * 这里只保留标注领域命名；排队实现统一复用 SerialLock。
 */

const locks = new SerialLock<string>();

export async function withAnnotationKeyLock<T>(
  key: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return locks.run(key, operation, { signal });
}

/** 测试用:当前是否仍有该 key 的等待链(持有或排队中) */
export function annotationLockHeld(key: string): boolean {
  return locks.has(key);
}
