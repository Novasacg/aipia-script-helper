# 走本记（爱Pia戏剧本辅助）

[![许可证：GPLv3](https://img.shields.io/badge/license-GPLv3-blue.svg?style=flat-square)](LICENSE)

面向 Pia 戏玩家的网页端剧本精读、排练与有声演绎辅助工具。支持导入 [aipiaxi.com](https://www.aipiaxi.com) 剧本或本地文档（Word / TXT / Markdown / 文字版 PDF），在自建阅读器中逐句生成 **演**（表演指导）、**景**（场景沉浸）、**心**（潜台词）三类中文标注，并提供剧本分析、AI 率与四维评分、角色认领、AI 示范朗读、BGM 伴奏、PDF 导出与有声剧制作台。私用 + 小圈子分享，非盈利。

> 服务端先查询全站共享剧本库；库里没有该剧本时，由玩家浏览器直接从爱Pia戏获取详情并交由服务端校验解析入库，服务端不代为访问原站、也不经手原站账号密码。

## 许可与使用说明

本项目原创代码采用 [GNU 通用公共许可证第 3 版（GPL-3.0-only）](LICENSE)。你可以使用、修改和分发代码，包括用于商业目的。分发修改版时须遵守 GPLv3，向接收者提供相应的许可和源码。

> [!IMPORTANT]
> 本项目供学习与交流，建议在下载后 24 小时内删除本地体验副本。导入、分享或发布剧本、配乐和录音前，请确认已取得相应用途的授权，并遵守来源平台的使用条款。提交问题反馈时，请隐去账号密码、API 密钥和未公开的剧本内容。

随项目分发的第三方组件和字体沿用各自的许可证。

## 核心功能

- **书架与多维筛选**：封面/列表双视图、继续阅读进度卡、顶部多功能搜索框（粘贴链接/本号添加，或搜索书架）、按时代/类型标签筛选、批量整理书架。
- **多种导入方式**：支持爱Pia戏链接/数字本号抓取、已登录页面的个人书签全文导入，以及本地 `.txt` / `.md` / `.docx` / `.pdf` 上传（含 AI 内容审核与自动结构化为「角色：台词」）。
- **演 · 景 · 心 逐句 AI 标注**：后台流式生成，刷新页面或切换设备自动同步与恢复进度，支持暂停/续标与带建议重标；可选实验性「整本强度曲线」预排。
- **剧本分析与 AI 率评审**：侧栏逐字流式输出剧情简介、人物小传与演绎建议；另可按需生成独立鉴评报告（AI 率及原文正反线索 + 剧情/人物/可演性/文笔四维评分）。
- **角色认领与排练辅助**：点选「我演」高亮放大己方台词、自动折叠他人标注，支持一人多角与 `N` / `Shift+N` 快捷跳句；自动折叠冠名/赞助/制作名单等杂项（clutter）。
- **AI 示范朗读与对戏**：接入 BreezeBlue（Breeze TTS 2），支持预设音色库按角色挑音色与语速、每句多遍合成择优、AI「朗读导演」按场说戏，以及连续朗读对戏。
- **BGM 伴奏与 PDF 导出**：侧栏加载原站 BGM 列表并支持单曲循环与提示跳转；内置后台线程 PDF 排版（A4 纵向 / 手机窄页），支持自选标注、角色高亮与系统打印兜底。
- **管理后台与有声剧制作台**：`/admin.html` 集中管理模型路由、配额、用户、剧本与审计日志；`/studio.html` 为管理员提供可视化节点画布、逐句多版本试听挑片与整本 MP3 / 字幕导出。

## 快速开始

环境要求：Node `26.14.0`、pnpm `12.26.0`（仓库根目录执行）：

```bash
pnpm install --frozen-lockfile
cp -n .env.example .env
pnpm run dev
```

打开 [http://localhost:4173](http://localhost:4173)。开发服务默认读取根目录的 `.env`，数据写入 `.data/`（可通过 `DATA_DIR` 指定已有数据目录）。模型密钥仅在调用对应能力时使用，也可启动后由管理员在管理后台在线配置。

> 全新的空数据目录尚未包含任何用户账号，启动前需先通过 `apps/server/src/core/users.ts` 的 `createUser` 创建首个管理员账号，或沿用已有部署的数据目录（参考 [test/ui/server.ts](test/ui/server.ts) 中的初始化方式）。

## 使用说明

1. **书架与添加剧本**：首页即个人书架。顶部输入框粘贴爱Pia戏链接/本号或分享文案即可添加，输入关键词则实时筛选书架（`/` 聚焦、`Esc` 清空）；最近阅读的剧本自动置顶并显示「继续阅读」进度条。
2. **书签全文导入**：公开接口返回截断预览时页面会提示「可能不完整」。在书架点「书签导入全文」生成个人专属书签并拖入书签栏（移动端可复制 `javascript:` 代码），在已登录的爱Pia戏剧本页点击即可导入全文，不触碰原站账号密码。
3. **本地文件导入**：点击「导入文件」上传 `.txt` / `.md` / `.docx` / `.pdf`（上限 20 MB，PDF 上限 300 页），经可选 AI 内容审核后自动整理为标准剧本结构并加入书架。
4. **AI 标注**：打开剧本后点击顶栏「AI 标注」，服务端后台分块流式生成并实时推送到顶栏进度条和正文。刷新或换设备打开同一剧本会自动接续进行中的任务；支持随时暂停/继续，或在「⋯ › 重新标注」中附带导演意见重生成。
5. **剧本分析与评分**：点击顶栏「分析」展开右侧栏（窄屏抽屉）：
   - **剧情分析**：逐字流式生成剧情简介、人物小传与演绎建议。
   - **AI 率 · 评分**：独立按需评估 AI 生成可能性（附原文线索）及剧情、人物、可演性、文笔四个维度评分。
   - 两项结果各自共享缓存，均计入每日分析配额。
6. **认领角色与对戏**：在标题下方的「我演」区域点击角色 chip（支持多选并自动记忆），己方台词高亮放大、其余台词弱化；可用右下角「我的下一句」按钮或快捷键 `N` / `Shift+N` 在己方台词间跳转。
7. **示范朗读与 BGM**：管理员配置 Breeze TTS 2 后，可在台词旁点击 ▶ 听单句示范，或点「朗读 / 从这里连续朗读」整段连播；在「选音色」里可以逐个设置角色音色与语速，也可点「自动分配」补齐未选的角色，保留手选声音并支持撤销。侧栏顶部提供原剧本 BGM 列表播放。
8. **排版、目录与导出**：顶栏「Aa」调整演/景/心显示、折叠标注、字号、加粗和浅色/深色/跟随系统主题；「⋯」菜单提供目录查找、标签纠错、复制分享链接与 PDF 导出（A4 / 手机版，可选是否包含标注、分析与制作信息）。

## 账号与安全

- **账号密码登录**：打开阅读器或后台未登录时会跳转 `/login.html`；登录成功签发 90 天有效期的会话令牌，服务端仅以哈希键持久化会话。密码使用 PBKDF2-SHA256（10 万次迭代 + 随机盐）哈希存储，不存明文。
- **即时吊销与防爆破**：停用账号、重置密码或删除账号会立即吊销该用户所有会话与书签凭据；登录接口按账号（连错 8 次）与 IP（连错 20 次）双维度限速锁定 15 分钟。
- **书签独立凭据**：书签导入使用与主会话隔离的专属凭据（90 天有效，可单独重新生成或停用），通过 `x-pia-bookmarklet-token` 请求头鉴权且严格限制 `Origin` 为 `aipiaxi.com`。
- **共享口令兼容**：`.env` 的 `ACCESS_TOKEN` 仍可作为共享身份的 Bearer 直连口令，但管理后台与制作台接口只接受管理员账号会话。
- **响应安全头**：服务端默认仅监听 `127.0.0.1`（经反向代理对外），统一输出 CSP、HSTS、`X-Content-Type-Options: nosniff`，HTML 使用 `no-cache` + 弱 ETag 304，并按浏览器支持情况返回 Brotli、Gzip 或原文。

## 管理后台（`/admin.html`）

使用管理员账号登录后，包含六个管理分区，所有配置修改后立即生效、无需重启：

- **工作台**：统计全站缓存剧本/标注/分析数量，展示各 AI 任务的模型就绪状态与当日用户用量（标注 / 分析 / 导入 / 朗读）。
- **剧本管理**：管理全站共享剧本池（按状态、来源、时代、类型筛选，支持异常/孤儿/重复清理建议与 Shift 批量彻底删除），以及审核用户提交的分类「标签建议」（采纳后写入人工标签，AI 回填不再覆盖）。
- **用户管理**：创建账号（支持随机密码）、单独覆盖每日配额、停用/改密/删号；另提供「登录地区」视图，根据 IP 推断识别短期内多地登录的疑似共享账号。用户配额独立计数、调用失败自动退还，管理员不限量。
- **AI 模型**：
  - **任务分配**：将 8 项任务（台词标注、剧本分析、AI 率与剧本评分、上传审核、上传结构化、分类标签、制作信息识别、朗读导演）分别指派给不同模型，未指定时按任务回退链或默认模型生效。
  - **供应商与模型**：按供应商分组配置（Anthropic / OpenAI Chat Completions / OpenAI Responses / Google Gemini），支持「测试连接」与「试调用」。
  - **GPT / Codex 超高速档**：编辑对应模型并勾选「请求 Ultrafast 超高速档」后，Chat Completions / Responses 请求会携带 `service_tier: "ultrafast"`（默认关闭，实际档位与计费由中转决定，试调用可查看中转返回档位）。
  - **标注参数**：配置首组行数、后续每组行数、单组上限、预取并发数、统一思考强度（`low` / `medium` / `high` / `xhigh` / `max`），以及实验性「整本强度曲线」开关。
  - **示范朗读**：配置 Breeze TTS 2 开关、API Key、模型、默认声音、预设男女音色库（支持从 Breeze 声音库检索试听）、每句最多合成几遍（1–3 遍）、朗读导演开关与每日句数上限。
- **站点设置**：配置全局默认每日标注/分析/导入上限、上传内容审核与书签导入开关，以及历史书架迁移维护工具。
- **操作日志**：检索最近 200 条管理与关键操作记录，支持按账号、动作、地区和 IP 筛选。

## 有声剧制作台（`/studio.html`）

管理员专用的多角色有声剧生产工作台（需配置 Breeze TTS 与音频存储）：

- **节点画布工程**：每本剧本对应一个管理员共享工程，自动按场次与台词展开，可在画布上添加风格节点并连线覆盖整场或单句的音色、语速、能量、响度与句间停顿。
- **AI 说戏与逐句精修**：支持切换「朗读导演」或「台词标注」作为说戏来源，合成前可先让朗读导演按场排好停连与意图并人工微调；每句支持保留多个 Take 版本、挑片、锁定和批量操作。
- **后台全本合成与导出**：全本合成在服务端按 Breeze 并发闸门后台排队执行，服务重启后自动续跑未完成任务；支持从任意句连播预听，并在完成「Breeze 商用订阅 + 剧本作者商用授权」双确认后，将整本按 MP3 帧拼接导出为完整音频及时间轴字幕（自动记录审计日志）。

## 环境变量配置（`.env`）

以下为 `.env` 支持的配置项（Shell 中已存在的同名环境变量优先级高于 `.env`；多数模型、配额和 TTS 参数均可在管理后台在线覆盖）：

| 变量 | 说明 |
| --- | --- |
| `ANNOTATE_PROVIDER` | 默认 LLM 协议：`anthropic`（默认）或 `openai`（OpenAI 兼容） |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL` | Anthropic 协议密钥与中转地址（留空则官方直连） |
| `OPENAI_COMPAT_BASE_URL` / `OPENAI_COMPAT_API_KEY` | OpenAI 兼容协议接口地址与密钥（如 DeepSeek、MiMo 或自建中转） |
| `OPENAI_COMPAT_FORMAT` | OpenAI 子协议：`chat` / `responses` / `gemini`；留空时 Piaxi 中转自动推断（`/v1beta` 用 `gemini`，其余用 `responses`），其他默认 `chat` |
| `ANNOTATE_MODEL` | 默认模型名，默认 `claude-opus-4-8` |
| `OPENAI_REASONING_EFFORT` | 统一思考强度：`low` / `medium` / `high` / `xhigh` / `max`，默认 `high`（按协议映射下发，上游拒收时自动去掉重试） |
| `ACCESS_TOKEN` | 可选的共享 Bearer 口令（留空关闭；管理接口始终要求管理员会话） |
| `DAILY_ANNOTATE_LIMIT` / `DAILY_ANALYSIS_LIMIT` / `DAILY_UPLOAD_LIMIT` | 默认每人每日台词标注（10）/ 剧本分析（10）/ 文件导入（5）上限；`0` 为不限，失败自动退还 |
| `CHUNK_SIZE` | 单次标注分组行数上限，默认 `40` |
| `ANNOTATION_STARTER_CHUNK_SIZE` / `ANNOTATION_FOLLOWUP_CHUNK_SIZE` | 标注首组行数（默认 `10`）与后续每组行数（默认 `20`），平衡首屏速度与吞吐 |
| `ANNOTATION_PREFETCH_CONCURRENCY` | 标注分块预取并发数，默认 `3` |
| `LLM_MAX_CONCURRENCY` | 全进程共享的 LLM 并发上限，默认 `6` |
| `BREEZE_API_KEY` / `BREEZE_TTS_MODEL` / `BREEZE_TTS_VOICE_ID` | BreezeBlue 语音合成密钥（留空关闭示范朗读）、模型（默认 `breeze-tts-2`）与默认 `voice_id` |
| `DAILY_TTS_LIMIT` / `TTS_CANDIDATES` / `TTS_CONCURRENCY` / `TTS_DIRECTOR` | 每日示范朗读句数上限（默认 `100`）、每句合成择优遍数（1–3，默认 `2`）、合成并发（`0` 按套餐自动）、朗读导演开关（默认开） |
| `PORT` / `LISTEN_HOST` | HTTP 端口（默认 `4173`）与监听地址（默认 `127.0.0.1`） |
| `DATA_DIR` | 本地数据目录，默认 `.data` |
| `FONT_ASSET_BASE` | 可选的 Noto Serif SC 字体 CDN 基础 URL（必须是 `https://` 地址，加载失败自动回退本机 `/fonts/`） |
| `ONBOARDING_DEMO_SCRIPT_ID` | 新手引导示例剧本 ID（可选，默认 `226466`） |

## 缓存、成本与性能设计

- **生产版首页按会话选择登录或书架入口**。访客直接显示登录表单，保留地址参数和剧本编号。直达阅读器时优先请求正文，后台复用在途的书架请求。添加剧本时可请求摘要，完整正文只在打开时传输。
- **静态资源在构建时压缩**。生产版在启动时读入 HTML 和带内容哈希的 JS、CSS 及其预压缩副本。HTML 每次校验，哈希资源缓存一年，发布时保留上一版资源以供已打开的页面使用。屏幕优先使用本机宋体，缺字时回退到自托管或 CDN 上的思源宋体。PDF 排版仍使用原字体。

- **完整正文前缀 + 多模型提示缓存复用**：标注与朗读导演每组请求都携带同一份稳定完整的剧本正文前缀，充分命中 Anthropic / OpenAI / Gemini / 中转 Prompt Cache（对 GPT-6.2 等隐式缓存模型自动启用首块指令复放与进程内暖锚点记忆），兼顾全局剧情理解与长本成本控制。
- **流式分块与自适应断点落盘**：首组小块先出结果、后续分块并发预取；标注进度按 12 → 24 → 48 → 96 条自适应节流落盘（慢速生成最长 30 秒落盘一次），异常中断后可无缝续标。
- **示范朗读首句与重播**：优先用已排好的读法。导演尚未排到当前句时，按已有标注或原文中的语气、动作和前一句的问答关系先合成，套餐查询与按场排戏并行。首次播放支持边收边播，连读提前准备后两句。音频流中途不会切换读法。
- **候选和额度**：后台仅在有空位时增加候选，给前台留一路。首次排戏可从已配置的遍数中留一遍用于导演补录，完整保存后供重听。Breeze 按实际合成遍数计费，同一句候选共计一次每日额度，命中缓存免费。只配一遍时不补录，已播过的首版仍可重听。
- **分层持久化与单份共享缓存**：原始 HTML 永久保留在 `article:`，站方改版后升级 `PARSER_VERSION` 即可离线重解析；标注（`ann:`）、剧情分析（`an:`）、AI 率评审（`an-review:`）每本仅留最新一份共享缓存并按内容哈希/输入指纹自动校验失效，示范朗读音频（`tts:`）按参数内容寻址复用，制作台二进制音频存于 `.data/_blobs/`。

## 项目结构与文件说明

项目采用 pnpm 工作区组织（Node + Hono + Vite+ + Playwright），前后端均采用原生 ESM，开发时可以直接运行前端源码，生产构建会打包并预压缩页面资源。

```text
.
├── apps/server/                 # Hono 后端服务包（@aipia-script-helper/server）
│   ├── src/
│   │   ├── index.ts             # Node 启动入口：加载配置、存储/缓存、安全头、字体重写与静态托管
│   │   ├── app.ts               # 平台无关的 Hono 应用工厂 createApp（鉴权、限流与全部 API 路由挂载）
│   │   ├── config.ts            # 环境变量解析、默认值与协议/中转 URL 规范化
│   │   ├── types.ts             # 剧本、段落、标注、分析、评审等核心领域类型定义
│   │   ├── routes/              # HTTP / SSE 接口层
│   │   │   ├── auth.ts          # 登录/登出与双维度防爆破限速
│   │   │   ├── me.ts            # 当前用户信息、今日配额、新手引导与个人书签凭据管理
│   │   │   ├── scripts.ts       # 个人书架（ETag 缓存）、剧本查找/浏览器代抓入库、封面与阅读进度
│   │   │   ├── import.ts        # 爱Pia戏书签全文导入（CORS + 请求头独立凭据校验）
│   │   │   ├── upload.ts        # 本地文件上传（.txt/.md/.docx/.pdf）与 SSE 进度推送
│   │   │   ├── annotate.ts      # AI 标注流式 SSE、后台任务订阅、暂停/续标与状态恢复
│   │   │   ├── analysis.ts      # 剧情分析逐字流式 SSE 与独立 AI 率/四维评分接口
│   │   │   ├── tags.ts          # 标签词表查询、用户标签纠错建议与管理员采纳/驳回
│   │   │   ├── tts.ts           # 示范朗读合成流、播放票据、角色预取与声音库查询
│   │   │   ├── studio.ts        # 有声剧制作台工程、画布、AI 说戏、单句/全本合成与导出下载
│   │   │   ├── admin.ts         # 工作台概览、全站剧本管理、用户与安全登录地区、审计日志
│   │   │   └── admin-settings.ts# 供应商/模型 CRUD、连接测试与试调用、标注/TTS/站点全局设置
│   │   ├── core/                # 平台无关的业务核心模块
│   │   │   ├── fetcher.ts       # 剧本链接/本号提取与浏览器提交详情校验
│   │   │   ├── parser.ts        # 爱Pia戏新旧编辑器 HTML/JSON 解析器与截断启发式检测
│   │   │   ├── aipiaxi-state.ts # 原站页面内嵌 JSON 状态提取（老编辑器回退）
│   │   │   ├── prompt.ts        # 演/景/心标注与剧情分析提示词及 JSON Schema
│   │   │   ├── annotator.ts     # 分块流式标注引擎、并发预取、断流重试与自适应检查点
│   │   │   ├── intensity-curve.ts # 实验性整本情绪强度曲线预排
│   │   │   ├── annotation-*.ts  # 标注缓存、后台任务注册表、进程锁与输出规范化
│   │   │   ├── analyzer.ts      # 完整剧本剧情分析与流式增量草稿预览（analysis-preview.ts）
│   │   │   ├── script-review.ts # 独立的 AI 率鉴评与四维剧本评分引擎
│   │   │   ├── llm*.ts          # 多协议 LLM 客户端（Anthropic / OpenAI Chat / Responses / Gemini）、流式解析、并发闸门、缓存兼容与试调用探针
│   │   │   ├── upload-*.ts      # 文件导入业务流水线、内容审核（moderation.ts）、AI 结构化（script-structure.ts）与文本提取（file-extract.ts）
│   │   │   ├── tags.ts          # 时代/类型标签体系、自动后台打标（auto-tag.ts）与建议队列（tag-suggestions.ts）
│   │   │   ├── clutter.ts       # 冠名/赞助/制作名单/作者后记自动识别与折叠
│   │   │   ├── tts*.ts          # Breeze TTS 2 合成、并发闸门、PCM 响度拉平与 MP3 编码、停连断句、多遍择优与播放任务
│   │   │   ├── voice-*.ts       # 预设音色库管理（voice-library.ts）与按场说戏的 AI 朗读导演（voice-director.ts）
│   │   │   ├── studio*.ts       # 有声剧画布数据模型、全本后台合成调度、MP3 帧拼接（mp3-frames.ts）与成片/字幕导出
│   │   │   ├── users.ts         # 账号管理、PBKDF2 密码哈希、会话迁移与鉴权
│   │   │   ├── library.ts       # 按账号隔离的个人书架与阅读进度
│   │   │   ├── quota.ts         # 每日用量配额计数、串行扣减与失败退还
│   │   │   ├── audit.ts         # 登录地区追踪、疑似共享检测与操作审计日志
│   │   │   └── script-*.ts      # 剧本入库/重解析服务、生命周期代际保护、事件钩子与元数据索引
│   │   ├── http/                # HTTP 基础设施（CSP 策略、弱 ETag、限流、字体 CDN 重写、审计 IP、视图裁剪与流式辅助）
│   │   ├── node/                # Node 专属适配：mammoth/pdf-parse 富文档提取与 DOCX 压缩包安全防护
│   │   ├── storage/             # KVStore / BlobStore 接口与原子落盘文件系统实现（FsStore / CachedStore / FsBlobStore）
│   │   └── cli/                 # 离线/定时批处理脚本：分类标签回填（backfill-tags.ts）与制作信息回填（backfill-clutter.ts）
│   └── test/                    # Vitest 单元测试与脱敏 fixtures（解析、标注、流式 JSON、提示缓存、Ultrafast、鉴权、存储等）
├── public/                      # 原生前端源码和静态资源
│   ├── index.html               # 书架与阅读器单页入口（按需加载阅读器资源与字体）
│   ├── login.html               # 登录页与功能预览卡片
│   ├── admin.html               # 管理后台页面（6 大分区）
│   ├── studio.html              # 管理员有声剧制作台页面
│   ├── css/                     # 分模块样式（base / app / shelf / reader / login / admin / studio / Noto Serif SC 字体表）
│   ├── js/                      # 原生 ES 模块（书架、阅读器、标注、分析、角色、TTS、BGM、书签、PDF 后台排版、后台管理、制作台画布及 vendor 依赖）
│   └── fonts/noto-serif-sc/     # 自托管 Noto Serif SC 分片字体与 PDF 字形映射表
├── test/ui/                     # Playwright 端到端浏览器测试（登录、缓存头、流式分析、标注断流恢复）
├── packages/config/             # 工作区共享 TypeScript 基础配置（base.json / node.json）
├── scripts/                     # 运维与评估脚本
│   ├── build-web.ts             # 按页面打包前端、生成预加载清单和压缩副本
│   ├── deploy.sh                # 打包校验、本地 --dry-run 预演与远程上传触发脚本
│   ├── deploy-activate.sh       # 生产端暂存依赖安装、冷启动自检、备份、systemd 切换与冒烟回滚
│   └── eval-ai-prob.ts          # AI 率评审校准脚本（对照脱敏校准样例验证阈值）
├── package.json                 # 根目录工作区脚本、Node/pnpm 版本约束与共享开发依赖
├── pnpm-workspace.yaml          # pnpm 工作区定义与依赖 catalog
├── vite.config.ts               # Vite+ 配置（格式化、Oxlint 类型感知检查与 Vitest 项目配置）
├── playwright.config.ts         # Playwright 浏览器测试配置
└── .env.example                 # 环境变量模板
```

## 开发与测试

工作区锁文件为 `pnpm-lock.yaml`，开发工具链由 Vite+（`vp`）统一驱动：

```bash
pnpm run typecheck                      # TypeScript 类型检查（根目录 + server）
pnpm test                               # 运行 apps/server/test Vitest 业务回归测试
pnpm exec playwright install chromium   # 首次运行浏览器测试前安装 Chromium
pnpm run test:ui                        # 运行 test/ui Playwright 端到端测试（临时数据目录）
pnpm run build                          # 构建 apps/server/dist/index.mjs 和 apps/server/dist/web/
PIA_TEST_BUILD=1 pnpm run test:ui       # 在本地用临时数据验证上一步的生产构建
pnpm run ready                          # 格式、静态检查、类型检查、单元测试、构建与 UI 测试全套验证
```

离线/定时回填脚本（默认只读演练，加 `--generate` 才调用模型并写入）：

```bash
node --env-file=.env apps/server/src/cli/backfill-tags.ts [--generate] [--max-generate=30]
node --env-file=.env apps/server/src/cli/backfill-clutter.ts [--generate] [--max-generate=30]
```

## 部署

本地预演可验证类型检查、单元测试、构建及发布包文件清单，无需 SSH 配置：

```bash
scripts/deploy.sh --dry-run
```

正式部署读取 `.env.deploy` 或 `PIA_SSH_*` 环境变量（要求 Git 工作区干净）：

- 生产目录位于 `/opt/pia`，主服务运行 `apps/server/dist/index.mjs`（`pia.service`），定时回填运行 `apps/server/src/cli/backfill-tags.ts` 与 `backfill-clutter.ts`（`pia-tag-backfill.service`）。
- 服务端与定时任务统一使用 `/opt/pia-runtime/node-<版本>/bin/node`（版本号取自根目录 `package.json` 的 `engines.node`）。
- 发布流程先在暂存目录冻结安装生产依赖并以临时数据目录冷启动验活，切换前停止服务并备份程序、systemd 单元、`.env` 与 `.data/` 至 `/var/backups/pia/`；切换后校验健康检查、CSP 响应头、未登录 401 保护及只读剧本加载，任何一步失败自动回滚。发布提交记录在 `RELEASE` 文件中。

## 已知限制

- 公开接口截断检测为启发式规则（`public-fetch` 且台词少于 20 句或正文 HTML 小于 12 KB 时标记 `maybeTruncated`），通过「可能不完整」徽章与书签全文导入兜底。
- 爱Pia戏解析规则基于当前新旧编辑器结构（`.xj-article` / `type="conversation"` / `label` 属性及页面内嵌 JSON 状态，当前 `PARSER_VERSION = 13`）；站方改版后需更新 [apps/server/src/core/parser.ts](apps/server/src/core/parser.ts) 并运行 fixtures 回归测试。
- 配额扣减、登录防爆破限速与文件/标注并发锁目前在单 Node 进程内串行化；如需多进程或多副本部署，需改用支持事务/CAS 或分布式锁的共享存储实现。
