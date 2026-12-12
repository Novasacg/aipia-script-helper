import { getJson, type KVStore } from "../storage/types.ts";
import { ScopedReadWriteLock } from "./serial-lock.ts";

const accountLocks = new ScopedReadWriteLock<KVStore, string>();

export class AccountUnavailableError extends Error {
  constructor() {
    super("账号已被删除或停用");
  }
}

/** 账号独占生命周期锁：删号、停用、改凭据版本时互斥所有进行中的账号读写。 */
export function withAccountLifecycle<T>(
  store: KVStore,
  slug: string,
  operation: () => Promise<T>,
): Promise<T> {
  return accountLocks.runWrite(store, slug, operation);
}

async function verifyAccount(
  store: KVStore,
  slug: string,
  options: { allowDisabled?: boolean; expectedCredentialVersion?: number },
): Promise<number> {
  let version = 0;
  if (slug !== "__shared__") {
    const user = await getJson<{ enabled?: boolean; credentialVersion?: number }>(store, `user:${slug}`);
    if (!user || (!options.allowDisabled && !user.enabled)) throw new AccountUnavailableError();
    version = user.credentialVersion ?? 0;
  }
  if (options.expectedCredentialVersion !== undefined && version !== options.expectedCredentialVersion) {
    throw new AccountUnavailableError();
  }
  return version;
}

/** 共享账号生命周期保护：允许多本剧本的书架/进度并行写入，同时仍被删号/停用独占锁完全互斥。 */
export function withAccountSharedWrite<T>(
  store: KVStore,
  slug: string,
  operation: (credentialVersion: number) => Promise<T>,
  options: { allowDisabled?: boolean; expectedCredentialVersion?: number } = {},
): Promise<T> {
  return accountLocks.runRead(store, slug, async () => {
    const version = await verifyAccount(store, slug, options);
    return operation(version);
  });
}

/** 用户私有数据写入在生命周期锁内二次校验，防止已鉴权的旧请求在删号后回写。 */
export function withAccountWrite<T>(
  store: KVStore,
  slug: string,
  operation: (credentialVersion: number) => Promise<T>,
  options: { allowDisabled?: boolean; expectedCredentialVersion?: number } = {},
): Promise<T> {
  return withAccountLifecycle(store, slug, async () => {
    const version = await verifyAccount(store, slug, options);
    return operation(version);
  });
}
