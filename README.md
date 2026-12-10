# 爱Pia戏剧本辅助

网页端剧本理解辅助工具:输入 [aipiaxi.com](https://www.aipiaxi.com) 剧本链接或 ID,在自建阅读器中渲染剧本,由 Claude 在角色名与台词之间插入三类中文标注——**演**(表演指导)、**景**(场景沉浸)、**心**(潜台词心理),辅助 pia戏玩家理解与演绎。私用 + 小圈子分享,非盈利。

> 为什么不是 iframe 嵌套/浏览器扩展:同源策略与 X-Frame-Options 使外部网页无法读改 aipiaxi 的 DOM,所以走"服务端代理抓取 + 自建阅读器"路线;架构可移植(存储抽象 + Hono),将来可部署到 VPS 或 Cloudflare Workers。

## 快速开始

```bash
npm install
cp .env.example .env   # 填 API Key
npm run dev            # http://localhost:4173
```

需要 Node ≥ 22.6(使用原生 TypeScript 类型剥离,无构建步骤)。

## 使用

1. **公开剧本**:左侧输入剧本链接或数字 ID → 「查找」。公开页可能只是截断预览(会显示"可能不完整"徽章)。
2. **登录全文**:把「📥 导入爱Pia戏剧本」按钮**拖到浏览器书签栏**;在已登录的爱Pia戏剧本页点击它,全文会自动导入本工具。不经手任何账号密码。
3. **配置模型**:基础默认值在 `.env`(见下表);管理员也可在**管理后台**在线修改,立即生效、无需重启。
4. **生成标注**:打开剧本 → 「✨ 生成 AI 标注」。首次先通读全文生成剧本圣经,随后按块用圣经、局部原文和经过阈值/去重的前文检索流式生成；圣经不可用时回退全文。结果共享缓存:同一剧本只消耗一次 API 成本,圈内人人复用。
5. **剧本分析**:「📖 剧本分析」分别生成简介/人物小传/AI痕迹/评分(三块各自独立、各自配模型)。三块均通读原始正文；简介额外给核心戏剧动作、演绎抓手和人物弧光；评分细分人物关系、台词潜台词、结构戏剧动作、情绪主题、角色体验、可演性与整车节奏六维。所有关键判断带可点击正文证据。带个人意见重生成简介时只返回个人预览,不会读取或覆盖共享简介。分析单独计入 `DAILY_ANALYSIS_LIMIT`(与标注配额分开计数)。
6. **认领角色**:点击顶部角色 chip,自己的台词会高亮放大,其他行变淡;支持一人多角,选择自动记住。
7. **手机访问**:窄屏下左侧栏自动收起为左下角 ☰ 悬浮按钮,点击展开。

## 账号与登录

**账号密码登录**:只要存在任何用户账号,打开阅读器或管理后台都会先出现全屏登录页;登录成功后服务端签发会话令牌(90 天有效,存浏览器本地),侧栏"我的账户"可退出。没有任何账号且未配置口令时(纯本地)自动放行。

密码以 PBKDF2-SHA256 加盐哈希存储,不存明文;停用账号或重置密码会立即吊销该用户的所有会话。书签脚本在登录后生成,自带当前会话令牌(重新登录后需重新拖一次书签)。

## 管理后台(/admin.html)

用**管理员账号**登录(创建用户时勾选"管理员"即为管理员账号):

- **概览**:缓存剧本/标注/分析数量、当前模型、今日各用户用量
- **AI 模型**:供应商分组(协议 Anthropic / OpenAI 兼容 Chat / OpenAI Responses / Google Gemini)→ 每个供应商下挂模型,任务分配把 6 个任务(标注/评分/AI 痕迹/简介/上传审核/上传结构化)指到具体模型;留空=跟随默认预设。覆盖 .env,立即生效
- **全局设置**:默认每日标注/分析/上传上限(每用户)、每次请求的台词行数、OpenAI reasoning effort、标注分块/预取并发、标注检索增强、上传审核开关等
- **用户管理**:创建账号+密码(🎲 可随机生成密码)发给朋友,可单独设每日上限、停用、重置密码、删除;每个用户的标注/分析/上传用量独立计数,失败自动退还;管理员账号不限量

`.env` 的 `ACCESS_TOKEN` 仍兼容为共享身份的 Bearer 直连口令；管理接口只接受管理员账号登录产生的会话令牌。

## 配置(.env)

| 变量 | 说明 |
|---|---|
| `ANNOTATE_PROVIDER` | `anthropic`(Claude,默认)或 `openai`(OpenAI 兼容协议) |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` | anthropic 协议的 Key 与中转地址(留空=官方直连)。注意:shell 中已存在的同名环境变量会覆盖 .env 里的值 |
| `OPENAI_COMPAT_BASE_URL` / `OPENAI_COMPAT_API_KEY` | openai 兼容协议的地址与 Key(DeepSeek:`https://api.deepseek.com`;MiMo:`https://api.xiaomimimo.com/v1`) |
| `OPENAI_COMPAT_FORMAT` | OpenAI 子协议:`chat` 或 `responses`;留空时 Piaxi 中转自动用 `responses`,其他默认 `chat`;后台「协议」下拉可覆盖 |
| `ANNOTATE_MODEL` | 例如 `claude-opus-4-8` / `deepseek-v4-pro` / `gpt-5.5` |
| `ACCESS_TOKEN` | 共享口令(可选);更推荐在管理后台给每人发独立口令 |
| `DAILY_ANNOTATE_LIMIT` | 默认每日标注上限(每用户,按整本计,失败自动退还);0=不限;管理后台可覆盖 |
| `DAILY_ANALYSIS_LIMIT` | 默认每日分析上限(每用户,与标注配额分开计);0=不限;管理后台可覆盖 |
| `DAILY_UPLOAD_LIMIT` | 默认每日上传导入上限(每用户);0=不限;管理后台可覆盖 |
| `CHUNK_SIZE` | 每次 LLM 请求标注的台词行数,默认 40;管理后台可覆盖 |
| `OPENAI_REASONING_EFFORT` | OpenAI Responses 路线的思考强度 `low`/`medium`/`high`,默认 `high`;后台可改 |

## 成本与速度

标注首次用全文生成可复用的剧本圣经,后续分块只发送圣经、当前局部与少量高相关前文,减少长本重复输入；圣经失败时安全回退全文。标注结果按 `剧本ID:内容哈希` 共享缓存,内容不变不会重复扣费。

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
                    prompt 提示词 / llm 两协议客户端 / quota 配额
  routes/           scripts / import(书签) / annotate(SSE) / analysis
  storage/          KVStore 抽象 + FsStore(.data/ JSON 文件)
public/             免构建原生 ESM 前端
test/fixtures/      真实页面样本(站点改版时的回归基准)
```

存储分三层,原始 HTML 永久保留(`article:`),站点改版后升级 `PARSER_VERSION` 即可离线重解析;标注缓存键含内容哈希(`ann:{id}:{hash8}`),剧本内容变更自动失效。

## 部署

已上线 **https://piaxi.fun**(Caddy 反代 + 自动证书 + systemd 守护)。架构平台无关:`createApp(deps)` 不依赖 Node 专属 API,存储走 KVStore 接口,加密/哈希用 WebCrypto,可直接 `npm start` 跑在 VPS;迁 Cloudflare Workers 需补一个 KV 实现与 Workers 入口。部署前:设置 `ACCESS_TOKEN` 与每日配额,启用 HTTPS(书签脚本要求)。

## 已知限制

- 公开页截断检测是启发式(台词 <20 行或正文 <12KB 时提示),以"可能不完整"徽章 + 引导书签导入兜底。
- 解析规则基于 2026-06 的页面结构(`.xj-article` / `type="conversation"` / `label` 属性);改版后更新 `src/core/parser.ts` 并跑 fixtures 回归。
- 配额读改写在同一 Node 进程内按用户/种类/日期串行化；多进程或多副本部署仍需存储侧事务/CAS 或分布式锁。
