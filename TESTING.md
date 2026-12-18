# 测试与验证指南

本文件是仓库测试说明的**唯一来源**，合并并取代已删除的 `TEST_INFRA.md` 与 `TEST_READY.md`。
内容以当前实现为准：命令来自 `package.json` 与 `scripts/`，CI 契约来自 `.github/workflows/`。
决策背景与取舍见 [ADR-0016：验证链与 CI 门禁](./docs/adr/0016-verification-chain-and-ci-gate.md)。

流程词固定为四个：**验证链**（`verify` 一条命令负责的检查序列）、**门禁**（CI 上阻断合并的必需检查）、
**测试栈**（PostgreSQL、Redis、Web、API、Worker 组成的真实运行环境）、**工单检查器**（`tracker:check`）。
它们是工程流程词，不进入产品术语表 [GLOSSARY.md](./GLOSSARY.md)。

## 测试栈

| 组件       | 要求                                                                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bun        | `1.4.5`（见 `packageManager` 与 `bun.lock`），依赖统一用 `bun install`                                                                                                       |
| Node       | 本机验收基线为 `26`；[README.md](./README.md) 写明生产推荐 `>= 22 LTS`，`doctor` 检查下限                                                                                    |
| PostgreSQL | 默认 `127.0.0.1:5432`，数据库 `cloudstorage`，须具备 `pgvector >= 0.7.0`（`vector`）与 `pg_trgm` 扩展；本机 Docker 建议使用 `pgvector/pgvector:pg17` 镜像（容器名 `pg-dev`） |
| Redis      | 默认 `127.0.0.1:6379`，本机由 Docker 容器 `redis-dev` 提供                                                                                                                   |
| 根 `.env`  | 由安装流程生成，包含 `DATABASE_URL`、`REDIS_URL`、`BETTER_AUTH_SECRET`、`STORAGE_ENCRYPTION_KEY`                                                                             |

「产品不使用 Docker」是既有架构决策（ADR-0007、ADR-0012）；上面的 `pg-dev` / `redis-dev` 只用于本机开发与测试基建，
不属于交付物。产品本身始终是 Web、API、Worker 三个 Node.js 进程。

上传租约保存在 PostgreSQL。Redis 保存 BullMQ 队列与执行锁、限流状态和 WebDAV 锁。
生产环境必须使用独立 Redis 实例，设置 `maxmemory-policy noeviction` 并监控内存余量和 `evicted_keys` 的增长。
测试栈也建议使用相同策略，避免内存紧张时丢失任务或锁。

### 启动步骤

```bash
# 1. 本地服务（已在运行可跳过）
docker start pg-dev redis-dev

# 2. 安装依赖（会同时生成环境类型并安装提交钩子）
bun install

# 3. 应用数据库迁移（测试栈就绪的必要条件）
bun run db:migrate

# 4. 环境自检：缺什么、怎么修一次说清
bun run doctor

# 5. 启动 Web（:3001）、API（:3000）与 BullMQ Worker 三个开发进程
bun run dev
```

`bun run dev` 的入口是 `scripts/dev.ts`，它分别启动三个真实开发脚本，输出按 `[web]` / `[server]` / `[worker]`
前缀同时转发终端并写入日志文件。Ctrl+C 会优雅结束全部子进程。只需要 Web 与 API 时可用
`bun run dev:web` / `bun run dev:server`；涉及邮件、ZIP、缩略图、同步或清理时必须同时启动 Worker。

### 就绪判定

- API：`http://127.0.0.1:3000/health` 返回 200 且 `status=ok`（数据库、Redis、存储目录与队列都通过时才为 `ok`，否则 503 `degraded`）。
- Web：`http://127.0.0.1:3001/` 可访问（E2E 默认用 127.0.0.1，避免 localhost 解析到 IPv6）。
- Worker：BullMQ 队列有在线 Worker 连接（`verify:e2e` 的重预检会检查）。
- 需要更细的诊断时运行 `bun run doctor`，它始终打印全部检查项。

`bun run doctor` 先用 `PING` 验证 Redis 连通性，再只读查询 `INFO memory` 中的 `maxmemory_policy`。
`noeviction` 通过，其他策略触发警告。权限受限时显示「策略未知」，请在管理控制台人工确认。
策略警告不影响连通性判定或退出码，自检和安装器均不会修改 Redis 配置。
修复与持久化方法见[部署指南](./docs/deployment.md#redis-内存策略)。

### 测试临时目录

Vitest、Playwright 与测试脚本统一使用测试临时目录：Windows 默认 `D:\tmp`，由根目录 `test-temp.ts` 解析；
其他平台保持系统默认。不要手工在命令前设置 `TMP` / `TEMP`，需要换目录时设置 `CLOUDSTORAGE_TEST_TMP`；
Playwright 由 `scripts/run-playwright.ts` 在启动子进程前设置 `TMP` / `TEMP` / `TMPDIR`。
工具脚本通过 `scripts/lib/env.ts` 的 `resolveRootDir()` 解析仓库根目录：优先 `CLOUDSTORAGE_ROOT`，
默认当前工作目录（测试 fixture 依赖这个接缝）；`run-playwright.ts` 与 `log-capture.ts` 仍按 `process.cwd()`
启动子进程，需要在仓库根运行。

## 命令总表

退出码约定：`0` 成功、`1` 检查失败、`2` 参数用法错误。带 `--json` 的输出在 stdout 只有一行 JSON，
人工可读信息写入 stderr。

| 命令                                                          | 作用                                                                                                                      | 前置要求                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `bun run verify`                                              | **验证链**唯一入口：工单检查 → 只读 lint → 类型检查 → 单测 → 构建 → 文档链接；每步打印 OK/FAIL 与耗时                     | PostgreSQL 可用且迁移已应用；不启动服务、不重置数据                         |
| `bun run verify:e2e -- <段落ID...> \| --all`                  | 重预检（数据库、Redis、端口、API 健康、Web 首页、Worker 在线）后运行指定 E2E 段落；`--` 之后的参数透传给 Playwright       | 测试栈已启动                                                                |
| `bun run doctor`                                              | 环境自检：运行时版本、环境变量必填项、数据库、缓存、端口、迁移、Playwright 浏览器；每项给修复命令                         | 无；关键项缺失时退出码 1，但始终打印全部检查项                              |
| `bun run e2e:scope`                                           | 按变更路径判定必须运行的 E2E 段落，输出 `none` / `subset` / `all`                                                         | 默认与 `origin/main`（不存在时 `main`）的 merge-base 比较；也可用 `--stdin` |
| `bun run smoke`                                               | 功能冒烟：先打印前置条件，再运行 `apps/server/tests/feature-smoke.ts`                                                     | API 已启动；会写入并删除测试数据                                            |
| `bun run smoke:live`                                          | 实机冒烟：先打印前置条件，再运行 `apps/server/tests/live-smoke.ts`                                                        | API 已启动；首次登录改密时会修改创始人密码                                  |
| `bun run test`                                                | Vitest 领域规则与工具测试（`apps/*/tests`、`tests/tools`）                                                                | 单测需要 PostgreSQL 与迁移；不需要 Redis                                    |
| `bun run test:e2e`                                            | Playwright 浏览器 E2E，入口 `scripts/run-playwright.ts`（日志落盘、退出码透传）                                           | 测试栈已启动；会重置测试数据库中的文件空间与创始人密码                      |
| `bun run lint`                                                | Biome 只读检查，不修改文件；CI 使用                                                                                       | 无                                                                          |
| `bun run lint:fix`                                            | Biome 格式化与安全修复，**会直接写入文件**                                                                                | 无                                                                          |
| `bun run check`                                               | 兼容旧用法的别名，等同 `lint:fix`，**会写入文件**                                                                         | 无                                                                          |
| `bun run docs:links`                                          | 文档相对链接检查；已接入 `verify` 的最后一步                                                                              | 在 git 仓库内运行                                                           |
| `bun run worktree:bootstrap -- --path <目录> --branch <分支>` | 从 `integration/dev-environment-hardening`（可用 `--base` 覆盖）创建独立工作树、复制根 `.env`、安装依赖并执行类型检查自检 | 仓库根有 `.env`；目标路径与分支都不存在；只引导不清理                       |
| `bun run tracker:check`                                       | **工单检查器**：检查 `.scratch/*/spec.md` 与 `.scratch/*/issues/*.md` 的状态、阻塞与验收勾选                              | `.scratch/` 存在；`--dir <feature>` 只看一个功能目录                        |

其他常用命令：`bun run check-types`（全仓类型检查）、`bun run build`（构建受影响工作区）、
`bun run db:migrate`（应用迁移）、`bun run prepare`（安装提交钩子）。

## E2E 段落与证据门

### 段落

段落 ID 等于 `tests/e2e/<id>.spec.ts` 的文件名（去扩展名），当前共 12 段：

| 段落                   | 覆盖内容                                                                        |
| ---------------------- | ------------------------------------------------------------------------------- |
| `01-auth`              | 登录、会话、密码修改、创始人保护                                                |
| `02-files`             | 文件夹/文件 CRUD、重命名、移动、搜索、收藏、回收站                              |
| `03-upload`            | 单文件/分片上传、暂停恢复、缩略图与预览数据面                                   |
| `04-share`             | 公开/密码分享、相对分享链接、浏览、ZIP 下载、撤销                               |
| `05-archive`           | 批量压缩/解压后台任务与回收站管理                                               |
| `06-webdav`            | WebDAV 凭据生命周期与协议方法（`/api/webdav` 入口）                             |
| `07-admin-storage`     | 存储连接、审计导出、SMTP、临时密码邀请回退、管理员权限                          |
| `08-domain-free-proxy` | 同源 `/api` 代理、零直连、`/api/auth/*` 404、CORS、Cookie 与 Range              |
| `09-otp-flows`         | 6 位验证码：改邮箱、重置密码、邀请、冷却、重发失效、锁定与用途隔离              |
| `10-upload-recovery`   | 上传任务恢复、刷新续传、多标签页租约与清理                                      |
| `11-ai-rag`            | AI 模型配置探活、四格式自动索引与重试、流式问答、拒答、引用定位与权限隔离       |
| `12-mcp-server`        | MCP 凭据与接入设置页、直连与同源代理 `/mcp`、沙箱读写与语义检索、撤销与审计追溯 |

运行示例：

```bash
bun run verify:e2e -- 03-upload 04-share
bun run verify:e2e -- --all
bun run verify:e2e -- 01-auth -- --grep 登录
```

`bun run test:e2e` 直接调用 Playwright，不经过重预检，适合调试；`verify:e2e` 是带前置检查的正式入口。

### 范围判定

`scripts/lib/e2e-scope-map.ts` 是「路径 → 段落」映射的**唯一数据源**：

- 上传数据面/分片 → `03-upload`、`08-domain-free-proxy`、`10-upload-recovery`；
  上传清理（`packages/api/src/uploads/cleanup.ts`）同时命中 `03-upload`、`05-archive`、`10-upload-recovery`；
  同源代理（`apps/web/src/proxy.ts`、`apps/web/src/lib/api-proxy.ts`、`apps/web/src/app/api/**`）同时承载上传、
  WebDAV 与 MCP 双入口，因此取并集命中 `03-upload`、`08-domain-free-proxy`、`10-upload-recovery`、`12-mcp-server`；
- 认证与一次性验证码 → `01-auth`、`09-otp-flows`；分享 → `04-share`；WebDAV → `06-webdav`；
  MCP 模块（`packages/api/src/mcp.ts`、`packages/api/src/mcp/**`）、控制面路由（`packages/api/src/routers/mcp.ts`）
  与 MCP 接入设置页（`apps/web/src/app/(drive)/settings/mcp/**`、`apps/web/src/components/settings/*mcp*`）→ `12-mcp-server`；
  设置页共享样式（`apps/web/src/components/settings/settings.module.css`）由个人资料、WebDAV 与 MCP 接入页共用，
  取并集命中 `07-admin-storage`、`09-otp-flows`、`12-mcp-server`；
- 文件与回收站 → `02-files`；后台任务 → `05-archive`；存储适配器与管理页 → `07-admin-storage`；
  AI 私有文档问答（RAG）前端 → `11-ai-rag`；AI 深度模块与索引 schema（`packages/api/src/ai.ts`、
  `packages/api/src/ai/**`、`packages/api/src/routers/ai.ts`、`packages/db/src/schema/ai.ts`）由 Web 问答与
  MCP 语义检索共享，取并集命中 `11-ai-rag`、`12-mcp-server`；
- 测试基建与配置（`tests/e2e/**`、`playwright.config.ts`、E2E 工作流等）→ 全部段落；
- 纯文档与议题目录（`.md`、`docs/**`、`.scratch/**`）→ 不需要 E2E；
- **任何未命中显式规则的路径一律落到全量兜底**（安全兜底，漏测必须是响亮的）；
  只有明确的文档/议题目录（`.md`、`docs/**`、`.scratch/**`、`LICENSE*`）不要求 E2E。

映射完整性由 `tests/tools/e2e-scope.test.ts` 守住：枚举仓库树与 `tests/e2e/*.spec.ts`，
新增段落或新增应用/包目录不会被静默漏掉。PR 上的 `e2e-scope` job 只写摘要，不阻断合并。

### 证据门

`e2e-evidence` 是 PR 上的硬**门禁**（`.github/workflows/e2e-evidence.yml`，不加路径过滤）：

- 不需要 E2E：直接创建 `success` 的 `e2e-evidence`，PR 可合并。
- 需要 E2E：先创建 pending 检查，再以**本地复用工作流**（`uses: ./.github/workflows/e2e.yml`）在同一个
  workflow run 里跑真实栈（PostgreSQL、Redis、Web、API、Worker）；`e2e.yml` 本身只读，
  由证据门的 `finalize` job 依据它的结果在同一提交回写 success/failure，并附带运行链接与 artifact 名称。
- 复用工作流不依赖默认分支上已存在 `e2e.yml`，所以首次引入证据门的 PR 也能自举；也不存在令牌触发的递归运行。
- 新提交会重新判定并运行，旧提交上的证据自动失效；创建新检查前会把同一 SHA 上遗留的
  `in_progress` / `queued` 检查置为 neutral；复用工作流异常结束时 `finalize` job 会把未完成的检查置为 failure。
- 手动兜底（`e2e.yml` 合入 `main` 后可用）：`gh workflow run e2e.yml --ref <分支> -f segments=<段落或 all>`；
  运行会检出该分支的 head（不接受任意 SHA 输入）。`workflow_dispatch` 要求工作流已存在于默认分支，因此首次 PR 期间不能依赖这条命令。
- **fork PR（当前不做自动门禁）**：fork PR 的 `GITHUB_TOKEN` 是只读的，没有 `checks: write`，
  证据门无法创建或回写 `e2e-evidence`，该 PR 会保持未通过。需要时按以下步骤处理：
  1. `git fetch https://github.com/<fork-owner>/cloudStorage.git <headRefName>`，取回 fork 的提交；
  2. 推送到本仓库的 `review/pr-<编号>` 分支，用该分支向目标分支开内部 PR（同一提交，保留原作者信息）；
  3. 内部 PR 上正常运行 `verify` 与 `e2e-evidence`，通过后合并，并在原 fork PR 评论原因后关闭。
     贡献者更新提交时重复第 1–2 步，并用 `git push --force-with-lease` 更新内部署分支。

E2E 运行策略：本地 `retries: 0`（让时序 flake 暴露），CI 为 `retries: 1` 并保留 trace、截图与 JSON/HTML 报告；
任何运行都上传 `test-results/**`、`playwright-report/**` 作为 artifact。夜间 `.github/workflows/nightly-e2e.yml`
每天 UTC 18:00（北京 02:00）全量运行，失败自动创建带运行链接、artifact 名称与日志尾部的 `needs-triage` issue。

仓库的 `main` 分支规则集已把 `verify` 与 `e2e-evidence` 设为 required（仅默认分支；功能分支与集成分支不受必需检查约束），门禁会真正阻断合并。
E2E 会重置测试数据库中的文件空间与创始人密码（重置为 `E2eReset12345`），**禁止对生产数据库运行**。

## 冒烟命令

两个命令都是正式入口，共用同一套前置条件打印与退出码约定；冒烟逻辑本身仍在底层测试脚本里，入口只做包装。

```bash
bun run smoke                    # 功能冒烟（feature-smoke.ts）
bun run smoke -- --check-only    # 只打印并检查前置条件，不执行冒烟
bun run smoke:live               # 实机冒烟（live-smoke.ts）
bun run smoke:live -- --json     # 机器可读结果
```

执行前会打印：

1. 目标地址：默认 `http://127.0.0.1:3000`，可用环境变量 `BASE_URL` 覆盖（只支持 http/https）。
2. API `/health` 可达性与状态：不可达或被降级时给出原因，并提示修复命令（`bun run dev` / `bun run doctor`）。
3. 所需账号环境变量：未设置时回退底层脚本内置默认值；密码类变量只显示「已设置（已隐藏）」。

| 命令                 | 账号环境变量                               | 数据影响                                                               |
| -------------------- | ------------------------------------------ | ---------------------------------------------------------------------- |
| `bun run smoke`      | `SMOKE_USERNAME`、`SMOKE_PASSWORD`         | 会创建并删除测试文件夹/文件、分享、WebDAV 凭据与管理员邀请             |
| `bun run smoke:live` | `SMOKE_OLD_PASSWORD`、`SMOKE_NEW_PASSWORD` | 会在创始人账号下创建并删除测试数据；首次登录要求改密时会修改创始人密码 |

`--check-only` 只检查前置条件（健康检查通过则退出码 0，不可达则 1），`--json` 让 stdout 只有一行 JSON。
前置条件通过后入口以子进程运行底层脚本，并**原样透传其退出码**。

## 日志

开发服务与 E2E 的输出同时写入固定日志目录，失败后可以回看完整输出而不是终端尾部：

- 目录：`CLOUDSTORAGE_LOG_DIR` 覆盖；默认 `<测试临时目录>/cloudstorage-logs`（Windows 即 `D:\tmp\cloudstorage-logs`）。
- 文件：`dev-web.log`、`dev-server.log`、`dev-worker.log`、`e2e.log`。
- 每行以 `[web] ` / `[server] ` / `[worker] ` / `[e2e] ` 前缀开头；多进程写同一文件时按行追加，不互相截断。
- 失败时终端末尾打印日志绝对路径，退出码原样透传。
- 新脚本需要落盘时复用 `scripts/lib/logs.ts` 与 `scripts/log-capture.ts` 的进程接缝，不要另写一套。

CI 把 `CLOUDSTORAGE_LOG_DIR` 设为 `test-results/logs` 并以 `if: always()` 上传 artifact：
单测 job 的 artifact 名为 `unit-test-logs`，真实栈 E2E 的 artifact 名为 `e2e-evidence-results`
（同时包含 trace、JSON/HTML 报告与日志）。

## 跨平台注意

- **行尾**：`.gitattributes` 规定文本文件统一 LF（`* text=auto eol=lf`），只有 `.bat` / `.cmd` / `.ps1` 保留 CRLF。
  本机 git 全局 `core.autocrlf=true` 时也不会产生整文件行尾 diff；发现整仓格式差异先检查 `.gitattributes` 是否生效。
- **命令**：文档命令以 bash 形式给出；Windows PowerShell 下用 `;` 代替 `&&`、`$env:NAME=` 代替 `export NAME=`。
  仓库脚本一律用 Node/Bun API 或 `spawn` 数组参数，不依赖 shell 拼接，因此两个平台走同一入口。
- **受限沙箱的验证兜底**：`verify` 默认严格按 turbo 执行，任何失败都如实失败；只在受限环境（如 DSH 沙箱）
  确认 turbo 无法写工作树时，才设置 `CLOUDSTORAGE_VERIFY_ALLOW_FALLBACK=1` 启用逐工作区等价兜底，
  输出会明确提示该开关；不设置时不会自动兜底。
- **临时目录**：Windows 默认 `D:\tmp`（避免用户 Temp 目录的 ACL 拒绝）；不要手工设置 `TMP` / `TEMP`，
  需要换目录用 `CLOUDSTORAGE_TEST_TMP`。
- **路径**：脚本与测试使用 `node:path` 处理分隔符；需要传给 git 的仓库相对路径统一用正斜杠。
- **提交钩子**：`bun install` 会自动把 `.githooks` 设为钩子目录（无 git 仓库或 `CI=true` 时静默跳过，也可手动
  `bun run prepare`）。`pre-commit` 对暂存文件运行 Biome 并重新暂存；暂存区包含 `.scratch/` 变更时还会运行工单检查器。
  钩子可用 `git commit --no-verify` 绕过，CI 的只读 lint 是最终守卫。
- **Windows CI**：`.github/workflows/verify.yml` 的 Windows matrix 只运行 `bun run lint`、`check-types`、`build`，
  不连数据库，用来暴露行尾与路径回归。

## 工单检查器与关闭工单

工单与规格以 Markdown 存放在 `.scratch/<feature>/`，机器检查入口是 `bun run tracker:check`：

```bash
bun run tracker:check                 # 检查全部规格与工单
bun run tracker:check --dir <feature> # 只检查一个功能目录
bun run tracker:check --json          # 单行 JSON：{ ok, violations: [...] }
```

退出码：`0` 通过、`1` 存在违规、`2` 参数用法错误。它已接入 `bun run verify` 的第一步。关闭工单的固定步骤
（勾选验收、改状态、写证据、跑检查、提交）见 [议题跟踪器说明](./docs/agents/issue-tracker.md)；状态标签映射见
[Triage 标签](./docs/agents/triage-labels.md)。

## 相关文档

- [ADR-0016：验证链与 CI 门禁](./docs/adr/0016-verification-chain-and-ci-gate.md)：为什么这样分层、放弃了哪些方案。
- [README.md](./README.md)：安装、开发启动、生产部署。
- [docs/deployment.md](./docs/deployment.md)：生产 PM2 与 Nginx 配置。
- [docs/agents/issue-tracker.md](./docs/agents/issue-tracker.md)：工单状态词表、统一写法与关闭清单。
- [docs/agents/domain.md](./docs/agents/domain.md)：术语表与 ADR 的使用约定。
