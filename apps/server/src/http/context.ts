import type { AppConfig } from "../config.ts";
import type { AutoTagger } from "../core/auto-tag.ts";
import type { RichFileTextExtractor } from "../core/file-extract.ts";
import type { LlmClient } from "../core/llm-types.ts";
import type { Identity } from "../core/users.ts";
import type { BlobStore, KVStore } from "../storage/types.ts";

/** 应用运行依赖，由具体平台入口注入。 */
export interface AppDeps {
  store: KVStore;
  config: AppConfig;
  richFileTextExtractor?: RichFileTextExtractor;
  /** 新剧本入库后后台打分类标签;不传则不自动打(测试默认不联网) */
  autoTagger?: AutoTagger;
  /** 示范朗读调用 Breeze API 用的 fetch;测试注入假上游 */
  ttsFetch?: typeof fetch;
  /** 朗读导演用的 LLM 客户端;测试注入假模型,不传按配置建 */
  directorClient?: (config: AppConfig) => LlmClient;
  /** 制作台的音频文件(每句的版本、导出的整本);不传就不挂制作台 */
  blobs?: BlobStore;
  /** 启动时接着跑重启前没跑完的制作台合成任务(默认接着跑;测试可关掉自己控制) */
  resumeStudioJobs?: boolean;
}

/** 鉴权中间件写入、后续路由读取的请求上下文。 */
export type AppEnv = { Variables: { identity: Identity; config: AppConfig } };
