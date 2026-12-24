# 仓库协作指南

本文件适用于整个仓库；目标文件附近还有 `AGENTS.md` 时，以更具体的规则为准。

## 基本配置

- Agent 对话、代码注释、文档、说明性错误消息和提交说明默认使用简体中文。
- 当需要代码生成、设置步骤、配置、库/API 文档或迁移说明时，优先使用 Context7 MCP 获取最新文档。联网查询文档应使用 Context7 MCP。

## 快速开始

- 使用 Bun 1.4.5 和根目录的 `bun.lock`，依赖命令统一使用 `bun install`。
- `bun run dev` 同时启动 Web、API 与 BullMQ Worker 三个开发进程（入口 `scripts/dev.ts`），输出按 `[web]`/`[server]`/`[worker]` 前缀落盘到日志目录；只需看 Web 与 API 时也可用 `turbo` 的 `dev:web`/`dev:server`。
- BullMQ 后台任务使用独立 Worker 进程：`bun run dev:worker`；涉及邮件、ZIP、缩略图、同步或清理时必须同时启动。
- 只开发一个应用时使用 `bun run dev:web` 或 `bun run dev:server`。
- 安装与管理员密码重置使用 `bun run setup -- install` / `bun run setup -- admin:password <username>`，入口为 `cli.sh`、`cli.ps1` 或 `bun run setup`。
- 修改 `.env.schema` 后运行 `bun run env:generate`；根脚本会依次处理 Web、Server 和 DB。

## 验证

开始任何验证、测试或流程操作前，先读 [TESTING.md](./TESTING.md)：它是测试说明的唯一来源（测试栈启动、命令语义、E2E 段落与证据门、冒烟前置条件、日志、跨平台注意）。

按触发词找入口：

| 触发词       | 先做什么                                  | 对应命令 / 文档                                                                                                                                                                                                                         |
| ------------ | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 起测试栈     | 启动 PostgreSQL/Redis、迁移、自检、三进程 | `bun run doctor` → `bun run db:migrate` → `bun run dev`；[TESTING.md §测试栈](./TESTING.md#测试栈)                                                                                                                                      |
| 跑 E2E       | 确认测试栈已启动，按变更路径选段落        | `bun run e2e:scope` → `bun run verify:e2e -- <段落...>`；证据门与手动兜底见 [TESTING.md §E2E 段落与证据门](./TESTING.md#e2e-段落与证据门)                                                                                               |
| 跑冒烟       | 确认 API 已启动；先看前置条件             | `bun run smoke -- --check-only` → `bun run smoke` 或 `bun run smoke:live`；[TESTING.md §冒烟命令](./TESTING.md#冒烟命令)                                                                                                                |
| 跑 RAG 评测 | 先用 `bun run eval:rag -- --validate-only` 离线校验 | 在线校准会登录并可能上传语料，仅限隔离实例。普通评测须加 `--save-raw` 才能离线 `--rescore`，`--aggregate` 用于本机隔离全量轮次。见 [TESTING.md §日常迭代与离线复盘](./TESTING.md#日常迭代与离线复盘) |
| 开工单       | 读规格与议题模板，关单前跑检查器          | [docs/agents/issue-tracker.md](./docs/agents/issue-tracker.md)；`bun run tracker:check --dir <feature>`                                                                                                                                 |
| 个人实例验收 | 核对目标、备份库和本地凭据                | `bun run acceptance -- --check-only` → `bun run acceptance`，探索任务单用 `bun run acceptance:dsh-brief`，备份与恢复用 `bun run db:backup` / `bun run db:restore`。见 [TESTING.md §个人实例预发布验收](./TESTING.md#个人实例预发布验收) |

高频命令（完整语义见 TESTING.md 命令总表）：

- `bun run verify`：验证链唯一入口，步骤和前置条件见 [TESTING.md 命令总表](./TESTING.md#命令总表)。
- `bun run verify:e2e -- <段落ID...>|--all`：重预检后运行指定 E2E 段落；`--` 之后的参数透传给 Playwright。
- `bun run e2e:scope`：按变更路径判定必须运行的 E2E 段落（默认与 `origin/main` 的 merge-base 比较，也可用 `--stdin`）；输出 `none`/`subset`/`all`，PR 上只写摘要、不阻断合并。
- `bun run doctor`：环境自检：运行时版本、环境变量必填项、数据库、缓存、端口、迁移、Playwright 浏览器；每项给修复命令，关键项缺失时退出码 1。
- `bun run lint` / `bun run lint:fix`：Biome 只读检查（CI 使用）/ 会写入文件的自动修复；`bun run check` 是 `lint:fix` 的兼容别名。
- 单文件 Vitest 单测使用 `bun run test -- <路径>`，例如 `bun run test -- tests/tools/rag-eval.test.ts`，不要用 `bun test`。
- `bun run test` / `bun run test:e2e`：Vitest 领域规则测试 / Playwright 浏览器 E2E（会重置测试数据库，禁止对生产数据库运行）。
- `bun run tracker:check`：工单检查器；`--dir <feature>` 只看一个功能目录；已接入 `verify` 第一步。
- `bun run worktree:bootstrap -- --path <目录> --branch <分支>`：从集成分支创建可编译工作树，复制根 `.env`、安装依赖并执行 `check-types` 自检；目标或分支已存在时直接报错且不留半成品。
- 测试临时目录统一由 `test-temp.ts` 解析（Windows 为 `D:\tmp`）；不要手工设置 `TMP`/`TEMP`，需要换目录时设置 `CLOUDSTORAGE_TEST_TMP`。
- 涉及运行时行为时，除类型检查和构建外，还要启动对应应用并验证真实入口。

E2E 证据门、日志路径与 artifact、跨平台注意、冒烟前置条件、提交钩子等细节全部收口在 [TESTING.md](./TESTING.md)，不要在本文件重复维护。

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
