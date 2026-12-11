# 02: 验证链一体（根验证 + 预检 + 环境自检 + 工具测试接缝）

**What to build:** 维护者用一条根验证命令完成只读 lint、类型检查、单测与构建；缺少数据库或迁移时在开头就得到可照做的修复提示；环境自检一次说清运行时、环境变量、数据库、缓存、端口、迁移与浏览器状态；新增工具命令拥有统一的进程级测试接缝。

**Blocked by:** 01

Status: resolved

- [x] 根验证命令一次完成只读 lint、类型检查、单测、构建，并输出清楚的通过/失败摘要。
- [x] 数据库不可用或迁移未应用时，命令在开始阶段失败并打印可直接执行的修复步骤，而不是连接堆栈。
- [x] 根验证命令不启动服务、不重置数据；对真实数据库的前置要求写在输出与文档里。
- [x] 环境自检命令一次报告运行时版本、环境变量必填项、数据库、缓存、端口、迁移与浏览器安装状态，并给出缺失项的修复方式。
- [x] 新增工具命令通过「启动进程 + 临时 fixture」测试，测试不 import 工具内部函数。

## Comments

- 2026-12-11 实现子智能体 impl-02（ticket 分支 `ticket/02-verify-chain`，基于 `2c423b5`）。

### 交付

- 公共库：`scripts/lib/cli.ts`（step/info/ok/warn/fail、`--json` 单行 JSON、退出码 0/1/2）、`scripts/lib/exec.ts`（无 shell 的子进程执行、输出 tee/捕获、超时与耗时）、`scripts/lib/env.ts`（根 `.env` 解析，进程环境优先）、`scripts/lib/preflight.ts`（light/heavy 预检与单项检查；Redis 用 `node:net` 手写 RESP，迁移对比 `drizzle.__drizzle_migrations` 的 name + `migration.sql` sha256）。
- 命令：`scripts/preflight.ts`（`--mode light|heavy --json`）、`scripts/verify.ts`（步骤数组：轻预检 → lint → check-types → test → build）、`scripts/verify-e2e.ts`（段落 ID / `--all` / `--` 透传）、`scripts/doctor.ts`；`package.json` 新增 `verify`/`verify:e2e`/`doctor`。
- 测试接缝：`vitest.config.ts` 纳入 `tests/tools/**/*.test.ts`；`tests/tools/harness.ts`（spawn bun、自动清理临时目录、读根 `.env`、最小 git 仓库 fixture）；`tests/tools/preflight.test.ts`、`tests/tools/doctor.test.ts`。
- 文档：README「验证」命令表与 AGENTS.md「验证」节补充 verify/verify:e2e/doctor 的前置条件与行为。

### 证据

- `bun run verify`：退出码 0，`验证摘要：通过 4/4 步，总耗时 75.7s`；合并集成分支后（`Already up to date`）在最终提交上重跑同样 4/4 通过（76.4s）（只读 lint 5.9s、类型检查 27.4s、单元测试 34.1s、构建 8.4s）。
- 工具测试：`bunx vitest run tests/tools` → 2 个文件 12 个测试全部通过。测试只 import `vitest`/`pg` 与 `tests/tools/harness.ts`，通过 `runTool` 启动 bun 子进程断言退出码、stdout/stderr 文案与 JSON，不 import `scripts/**`。
- 数据库不可达：以 `DATABASE_URL=postgresql://…@127.0.0.1:1/cloudstorage` 运行 `bun run verify` → 退出码 1，只打印「轻预检未通过」与修复命令（`docker start pg-dev`、检查根 `.env` 的 DATABASE_URL），无连接堆栈，验证步骤未执行。
- 迁移未应用：在空数据库 fixture 上运行 `bun scripts/preflight.ts --mode light` → `MIGRATIONS_PENDING` 与 `bun run db:migrate` 修复提示（`tests/tools/preflight.test.ts` 覆盖）。
- `bun run doctor`：退出码 0；运行时/环境变量/数据库/迁移/缓存/Playwright 全绿，端口未监听为警告并给出 `bun run dev` 修复；缺失必填项、服务不可达的 fixture 场景退出码 1 且始终打印全部 7 项检查。
- heavy 预检：真实启动 `bun apps/server/src/worker.ts` 后运行 `bun scripts/preflight.ts --mode heavy --json`，输出 `BullMQ Worker 在线（队列 cloudstorage，1 个连接）`；检测方式与 BullMQ `Queue.getWorkers()` 相同（CLIENT LIST 中 `bull:<base64(队列名)>` 或 `:w:` 连接），队列名从 `apps/server/src/worker.ts` 解析。
- `bun run verify` 前后端口 3000/3001 均未监听，命令未启动服务或重置数据；预检只执行 `select version()` 与迁移表查询。

### 偏离与已知限制

- 本机 DSH 沙箱禁止 turbo 子进程写入工作树（`EPERM` / `拒绝访问 (os error 5)`），`bun run check-types` 与 `bun run build` 会先失败；`verify.ts` 识别该特征后改为逐工作区执行等价命令并打印「本地沙箱兜底」。CI/正常环境仍走 turbo，检查内容未降低。
- `verify:e2e` 未在本机完整跑 Playwright（需要 Web/API/Worker 同时在线）；已用真实 Worker 验证 worker 在线判定，并覆盖端口/缓存不可达时的修复提示。未运行完整 E2E 属于本工单范围外（本工单只要求提供命令与接缝）。
- 本机沙箱同样拒绝 Biome 写文件，新增文件通过只读 `bun run lint`（0 诊断）；格式化通过只读检查保证。
