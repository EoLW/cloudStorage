# 实现契约：开发环境与验证链加固

Status: ready-for-agent

本文件是 01–09 工单的共享约定，只记录**跨工单**的名字与边界，避免并行实现互相冲突。工单本身的要求见同名文件；本文件与工单冲突时以工单为准，并在该工单 `## Comments` 记录偏离原因。

## 本地环境事实（验收基线）

- Bun 1.4.5、Node 26、Windows 10/11 + PowerShell 7；git 全局 `core.autocrlf=true`。
- 本地数据库与缓存由 Docker 容器提供：`pg-dev`（127.0.0.1:5432）与 `redis-dev`（127.0.0.1:6379），连接串在根 `.env`。
- 测试临时目录统一为 `D:\tmp`（由 `test-temp.ts` 解析）。
- Playwright 浏览器已安装（chromium-1255）。
- 未提交的学习文件（`MISSION.md`、`RESOURCES.md`、`assets/`、`lessons/`、`reference/`、`learning-records/`）不属于本规格，不得修改或提交。

## 根命令（package.json scripts 最终形态）

| 命令                                          | 实现                          | 语义                                                                                           |
| --------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------- |
| `verify`                                      | `scripts/verify.ts`           | 工单检查 + 只读 lint + 类型检查 + 单测 + 构建 + 文档链接；开始前轻预检；不启动服务、不重置数据 |
| `verify:e2e`                                  | `scripts/verify-e2e.ts`       | 重预检 + 运行指定 E2E 段落；参数透传给 Playwright                                              |
| `doctor`                                      | `scripts/doctor.ts`           | 环境自检：运行时、环境变量、数据库、缓存、端口、迁移、浏览器                                   |
| `lint`                                        | `biome check .`               | 只读检查，CI 使用                                                                              |
| `lint:fix`                                    | `biome check --write .`       | 自动修复                                                                                       |
| `check`                                       | 等同 `lint:fix`               | 兼容旧用法，文档标注「会写入文件」                                                             |
| `tracker:check`                               | `scripts/check-issues.ts`     | 工单检查器；`--dir <feature>` 只看一个功能目录                                                 |
| `docs:links`                                  | `scripts/check-docs-links.ts` | 文档相对链接检查；`verify` 的最后一步                                                          |
| `e2e:scope`                                   | `scripts/e2e-scope.ts`        | 输入变更路径，输出必须运行的 E2E 段落或「不需要」                                              |
| `worktree:bootstrap`                          | `scripts/worktree.ts`         | 从集成分支创建可编译工作树                                                                     |
| `smoke`                                       | `scripts/smoke.ts`            | 功能冒烟（底层 `apps/server/tests/feature-smoke.ts`）                                          |
| `smoke:live`                                  | `scripts/smoke-live.ts`       | 实机冒烟（底层 `apps/server/tests/live-smoke.ts`）                                             |
| `prepare`                                     | `scripts/install-hooks.ts`    | 设置仓库内钩子路径；无 git 或 CI 环境静默跳过                                                  |
| `dev`                                         | `scripts/dev.ts`              | 带日志落盘与行首前缀的开发启动器                                                               |
| `test` / `test:e2e` / `build` / `check-types` | 保持现有语义                  | `test:e2e` 由 `scripts/run-playwright.ts` 包装                                                 |

新增 `scripts/lib/` 公共模块：

- `cli.ts`：`step/info/ok/warn/fail` 输出、`--json` 解析、统一退出码。
- `exec.ts`：子进程执行（继承输出或捕获），返回退出码与输出。
- `env.ts`：解析根 `.env`（不要 import 测试目录里的 `tests/e2e/root-env.ts`）。
- `preflight.ts`：`preflight("light" | "heavy")`，返回 `{ ok, problems: [{ code, message, fix }] }`。
- `logs.ts`：固定日志目录与带前缀写入。
- `e2e-scope-map.ts`：路径 → E2E 段落映射的**唯一数据源**。

所有机器可读输出统一为单行 JSON，字段至少包含 `ok: boolean`；人工可读输出与 JSON 输出不能互相污染（`--json` 时 stdout 只有 JSON）。

## 工具测试接缝

- 根级目录 `tests/tools/**/*.test.ts`，加入 `vitest.config.ts` 的 `include`。
- `tests/tools/harness.ts` 提供：spawn `bun` 子进程、临时 fixture 目录（测试结束自动清理）、最小 git 仓库 fixture。
- 工具测试只通过「启动进程 + 临时 fixture」断言退出码、stdout/stderr 文案与产物；**禁止 import `scripts/**` 内部函数**。

## 日志

- 目录：`CLOUDSTORAGE_LOG_DIR` 覆盖；默认 `<测试临时目录>/cloudstorage-logs`（`test-temp.ts` 的 `resolveTestTempDir()`，Windows 即 `D:\tmp\cloudstorage-logs`）。
- 固定文件：`dev-web.log`、`dev-server.log`、`dev-worker.log`、`e2e.log`。
- 每行前缀 `[web] ` / `[server] ` / `[worker] ` / `[e2e] `；多个服务写同一文件时按行追加，不互相截断。
- 失败时终端末尾打印日志路径；CI 设置 `CLOUDSTORAGE_LOG_DIR=${{ github.workspace }}/test-results/logs` 并上传 artifact。

## E2E 段落与范围映射

段落 ID = `tests/e2e/<id>.spec.ts` 的文件名（去扩展名）：

`01-auth`、`02-files`、`03-upload`、`04-share`、`05-archive`、`06-webdav`、`07-admin-storage`、`08-domain-free-proxy`、`09-otp-flows`、`10-upload-recovery`。

`scripts/e2e-scope.ts`：

- 输入：`--base <ref>`（与 base 比较的 merge-base）或 `--stdin` 路径清单；支持 `--json` 与 `--github-output`。
- 输出：`{ "ok": true, "mode": "none" | "subset" | "all", "segments": [...], "files": [...] }`。
- 映射表覆盖：数据面/上传、认证与一次性验证码、分享、WebDAV、文件与回收站、后台任务、存储适配器与管理页、测试基建与配置；`.scratch/`、`.md`、`docs/` 为 `none`；**任何未命中显式规则的路径一律 `all`（安全兜底）**，只有明确的文档/议题目录（`.md`、`docs/`、`.scratch/`、`LICENSE*`）才是 `none`。
- 完整性由 `tests/tools/e2e-scope.test.ts` 守住：枚举仓库树 + 枚举 `tests/e2e/*.spec.ts`。

## CI 工作流与必需检查

- `.github/workflows/verify.yml`：`pull_request`、`push: main`、`workflow_dispatch`；聚合 job 名 **`verify`**（`if: always()`，任一依赖失败/取消即失败，跳过的文档快速路径视为通过）。
- `.github/workflows/e2e-evidence.yml`：`pull_request`，**不加路径过滤**；通过 Check Run API 写固定名称 `e2e-evidence` 的检查（不需要 E2E 时直接 success；需要时创建 pending，并用**本地复用工作流** `uses: ./.github/workflows/e2e.yml` 在同一个 run 里跑真实栈，**由 `e2e.yml` 的只写 report job 在同一 SHA 回写结果**；复用工作流异常时由 finalize job 置为 failure；创建新检查前把同一 SHA 上遗留的 in_progress/queued 检查置为 neutral）。不要用 `gh workflow run` 自触发：默认分支上没有该工作流时 dispatch 会 404，且会让首个 PR 无法自举。
- `.github/workflows/e2e.yml`：`workflow_call` 供证据门复用；`workflow_dispatch`（`sha`、`segments`）供合入默认分支后的人工兜底；真实栈（Web/API/Worker/PostgreSQL/Redis）；只读的 e2e job 跑测试，只写的 report job 回写同一 SHA 的 `e2e-evidence`。
- `.github/workflows/nightly-e2e.yml`：每日定时全量 E2E，失败自动 `gh issue create`（带日志与产物链接）。
- `.github/workflows/security.yml`：`bun audit`、`bun install --frozen-lockfile` 漂移检查、gitleaks 密钥扫描、actionlint 工作流静态检查、CodeQL `languages: actions`。
- 所有 CI 环境值使用固定占位值，不引用 secrets；unit job 只起 PostgreSQL service（单测不需要 Redis）。
- 取消策略：`concurrency` 按 workflow+ref（PR 用 PR 号），`cancel-in-progress: true`；每个 job 设置 `timeout-minutes`。
- 缓存：Bun 安装缓存 + `.turbo` + `.next/cache`。
- Windows matrix job：只运行 `bun run lint`、`bun run check-types`、`bun run build`，不连数据库。

## 议题状态词表与不变量

- 状态取值：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`、`resolved`。
- 终态：`resolved`、`wontfix`；「完成」指 `resolved`。
- 行格式统一为 `Status: <值>`（顶格、无加粗）；规格与议题相同。
- 阻塞行：`Blocked by: 01, 02`；引用必须存在且为 `resolved`。
- 不变量：全部议题完成 ⇒ 规格必须终态；`resolved` 议题不得存在未勾选的验收项。
- 唯一基线豁免：`.scratch/private-cloud-drive`（已完结历史功能，110 条未勾验收），原因写进检查器注释；其他目录一律不豁免。

## 分支与工单完成

- 集成分支：`integration/dev-environment-hardening`；工单分支 `ticket/<NN>-<slug>`，工作树在仓库外 `D:\ProgramsData\works\cloudstorage-worktrees\<NN>-<slug>`。
- 每个工单完成时：勾选验收项、`Status: resolved`、在 `## Comments` 写一句「证据」（命令 + 结果），然后提交。
- 合并前在集成分支跑 `bun run verify`；需要 E2E 的工单另跑对应段落。
