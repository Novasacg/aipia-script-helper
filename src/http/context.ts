import type { AppConfig } from "../config.ts";
import type { AutoTagger } from "../core/auto-tag.ts";
import type { RichFileTextExtractor } from "../core/file-extract.ts";
import type { Identity } from "../core/users.ts";
import type { KVStore } from "../storage/types.ts";

/** 应用运行依赖，由具体平台入口注入。 */
export interface AppDeps {
  store: KVStore;
  config: AppConfig;
  richFileTextExtractor?: RichFileTextExtractor;
  /** 新剧本入库后后台打分类标签;不传则不自动打(测试默认不联网) */
  autoTagger?: AutoTagger;
}

/** 鉴权中间件写入、后续路由读取的请求上下文。 */
export type AppEnv = { Variables: { identity: Identity } };
