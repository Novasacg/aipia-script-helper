import { getJson, type KVStore } from "../storage/types.ts";
import { ScopedSerialLock } from "./serial-lock.ts";

const accountLocks = new ScopedSerialLock<KVStore, string>();

export class AccountUnavailableError extends Error {
  constructor() {
    super("账号已被删除或停用");
  }
}

export function withAccountLifecycle<T>(
  store: KVStore,
  slug: string,
  operation: () => Promise<T>,
): Promise<T> {
  return accountLocks.run(store, slug, operation);
}

/** 用户私有数据写入在生命周期锁内二次校验，防止已鉴权的旧请求在删号后回写。 */
export function withAccountWrite<T>(
  store: KVStore,
  slug: string,
  operation: () => Promise<T>,
  options: { allowDisabled?: boolean } = {},
): Promise<T> {
  return withAccountLifecycle(store, slug, async () => {
    if (slug !== "__shared__") {
      const user = await getJson<{ enabled?: boolean }>(store, `user:${slug}`);
      if (!user || (!options.allowDisabled && user.enabled === false)) throw new AccountUnavailableError();
    }
    return operation();
  });
}
