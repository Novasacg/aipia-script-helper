import type { AppConfig } from "../config.ts";
import type { RichFileTextExtractor } from "../core/file-extract.ts";
import type { Identity } from "../core/users.ts";
import type { KVStore } from "../storage/types.ts";

/** 应用运行依赖，由具体平台入口注入。 */
export interface AppDeps {
  store: KVStore;
  config: AppConfig;
  richFileTextExtractor?: RichFileTextExtractor;
}

/** 鉴权中间件写入、后续路由读取的请求上下文。 */
export type AppEnv = { Variables: { identity: Identity } };
