# 仓库协作指南

本文件适用于整个仓库；目标文件附近还有 `AGENTS.md` 时，以更具体的规则为准。

## 基本配置

- Agent 对话、代码注释、文档、说明性错误消息和提交说明默认使用简体中文。
- 当需要代码生成、设置步骤、配置、库/API 文档或迁移说明时，优先使用 Context7 MCP 获取最新文档。
- 互联网相关文档查询应使用 Context7 MCP。

## 快速开始

- 使用 Bun 1.4.5 和根目录的 `bun.lock`，依赖命令统一使用 `bun install`。
- `bun run dev` 同时启动 Web、API 与 BullMQ Worker 三个开发进程（入口 `scripts/dev.ts`），输出按 `[web]`/`[server]`/`[worker]` 前缀落盘到日志目录；只需看 Web 与 API 时也可用 `turbo` 的 `dev:web`/`dev:server`。
- BullMQ 后台任务使用独立 Worker 进程：`bun run dev:worker`；涉及邮件、ZIP、缩略图、同步或清理时必须同时启动。
- 只开发一个应用时使用 `bun run dev:web` 或 `bun run dev:server`。
- 安装与管理员密码重置使用 `bun run setup -- install` / `bun run setup -- admin:password <username>`，入口为 `cli.sh`、`cli.ps1` 或 `bun run setup`。
- 修改 `.env.schema` 后运行 `bun run env:generate`；根脚本会依次处理 Web、Server 和 DB。

## 验证

- `bun run verify`：验证链唯一入口：轻预检 + 只读 lint + 类型检查 + 单测 + 构建，每步输出 OK/FAIL 与耗时；需要 PostgreSQL 可用且迁移已应用，不启动服务、不重置数据。
- `bun run verify:e2e -- <段落ID...>|--all`：重预检（数据库、Redis、端口、API 健康、Web 首页、Worker 在线）后运行指定 E2E 段落；`--` 之后的参数透传给 Playwright。
- `bun run e2e:scope`：按变更路径判定必须运行的 E2E 段落（默认与 `origin/main`（不存在时 `main`）的 merge-base 比较，也可用 `--stdin` 传路径清单）；输出 `none`/`subset`/`all`，PR 上的 `e2e-scope` job 只写摘要、不阻断合并。
- `bun run doctor`：环境自检：运行时版本、环境变量必填项、数据库、缓存、端口、迁移、Playwright 浏览器；每项给修复命令，关键项缺失时退出码 1。
- `bun run worktree:bootstrap -- --path <目录> --branch <分支>`：从 `integration/dev-environment-hardening`（可用 `--base` 覆盖）创建独立工作树，复制根 `.env`、安装依赖并执行 `check-types` 自检；目标路径或分支已存在、基准分支不符时直接报错且不留半成品，只做引导不清理。
- `bun run check-types`：执行全仓类型检查，不修改源码。
- `bun run build`：构建受影响的工作区。
- `bun run test`：Vitest 领域规则测试（路径、命名、分享、配额、适配器契约等）。
- `bun run test:e2e`：Playwright 浏览器 E2E，需要先启动 Web、API 与 Worker；会重置测试数据库中的文件空间和创始人密码，禁止对生产数据库运行。入口是 `scripts/run-playwright.ts`，它会在启动 Playwright 之前设置临时目录（见下一条）。
- 测试临时目录：Vitest / Playwright / 测试脚本统一使用 `D:\tmp`（Windows 默认，由根目录 `test-temp.ts` 解析；Playwright 由 `scripts/run-playwright.ts` 在启动子进程前设置 `TMP`/`TEMP`/`TMPDIR`），避免用户 Temp 目录上的 ACL 拒绝。不要手工在命令前设置 `TMP`/`TEMP`；需要换目录时设置 `CLOUDSTORAGE_TEST_TMP`。
- `bun run lint`：运行 Biome 只读检查，不修改文件；CI 使用此命令。
- `bun run lint:fix`：运行 Biome 格式化与安全修复，会直接写入文件；交付前检查它产生的改动。
- `bun run check`：兼容旧用法的别名，等同 `lint:fix`，会写入文件。
- `bun run prepare`：把仓库内 `.githooks` 设为 git 钩子目录；`bun install` 会自动执行，无 git 仓库或 CI 环境静默跳过。`pre-commit` 对暂存文件运行 Biome 并重新暂存，可用 `git commit --no-verify` 绕过，CI 是最终守卫。
- CI：必需检查是 `.github/workflows/verify.yml` 的聚合 job `verify`（纯文档改动走快速路径，跳过视为通过）与 `.github/workflows/e2e-evidence.yml` 写的 `e2e-evidence` 证据门；`.github/workflows/security.yml` 运行依赖审计、锁文件漂移、密钥扫描、actionlint、CodeQL 与提示式 knip。
- E2E 证据门：`e2e-evidence` 在 PR 上始终运行（不加路径过滤），用 `bun run e2e:scope` 判定——不需要 E2E 时直接 success，PR 可合并；需要 E2E 时创建 pending 检查并触发 `.github/workflows/e2e.yml`，在真实栈（PostgreSQL、Redis、Web、API、Worker）上运行映射段落，成功后在同一提交回写 success，失败/取消回写 failure。新提交会重新触发判定与运行，旧证据自动失效。自动触发失败时证据门回写 failure 并打印手动命令，手动兜底：`gh workflow run e2e.yml --ref <分支> -f sha=<提交> -f segments=<段落或 all>`。夜间 `.github/workflows/nightly-e2e.yml` 每天 UTC 18:00（北京 02:00）全量运行，失败自动创建带运行链接、artifact 名称与日志尾部的 `needs-triage` issue。仓库所有者需在分支保护中把 `e2e-evidence` 设为 required 才能阻断合并；fork PR 没有 `checks: write`/`actions: write`，需维护者把分支推送到本仓库后重跑。
- 日志：`bun run dev` 与 `bun run test:e2e` 的输出同时写入固定日志目录（默认 `<测试临时目录>/cloudstorage-logs`，Windows 即 `D:\tmp\cloudstorage-logs`，可用 `CLOUDSTORAGE_LOG_DIR` 覆盖）；文件为 `dev-web.log`、`dev-server.log`、`dev-worker.log`、`e2e.log`，行首带 `[web]`/`[server]`/`[worker]`/`[e2e]` 前缀，失败时终端末尾打印日志绝对路径。CI 把目录设为 `test-results/logs` 并以 `if: always()` 上传 artifact。需要落盘的新脚本复用 `scripts/lib/logs.ts` 与 `scripts/log-capture.ts` 的进程接缝。
- 涉及运行时行为时，除类型检查和构建外，还要启动对应应用并验证真实入口。

## 架构边界

- `apps/web`：Next.js App Router 前端，通过 `@/utils/orpc` 调用 API，通过 `@/lib/api` 与 `/rpc` 协议交互（认证也经 oRPC）。
- `apps/server`：Hono 入口；`/rpc` 交给 oRPC，`/data/*` 为文件数据面，`/webdav` 为 WebDAV，`/api-reference` 提供 OpenAPI 页面，`/health` 为健康检查。
- `packages/api`：oRPC procedure 与请求上下文；需要登录的端点使用 `protectedProcedure`。
- `packages/auth`、`packages/db`：提供 `createAuth`、`createDb` 工厂，配置和客户端由应用入口注入。
- `packages/ui`：共享主题令牌、样式入口与 HeroUI 包装（目前为 sonner）；应用专属组合组件留在 `apps/web`。
- `packages/config`：共享 TypeScript 配置。工作区依赖使用 `workspace:*`，catalog 内版本使用 `catalog:`。

## 关键约定

- 环境变量的唯一来源是各自的 `.env.schema`。`src/env.ts` 由 Varlock 生成且被忽略，应修改 schema 后重新生成，不要手工维护生成文件。
- 共享包通过参数接收环境配置或已初始化的客户端；应用运行时通过 `services.ts` 创建单例，API handler 从 `context` 取 `db` 和 `session`。
- 修改数据库表时，在 `packages/db/src/schema` 编辑 Drizzle schema，运行 `bun run db:generate` 审核迁移，再用 `bun run db:migrate` 应用。`db:push` 只用于本地直接同步。
- 修改 Better Auth 选项或插件后运行 `bun run auth:generate`，审核 `packages/db/src/schema/auth.ts` 的生成结果并执行数据库迁移；该文件由生成器管理。
- 编辑 Web 代码前，先阅读 `apps/web/AGENTS.md` 和其中要求的当前版本 Next.js 文档。该文件包含 `next dev` 自动维护的区块。
- 界面样式与文案密度遵循 `docs/ui-style-guide.md`：样式按令牌 → Tailwind 类 → 组件 CSS Module → `packages/ui` 包装的顺序落位；能用布局表达的说明不要写成辅助文字。

## 完成标准

- 每个已改动工作区都通过 `check-types`；会影响产物的改动通过 `build`。
- 格式化后的 diff 只包含任务相关变化，并保留用户已有的未提交修改。
- 运行时改动已经在对应入口验证，不把“能编译”当作功能正确的证据。

## Agent skills

### Issue tracker

议题与规格以 Markdown 文件存放在 `.scratch/<feature>/`。参见 `docs/agents/issue-tracker.md`。

### Triage labels

使用五个默认 triage 标签：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。参见 `docs/agents/triage-labels.md`。

### Domain docs

采用单上下文布局：根目录维护 `GLOSSARY.md`，ADR 放在 `docs/adr/`。参见 `docs/agents/domain.md`。
