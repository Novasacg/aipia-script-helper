# 爱Pia戏剧本辅助

网页端剧本理解辅助工具:输入 [aipiaxi.com](https://www.aipiaxi.com) 剧本链接或 ID,在自建阅读器中渲染剧本,由 Claude 在角色名与台词之间插入三类中文标注——**演**(表演指导)、**景**(场景沉浸)、**心**(潜台词心理),辅助 pia戏玩家理解与演绎。私用 + 小圈子分享,非盈利。

> 为什么不是 iframe 嵌套/浏览器扩展:同源策略与 X-Frame-Options 使外部网页无法读改 aipiaxi 的 DOM,所以走"服务端代理抓取 + 自建阅读器"路线;架构可移植(存储抽象 + Hono),将来可部署到 VPS 或 Cloudflare Workers。

## 快速开始

```bash
npm install
cp .env.example .env   # 填 API Key，或按下文登录 Codex
npm run dev            # http://localhost:4173
```

需要 Node ≥ 22.6(使用原生 TypeScript 类型剥离,无构建步骤)。

## 使用

1. **公开剧本**:左侧输入剧本链接或数字 ID → 「公开抓取」。公开页可能只是截断预览(会显示"可能不完整"徽章)。
2. **登录全文**:把「📥 导入爱Pia戏剧本」按钮**拖到浏览器书签栏**;在已登录的爱Pia戏剧本页点击它,全文会自动导入本工具。不经手任何账号密码。
3. **配置模型**:基础默认值在 `.env`(见下表);管理员也可在**管理后台**在线修改,立即生效、无需重启。
4. **生成标注**:打开剧本 → 「✨ 生成 AI 标注」。整本剧本作为上下文、按块流式生成,逐块渲染。结果共享缓存:同一剧本只消耗一次 API 成本,圈内人人复用。
5. **剧本分析**:「📖 剧本分析」一键生成剧本简介+每个角色的人物小传,桌面端显示在剧本右侧、手机端置顶,同样共享缓存(不计入每日配额)。
6. **认领角色**:点击顶部角色 chip,自己的台词会高亮放大,其他行变淡;支持一人多角,选择自动记住。
7. **手机访问**:窄屏下左侧栏自动收起为左下角 ☰ 悬浮按钮,点击展开。

## 账号与登录

**账号密码登录**:只要存在任何用户账号,打开阅读器或管理后台都会先出现全屏登录页;登录成功后服务端签发会话令牌(90 天有效,存浏览器本地),侧栏"我的账户"可退出。没有任何账号且未配置口令时(纯本地)自动放行。

密码以 PBKDF2-SHA256 加盐哈希存储,不存明文;停用账号或重置密码会立即吊销该用户的所有会话。书签脚本在登录后生成,自带当前会话令牌(重新登录后需重新拖一次书签)。

## 管理后台(/admin.html)

用**管理员账号**登录(创建用户时勾选"管理员"即为管理员账号):

- **概览**:缓存剧本/标注/分析数量、当前模型、今日各用户用量
- **模型配置**:协议(Anthropic / OpenAI 兼容)、Base URL、API Key(只回显掩码,留空保存=沿用)、模型名;覆盖 .env,立即生效,可一键恢复 .env 默认
- **全局设置**:默认每日标注上限(每用户)、每次请求的台词行数
- **用户管理**:创建账号+密码(🎲 可随机生成密码)发给朋友,可单独设每日上限、停用、重置密码、删除;每个用户的标注用量独立计数,失败自动退还;管理员账号不限量

`.env` 的 `ACCESS_TOKEN` 仍兼容为共享身份的 Bearer 直连口令；管理接口只接受管理员账号登录产生的会话令牌。

## 配置(.env)

| 变量 | 说明 |
|---|---|
| `ANNOTATE_PROVIDER` | `anthropic`(Claude,默认)、`openai`(OpenAI 兼容协议)或 `codex`(ChatGPT 订阅 OAuth) |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` | anthropic 协议的 Key 与中转地址(留空=官方直连)。注意:shell 中已存在的同名环境变量会覆盖 .env 里的值 |
| `OPENAI_COMPAT_BASE_URL` / `OPENAI_COMPAT_API_KEY` | openai 兼容协议的地址与 Key(DeepSeek:`https://api.deepseek.com`;MiMo:`https://api.xiaomimimo.com/v1`) |
| `CODEX_WORKING_DIRECTORY` | Codex 隔离工作目录；留空=`DATA_DIR/codex-workspace` |
| `ANNOTATE_MODEL` | 例如 `claude-opus-4-8` / `deepseek-v4-pro` / `gpt-5.5` |
| `ACCESS_TOKEN` | 共享口令(可选);更推荐在管理后台给每人发独立口令 |
| `DAILY_ANNOTATE_LIMIT` | 默认每日标注上限(每用户,按整本计,失败自动退还);0=不限;管理后台可覆盖 |
| `CHUNK_SIZE` | 每次 LLM 请求标注的台词行数,默认 40;管理后台可覆盖 |

### 使用 ChatGPT 套餐内的 Codex 额度

项目支持官方 `@openai/codex-sdk`。在运行服务的同一个系统账号下先登录一次：

```bash
codex login --device-auth
```

然后在管理后台添加预设：协议选“Codex 订阅(ChatGPT OAuth)”，模型填写 `gpt-5.5`，无需 Base URL 和 API Key。Codex 任务使用独立只读工作目录，并关闭 shell、MCP、子代理、网络和文件写入；SDK 当前不会逐 token 推送，因此每个标注分块完成后一次性显示该块结果。

## 成本与速度

输入侧整本剧本作为稳定前缀利用 prompt cache(Anthropic 显式断点 / DeepSeek 自动缓存),顺序分块后第 2 块起前缀按缓存价计费。标注结果按 `剧本ID:内容哈希` 共享缓存,内容不变不会重复扣费。

实测参考(6 句台词短本):deepseek-v4-pro 约 18 秒、成本可忽略;claude-opus-4-8 经中转约 2–5 分钟、$1 上下,质量更细但明显更慢。日常推荐 DeepSeek,重要本子可切 Claude 重标。

## 开发

```bash
npm test          # 解析器/存储回归测试(真实页面 fixtures)
npm run typecheck # tsc --noEmit
```

```
src/
  app.ts            平台无关 Hono 应用工厂(将来 Workers 入口复用)
  server-node.ts    Node 入口(dotenv 由 node --env-file 处理)
  core/             fetcher 抓取 / parser 解析 / annotator 标注 / analyzer 分析
                    prompt 提示词 / llm 三协议客户端 / quota 配额
  routes/           scripts / import(书签) / annotate(SSE) / analysis
  storage/          KVStore 抽象 + FsStore(.data/ JSON 文件)
public/             免构建原生 ESM 前端
test/fixtures/      真实页面样本(站点改版时的回归基准)
```

存储分三层,原始 HTML 永久保留(`article:`),站点改版后升级 `PARSER_VERSION` 即可离线重解析;标注缓存键含内容哈希(`ann:{id}:{hash8}`),剧本内容变更自动失效。

## 部署(待定)

架构已为部署做好准备:`createApp(deps)` 平台无关、存储走 KVStore 接口、加密/哈希用 WebCrypto。部署到 VPS 直接 `npm start`;部署到 Cloudflare Workers 需补一个 KV 实现与 Workers 入口。部署前:设置 `ACCESS_TOKEN` 与每日配额,启用 HTTPS(书签脚本要求)。

## 已知限制

- 公开页截断检测是启发式(台词 <20 行或正文 <12KB 时提示),以"可能不完整"徽章 + 引导书签导入兜底。
- 解析规则基于 2026-06 的页面结构(`.xj-article` / `type="conversation"` / `label` 属性);改版后更新 `src/core/parser.ts` 并跑 fixtures 回归。
- 配额计数文件级非原子,小圈子规模可接受。
