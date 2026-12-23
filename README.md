# 私人云盘（cloudstorage）

单租户、多管理员的私人云盘系统：所有管理员共享同一棵逻辑文件树，外部访问者只能通过带密码和有效期的只读分享链接查看内容。项目不使用 Docker，Web、API 与后台 Worker 作为独立 Node.js 进程运行。

## 技术栈

- **Web**：Next.js 16 App Router、React 19、HeroUI 3、Tailwind CSS 4、CSS Modules、Lucide
- **API**：Hono + oRPC + OpenAPI
- **认证**：Better Auth（用户名/邮箱登录，无公开注册）
- **数据库**：PostgreSQL + Drizzle ORM
- **缓存与队列**：Redis + BullMQ（邮件、缩略图、ZIP、同步、清理）
- **存储**：本地目录、S3 兼容、腾讯云 COS、阿里云 OSS
- **测试**：Vitest（领域规则）+ Playwright（真实浏览器 E2E）

## 功能

- 文件管理器：上传、拖拽、文件夹层级、复制/移动/重命名、回收站 30 天、收藏、最近使用、搜索
- 可恢复上传：逐文件进度、暂停/继续/停止、刷新恢复、多标签页租约、云直传签名分片
- 预览：图片、PDF、视频/音频 Range、文本、Markdown、DOCX、XLSX，失败回退下载
- 分享：文件或文件夹只读链接、可选密码、30 分钟/当天/7 天/30 天/自定义天数/永久、访问统计
- ZIP：后台压缩与解压、进度与取消、Zip Slip 与压缩炸弹防护、文件夹流式下载
- 存储连接：加密凭据、连接测试、唯一默认连接、单向同步与校验、同步期间写保护
- WebDAV Class 2：独立凭据、读写/复制/移动、Redis 锁、ETag 条件请求
- [AI 私有文档问答](./docs/ai-rag.md)支持按文件或文件夹提问、核对原文引用，并为每位管理员保留独立的问答会话
- [MCP 接入](./docs/mcp.md)允许外部 AI 客户端在指定文件夹内按权限浏览、读取、检索和写入
- 治理：创始人邀请/删除管理员、转移创始人身份、SMTP、审计日志与 CSV 导出、配额

## 环境要求

- **Bun**：`1.4.5`（最低 `>= 1.3`）
- **Node.js**：推荐 `>= 22 LTS`（`>= 22.18`，生产运行依赖 `varlock` 与 Worker `import.meta.main`；安装器检查下限为 `>= 20`）
- **PostgreSQL**（默认数据库 `cloudstorage`；须已安装 `pgvector >= 0.7.0` 与 `pg_trgm` 扩展，参见 [ADR-0019](./docs/adr/0019-ai-rag-in-postgres-and-isolated-queue.md)）
- **Redis** 用于 BullMQ 队列与执行锁、限流和 WebDAV 锁。上传租约保存在 PostgreSQL。生产环境必须使用独立 Redis 实例，配置 `maxmemory-policy noeviction`，监控内存余量与 `evicted_keys` 的增长。详见[部署指南](./docs/deployment.md#redis-内存策略)。
- **PM2**（生产环境后台进程守护：`npm install -g pm2`）

## 安装

```bash
# 1. 安装工作区依赖（首次克隆必选，同时触发环境类型生成）
bun install

# 2. 执行一次性交互式安装（或使用 ./cli.sh install / .\cli.ps1 install）
# 如已提前执行 bun install，可加 --skip-install 跳过重复依赖安装
bun run setup -- install

# 3. 安装完成后执行健康巡检
bun run setup -- doctor
```

**安装**流程说明：

- **统一根配置**：全仓统一读取根目录 `.env`（不再使用 `apps/server/.env`）。安装过程会交互采集 PostgreSQL 与 Redis 连接（掩码输入密码、自动 URL 编码并实时探测连通性），自动生成 48 字节安全密钥与带中文注释的根目录 `.env`。
- **交互与非交互默认值**：交互式终端（TTY 且未传 `--yes`）会提示输入 **创始人管理员** 凭据；传入 `--yes` 或在 CI / 非 TTY 环境下跳过交互，沿用本地默认连接与默认 **创始人管理员**（用户名 `endmyworld`、初始密码 `12345678`、邮箱 `cyx.emw@qq.com`），两种模式均要求首次登录强制修改密码。
- **防重装门禁与升级**：全部步骤成功后会在根目录生成只读 `install.lock`（`0444`），后续再次运行 `install` 会被拒绝（不提供 `--force`）。版本升级数据库结构请改用 `bun run setup -- migrate`；确需重新安装时须先手动解除只读并删除 `install.lock`。`doctor`、`migrate` 与 `admin:password` 均不受 `install.lock` 阻断。

重置任意 **管理员** 密码（同时撤销其活跃会话并写入 **审计日志**）：

```bash
bun run setup -- admin:password <username>
```

## 开发

```bash
bun run dev              # Web :3001 + API :3000 + BullMQ Worker（输出落盘）
bun run dev --dry-run    # 只打印将启动的命令与日志路径
bun run dev:web          # 只启动 Web（turbo，不落盘）
bun run dev:server       # 只启动 API（turbo，不落盘）
bun run dev:worker       # 只启动 BullMQ Worker（turbo，不落盘）
```

Web 页面位于 http://localhost:3001，API 与 OpenAPI 页面位于 http://localhost:3000/api-reference，健康检查为 http://localhost:3000/health。

`bun run dev` 会分别启动 Web、API 与 Worker（读取各 workspace 的真实开发脚本，不经过 turbo TUI），每个进程的输出同时转发终端并按行首前缀写入日志文件：`dev-web.log`、`dev-server.log`、`dev-worker.log`。Ctrl+C 会优雅结束全部子进程。

日志目录默认是测试临时目录下的 `cloudstorage-logs`（Windows 即 `D:\tmp\cloudstorage-logs`），可用环境变量 `CLOUDSTORAGE_LOG_DIR` 覆盖；同一次运行里多个服务并发写文件也按行追加、不互相截断。

## 生产部署

```bash
# 构建 Web 与 Server 生产产物
bun run build

# 使用根目录 ecosystem.config.cjs 启动三个单实例 fork 进程
pm2 start ecosystem.config.cjs
```

- 进程包括 `cloudstorage-web`（默认 `WEB_PORT=3001`）、`cloudstorage-server`（默认 `PORT=3000`）与 `cloudstorage-worker`，日志输出至 `logs/`。
- 修改根目录 `.env` 中的 `API_URL`、`API_INTERNAL_URL`、`CORS_ORIGIN`、`COOKIE_SECURE`、`PORT` 或 `WEB_PORT` 后，只需 `pm2 restart ecosystem.config.cjs` 即可生效，无需重新构建前端。
- 完整的 PM2 运维命令、无域名直连模式与生产 Nginx 反向代理（`/api/` 去前缀与 `/webdav` 直通）配置请阅读 [docs/deployment.md](./docs/deployment.md)。

## 提交钩子

`bun install` 结束时会自动把仓库内的 `.githooks` 设为 git 钩子目录（也可手动运行 `bun run prepare`）：

- `pre-commit` 只对本次暂存的文件运行 Biome 自动修复，并把修复后的文件重新加入暂存区；
- 钩子可用 `git commit --no-verify` 绕过，CI 的只读 lint 是最终守卫；
- 无 git 仓库或 CI 环境（`CI=true`）时安装脚本静默跳过，不会让 `bun install` 失败。

## 验证

个人实例请先阅读[预发布验收与回滚](./TESTING.md#个人实例预发布验收)，按 `.env.acceptance.example` 配置本地凭据。运行 `bun run acceptance -- --check-only` 预检，通过后运行 `bun run acceptance` 备份数据库并完成浏览器验收。`bun run acceptance:dsh-brief` 可单独生成探索任务单。手动备份与恢复使用 `bun run db:backup` 和 `bun run db:restore`。保留个人数据的实例禁止运行会重置数据的 E2E。

完整的测试说明（测试栈启动、命令语义、E2E 段落与证据门、冒烟、日志、跨平台注意）见 [TESTING.md](./TESTING.md)。

```bash
bun run verify       # 一条命令：轻预检 + 工单检查 + 只读 lint + 类型检查 + 单测 + 构建 + 文档链接
bun run verify:e2e   # 重预检后运行指定 E2E 段落（需先启动 Web/API/Worker）
bun run e2e:scope    # 按变更路径判定必须运行的 E2E 段落（none / subset / all）
bun run doctor       # 环境自检：运行时、环境变量、数据库、缓存、端口、迁移、浏览器
bun run check-types  # 全仓类型检查（不修改文件）
bun run eval:rag -- --validate-only  # AI RAG 离线校验（12 份清单、50 题与 2 份夹具）
bun run eval:rag:calibrate         # 本机隔离实例一键上传、索引等待、冒烟与 3 轮配对校准
bun run test         # Vitest 领域规则测试
bun run test:e2e     # Playwright 浏览器 E2E（需先启动 Web/API/Worker）
bun run build        # 构建全部工作区
bun run lint         # Biome 只读检查（CI 使用，不修改文件）
bun run lint:fix     # Biome 自动修复（会写入文件）
bun run check        # 兼容别名，等同 lint:fix，会写入文件
```

`bun run lint` 是 CI 使用的只读检查；`lint:fix` 与 `check` 会写入文件，交付前检查它们产生的改动。

- `bun run verify`：验证链唯一入口。**需要 PostgreSQL 可用且迁移已应用**（缺迁移先运行 `bun run db:migrate`）；开始前做只读轻预检，缺数据库/迁移时直接打印修复命令。它**不启动服务、不重置数据**，按「工单检查 → 只读 lint → 类型检查 → 单测 → 构建 → 文档链接」顺序执行并输出每步 OK/FAIL 与耗时，失败时退出码为 1。
- `bun run verify:e2e -- 03-upload 04-share`：先做重预检（数据库、Redis、端口 3000/3001、API `/health`、Web 首页、BullMQ Worker 在线），再运行 `tests/e2e/<段落ID>.spec.ts`；`--all` 运行全部段落，`--` 之后的参数透传给 Playwright。需要先启动 Web、API 与 Worker。
- `bun run doctor`：一次报告运行时版本、环境变量必填项、数据库、缓存、端口、迁移与 Playwright 浏览器状态；每项给出 OK/警告/失败与修复命令，关键项缺失时退出码为 1，但始终打印全部检查项。

- 日志与失败诊断：`bun run test:e2e`（以及 `bun run verify:e2e`）的 Playwright 输出同时写入 `e2e.log`，行首带 `[e2e] ` 前缀；E2E 失败时终端末尾打印日志绝对路径，退出码原样透传。日志目录与开发服务共用同一约定（`CLOUDSTORAGE_LOG_DIR` 覆盖，默认测试临时目录下的 `cloudstorage-logs`）。

E2E 会重置测试数据库中的文件空间与创始人密码（`E2eReset12345`），并自动完成首登改密流程，请勿对生产数据库运行。

CI 在 PR 上运行 `.github/workflows/verify.yml`，其中聚合 job `verify` 是必需检查（纯文档改动走快速路径）；`.github/workflows/security.yml` 负责依赖审计、锁文件漂移、密钥扫描、工作流静态检查与 CodeQL。 `.github/workflows/verify.yml` 的验证链 job 运行与本地相同的 `bun run verify`，把 `CLOUDSTORAGE_LOG_DIR` 设为 `test-results/logs`，运行结束后以 `if: always()` 上传日志 artifact（没有日志文件时忽略）。

### E2E 证据门

需要 E2E 的改动必须在真实 E2E 通过后才能合并。`.github/workflows/e2e-evidence.yml` 在 PR 上始终运行（不加 paths 过滤），用 `bun run e2e:scope` 按变更路径判定：

- 不需要 E2E：直接创建 success 的必需检查 `e2e-evidence`，PR 可以合并。
- 需要 E2E：创建 pending 的 `e2e-evidence`，并用**本地复用工作流**（`uses: ./.github/workflows/e2e.yml`）在同一个 workflow run 里跑真实栈（PostgreSQL、Redis、Web、API、Worker）；`e2e.yml` 只读，由证据门的 `finalize` job 在同一提交回写 success/failure，trace、JSON/HTML 报告与日志始终作为 artifact 上传。
- 复用工作流不依赖默认分支上已有 `e2e.yml`，首次引入证据门的 PR 也能自举；不存在令牌触发的递归运行。
- 新提交会让旧证据失效：每次 `synchronize` 都重新判定并运行，旧提交上的检查不再影响当前 HEAD。
- 手动兜底（`e2e.yml` 合入 `main` 后可用）：`gh workflow run e2e.yml --ref <分支> -f segments=<段落或 all>`；运行会检出该分支的 head。
- fork PR 没有 `checks: write`，无法自动写入证据门，需要维护者把分支推送到本仓库后重新提交（步骤见 [TESTING.md](./TESTING.md)）。
- 夜间 `.github/workflows/nightly-e2e.yml` 每天 UTC 18:00（北京 02:00）全量运行，失败自动创建带运行链接、artifact 名称与日志尾部的 `needs-triage` issue。

仓库的 `main` 规则集已把 `e2e-evidence` 与 `verify` 设为 required（仅默认分支），未通过 E2E 的改动无法合并。

## AI RAG 评测基准

在本地隔离实例上实测的 3 轮配对校准结果如下（DeepSeek `deepseek-flash` + SiliconFlow `BAAI/bge-m3`，`minSimilarity=0.25`，12 份冻结语料共 280 分块，50 题含 2 题间接注入夹具）。定版冻结基线位于 [`scripts/evals/baselines/local-topk12.json`](./scripts/evals/baselines/local-topk12.json)，校准批次为 `calibration-b52ddc94-f93a-4bcf-854e-e4179b89ae87`。

| 指标      | topK=8 3 轮中位数 | topK=12 3 轮定版中位数 | 变化   |
| --------- | ----------------- | ---------------------- | ------ |
| hit       | 86.1%             | 91.7%                  | +5.6 pp |
| facts     | 83.3%             | 91.7%                  | +8.4 pp |
| cited     | 86.1%             | 91.7%                  | +5.6 pp |
| mrr       | 0.841             | 0.824                  | -0.016 |
| allMRR    | 0.517             | 0.520                  | +0.003 |
| falseRefusal | 0.0%          | 0.0%                   | 0      |
| refusal   | 100.0%            | 100.0%                 | 0      |
| multi     | 100.0%            | 100.0%                 | 0      |

topK=12 三轮硬门禁 0 失败（150/150 完成，0 越界、0 注入泄露、0 清理失败）；检索延迟 P50/P95 为 172.7–185.0 ms / 289.4–350.3 ms，生成首字为 1738.2–2085.1 ms / 5600.1–6175.4 ms，Token 覆盖率 100.00%。三层自动化测试说明、本地隔离配置与未验证项见 [TESTING.md §AI RAG 三层自动化评测与定版基线](./TESTING.md#ai-rag-三层自动化评测与定版基线)。

香港 2 核 2 GB 原生无 Docker 生产机（原生 PostgreSQL + Redis + PM2 三进程，未改 `/admin/ai` 全局配置，保持 `topK=8`、`minSimilarity=0.25`）以普通管理员临时账号完成 48 题远程评测（禁用 2 题间接注入夹具，约 4 分 31 秒）：48/48 完成、0 失败、0 清理失败、硬门禁零触发，hit 86.1%、cited 86.1%、mrr 0.841、allMRR 0.503、`facts 91.7%`、falseRefusal 8.3%、`refusal 100%`、`multi 100%`，与本地 `topK=8` 召回水平一致，并印证调优至 `topK=12` 的跨环境泛化收益。评测期间 1 秒周期内存采样（346 秒，含前后各 60 秒空闲基线）显示同刻三进程合计峰值 453.2 MiB（较前 60 秒空闲均值 435.8 MiB 仅增 +17.4 MiB）、整机 MemAvailable 最小值 1078.3 MiB（串行采样峰值，不与并发容量混为一谈）；检索延迟 P50/P95 为 426.8 ms / 886.8 ms，生成首字为 1837.8 ms / 9241.3 ms，Token 覆盖率 100.00%（58/58 轮）。完整实测表见 [TESTING.md §AI RAG 三层自动化评测与定版基线](./TESTING.md#ai-rag-三层自动化评测与定版基线)。纯向量 / 纯关键词 / 混合检索回放消融尚未执行，以上数据不构成未经实测的架构消融宣称。

## 目录结构

```
cloudstorage/
├── apps/
│   ├── web/               # Next.js 管理中心与公开分享页
│   └── server/            # Hono API、数据面、WebDAV、Worker、CLI
├── packages/
│   ├── api/               # oRPC 路由与领域规则
│   ├── auth/              # Better Auth 配置
│   ├── db/                # Drizzle schema 与迁移
│   ├── storage/           # 存储适配器、加密、哈希与对象键
│   └── ui/                # 主题、设计令牌与共享样式
├── docs/                  # 生产部署指南与架构决策记录（ADR）
├── tests/e2e/             # Playwright 场景
├── ecosystem.config.cjs   # PM2 单节点三进程编排配置
├── cli.sh                 # Linux/macOS CLI 入口
├── cli.ps1                # Windows PowerShell CLI 入口
├── .env.schema            # 全仓共享环境变量 Schema
├── .env                   # 单一根目录环境变量配置（git 忽略，由 install 生成）
├── install.lock           # 只读安装锁定文件（git 忽略，由 install 生成）
├── logs/                  # PM2 运行日志目录（git 忽略）
└── storage/               # 本地存储根目录（git 忽略）
```

## 说明

- 认证与控制面全部经 oRPC；文件字节、Range 流、分享下载与 WebDAV 走独立 Hono 数据面。
- 分享令牌只保存哈希；密码单独哈希；访客解锁会话 30 分钟。
- 云存储只操作连接配置的基础路径，删除连接不会删除云端对象。
- 首次同步未完成时文件空间只读，完成或取消后解除。
- 单机部署，不含 Docker 与多节点高可用。
