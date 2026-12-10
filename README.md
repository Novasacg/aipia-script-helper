# 爱Pia戏剧本辅助

网页端剧本理解辅助工具:输入 [aipiaxi.com](https://www.aipiaxi.com) 剧本链接或 ID,在自建阅读器中渲染剧本,由配置的模型在角色名与台词之间插入三类中文标注——**演**(表演指导)、**景**(场景沉浸)、**心**(潜台词心理),辅助 pia戏玩家理解与演绎。私用 + 小圈子分享,非盈利。

> 服务端先查询已有剧本。库里没有该剧本时，浏览器从爱Pia戏获取详情，交给服务端解析保存，再用本站阅读器打开。

## 快速开始

使用 Node 26.14.0 和 pnpm 12.26.0。在仓库根目录运行：

```bash
pnpm install --frozen-lockfile
cp -n .env.example .env
pnpm run dev
```

打开 [本地走本记](http://localhost:4173)。开发服务沿用根目录的 `.env` 和 `.data/`。已有数据目录可以通过 `DATA_DIR` 指定。模型密钥只在调用对应服务时使用。

## 使用

1. **公开剧本**:左侧输入剧本链接或数字 ID → 「查找」。公开页可能只是截断预览(会显示"可能不完整"徽章)。
2. **登录全文**:把「📥 导入爱Pia戏剧本」按钮**拖到浏览器书签栏**;在已登录的爱Pia戏剧本页点击它,全文会自动导入本工具。不经手任何账号密码。
3. **配置模型**:基础默认值在 `.env`(见下表);管理员也可在**管理后台**在线修改,立即生效、无需重启。
4. **生成标注**:打开剧本 → 「✨ 生成 AI 标注」。首次先通读全文生成剧本圣经,随后按块用圣经、局部原文和经过阈值/去重的前文检索流式生成；圣经不可用时回退全文。结果共享缓存:同一剧本只消耗一次 API 成本,圈内人人复用。
5. **剧本分析与评审**：阅读页可以生成剧情简介、人物小传和演绎建议，也可以单独查询 AI 痕迹与评分。评审从剧情、人物、可演性和文笔四个维度评分。分析与评审各自缓存，生成时使用分析配额。
6. **认领角色**:点击顶部角色 chip,自己的台词会高亮放大,其他行变淡;支持一人多角,选择自动记住。
7. **手机访问**:窄屏下左侧栏自动收起为左下角 ☰ 悬浮按钮,点击展开。

## 账号与登录

**账号密码登录**:只要存在任何用户账号,打开阅读器或管理后台都会先出现全屏登录页;登录成功后服务端签发会话令牌(90 天有效,存浏览器本地),侧栏"我的账户"可退出。全新的空数据目录需要先创建账号，已有部署继续沿用原账号与会话。

密码以 PBKDF2-SHA256 加盐哈希存储,不存明文;停用账号或重置密码会立即吊销该用户的所有会话。书签导入使用独立凭据，有效期为 90 天。

## 管理后台(/admin.html)

用**管理员账号**登录(创建用户时勾选"管理员"即为管理员账号):

- **概览**:缓存剧本/标注/分析数量、当前模型、今日各用户用量
- **AI 模型**:供应商分组(协议 Anthropic / OpenAI 兼容 Chat / OpenAI Responses / Google Gemini)→ 每个供应商下挂模型,可为台词标注、剧本分析、AI 率与评分、上传审核、上传结构化、分类标签、制作信息识别和朗读导演分别分配模型。保存后立即生效。
- **GPT / Codex 超高速档**：在「AI 模型 → 供应商与模型」编辑对应模型，勾选「请求 Ultrafast 超高速档」并保存。该模型的 Chat Completions 或 Responses 请求会携带 `service_tier: "ultrafast"`。开关默认关闭，实际档位和计费由中转决定。保存后点击「试调用」，可以查看中转返回的档位；中转省略该字段时会显示「中转未报告服务档位」。
- **全局设置**:默认每日标注/分析/上传上限(每用户)、每次请求的台词行数、OpenAI reasoning effort、标注分块/预取并发、标注检索增强、上传审核开关等
- **用户管理**:创建账号+密码(🎲 可随机生成密码)发给朋友,可单独设每日上限、停用、重置密码、删除;每个用户的标注/分析/上传用量独立计数,失败自动退还;管理员账号不限量

`.env` 的 `ACCESS_TOKEN` 仍兼容为共享身份的 Bearer 直连口令；管理接口只接受管理员账号登录产生的会话令牌。

## 配置(.env)

| 变量 | 说明 |
|---|---|
| `ANNOTATE_PROVIDER` | `anthropic`(Claude,默认)或 `openai`(OpenAI 兼容协议) |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` | anthropic 协议的 Key 与中转地址(留空=官方直连)。注意:shell 中已存在的同名环境变量会覆盖 .env 里的值 |
| `OPENAI_COMPAT_BASE_URL` / `OPENAI_COMPAT_API_KEY` | openai 兼容协议的地址与 Key(DeepSeek:`https://api.deepseek.com`;MiMo:`https://api.xiaomimimo.com/v1`) |
| `OPENAI_COMPAT_FORMAT` | 协议格式可选 `chat`、`responses` 或 `gemini`;留空时 Piaxi 中转自动用 `responses`,其他默认 `chat`;后台「协议」下拉可覆盖 |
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

项目采用 vibestart CLI 0.3.2 的 Standard / Node / Hono 模板。工作区锁文件为 `pnpm-lock.yaml`，Vite+ 随开发依赖安装，可用 `pnpm exec vp` 调用。

| 路径 | 职责 |
| --- | --- |
| `apps/server/src/index.ts` | 服务启动、文件存储、静态资源和 Hono 应用装配 |
| `apps/server/src/routes`、`core`、`http`、`storage` | HTTP 接口、剧本与模型业务、HTTP 辅助和存储实现 |
| `public/` | 免构建的阅读器、登录、管理和制作台页面，含字体与 PDF 资源 |
| `apps/server/test/` | Vitest 业务回归测试和脱敏样例 |
| `test/ui/` | Playwright 驱动的登录与书架测试，数据写入临时目录 |
| `packages/config/` | 工作区共享 TypeScript 配置 |

```bash
pnpm run typecheck
pnpm test
pnpm exec playwright install chromium   # 首次运行浏览器测试
pnpm run test:ui
pnpm run build
pnpm run ready                          # 格式、静态分析、类型、测试和构建
npx --yes vibestart-cli@0.3.2 doctor --offline --json
```

存储分三层,原始 HTML 永久保留(`article:`),站点改版后升级 `PARSER_VERSION` 即可离线重解析;标注缓存键含内容哈希(`ann:{id}:{hash8}`),剧本内容变更自动失效。

## 部署

本地运行 `scripts/deploy.sh --dry-run` 可检查类型、业务测试及实际发布包的文件清单。预演无需 SSH 配置。正式部署沿用 `.env.deploy` 或 `PIA_SSH_*` 变量，并要求工作区干净。

生产目录为 `/opt/pia`。服务使用 `apps/server/dist/index.mjs`，定时回填使用 `apps/server/src/cli/`。每次发布先在暂存目录用锁文件安装生产依赖，并用临时数据启动构建产物。服务与定时任务使用 `/opt/pia-runtime/node-<版本>/bin/node`，版本取自根目录 `package.json`。

切换时脚本短暂停止服务，备份应用、systemd 单元、`.env` 和 `.data/` 至 `/var/backups/pia/`。切换后校验健康接口、页面、登录保护、HTTPS 和现有剧本，失败会恢复原程序及服务配置。线上数据目录仍为 `/opt/pia/.data/`，`RELEASE` 文件记录发布提交。

## 已知限制

- 公开页截断检测是启发式(台词 <20 行或正文 <12KB 时提示),以"可能不完整"徽章 + 引导书签导入兜底。
- 解析规则基于 2026-06 的页面结构(`.xj-article` / `type="conversation"` / `label` 属性);改版后更新 `apps/server/src/core/parser.ts` 并跑 fixtures 回归。
- 配额读改写在同一 Node 进程内按用户/种类/日期串行化；多进程或多副本部署仍需存储侧事务/CAS 或分布式锁。
