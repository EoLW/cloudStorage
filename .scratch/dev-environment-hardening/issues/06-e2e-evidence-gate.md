# 06: E2E 证据硬门禁与自动运行

**What to build:** 需要 E2E 的改动在真实 E2E 通过前无法合并，不需要时检查直接通过；CI 自动在真实栈上触发映射出的段落并在同一提交回写状态；新提交使旧证据失效；手动触发可兜底；本地不重试、CI 重试一次并保留追踪与结构化产物；夜间全量定时运行，失败自动开 issue。

**Blocked by:** 05

Status: resolved

- [x] 需要 E2E 的改动在真实 E2E 通过前保持未通过状态、无法合并；不需要时该检查直接通过。
- [x] CI 自动在真实栈（Web、API、后台进程、数据库、缓存）上触发映射段落，成功后在同一提交回写通过状态。
- [x] 新提交使旧证据失效；手动触发可兜底，自动触发失败时不会被完全锁死。
- [x] 本地 E2E 默认不重试；CI 运行重试一次并保留追踪与结构化报告产物。
- [x] 夜间全量 E2E 定时运行，失败自动创建带日志与产物链接的 issue。

## Comments

- 2026-12-11 实现子智能体 impl-06（ticket 分支 `ticket/06-e2e-evidence-gate`，基于 `16cf379`）。

### 交付

- `playwright.config.ts`：`retries: process.env.CI ? 1 : 0`（本地不重试、CI 重试一次）；CI reporter 为 `list + json（test-results/e2e-report.json）+ html（playwright-report，open: never）`，本地保持 `[["list"]]`；trace `retain-on-failure`、screenshot `only-on-failure` 原样保留。
- `.github/workflows/e2e-evidence.yml`（证据门，`pull_request` 的 opened/synchronize/reopened/ready_for_review，**不加 paths 过滤**）：按 PR 号 `concurrency` 取消旧运行；job 名 `scope`（故意不叫 `e2e-evidence`，避免与 API 创建的同名 check run 冲突）；checkout `fetch-depth: 0` 后运行 `bun run e2e:scope --base origin/<base_ref> --json` 并写 `GITHUB_STEP_SUMMARY`。权限 contents read、pull-requests read、checks write、actions write，不引用 secrets。
  - `mode=none`：用 Check Runs API 创建固定名称 `e2e-evidence` 的 success 检查，job 成功，无需跑 E2E。
  - `mode=subset|all`：先创建 `in_progress` 的 `e2e-evidence` 检查（拿到 `check_run_id`），再用 `gh workflow run e2e.yml --ref <head_ref> -f sha=<head sha> -f segments=<段落> -f check_run_id=<id>` 触发；job 成功返回，等待与回写由 e2e.yml 完成。
  - 触发失败：把该 check run PATCH 为 `failure`，打印 `::error::` 与可照做的手动命令后 job 失败。
  - fork PR（head repo != base repo）：GITHUB_TOKEN 无 checks:write/actions:write，明确报错、写摘要说明与手动兜底命令。
- `.github/workflows/e2e.yml`（真实栈，`workflow_dispatch` + `workflow_call`，输入 `sha`/必填 `segments`、可选 `check_run_id`/`pr_number`）：postgres:17-alpine + redis:7-alpine service（固定占位口令与健康检查）；写占位 `.env` 后 `bun install --frozen-lockfile`、安装 Playwright Chromium、`bun run db:migrate`、`bun run setup -- install --yes --skip-install`（非交互就地创建默认创始人，否则 `tests/e2e/reset.ts` 找不到创始人）、`nohup bun run dev` 后台启动 Web/API/Worker（日志落 `test-results/logs`）、轮询 API `/health` 与 Web 首页最多 180 秒、`bun run verify:e2e -- <段落...>`（`all` 对应 `-- --all`）。`if: always()` 上传 `test-results/**`（trace、JSON 报告、日志）与 `playwright-report/**`；失败时终端打印日志目录与尾部；`if: always()` 回写固定名称 `e2e-evidence`：有 `check_run_id` 就 PATCH，否则在 `sha` 上创建，消息含段落、运行链接、artifact 名称与手动重跑命令。权限 contents read、actions read、checks write，job 超时 60 分钟。
- `.github/workflows/nightly-e2e.yml`：`schedule` UTC 18:00（北京 02:00）+ `workflow_dispatch`；`uses: ./.github/workflows/e2e.yml` 跑 `segments: all`；失败时 `report-failure` job 用 `gh run download` 取 artifact、`gh issue create --label needs-triage` 建 issue（正文含 run URL、artifact 名称、e2e.log 尾部）；权限 issues write。
- 范围映射补充：`scripts/lib/e2e-scope-map.ts` 的测试基建规则由 `.github/workflows/e2e*.yml` 扩为 `.github/workflows/*e2e*.yml`，让新增的 `nightly-e2e.yml` 也要求全量 E2E；`tests/tools/e2e-scope.test.ts` 的测试基建用例加入 `e2e-evidence.yml` 与 `nightly-e2e.yml`。
- 契约测试 `tests/tools/e2e-workflows.test.ts`（25 个）：解析真实 YAML，断言上面全部结构（无 paths 过滤、权限、check run 创建/PATCH 与命名、e2e:scope 与 dispatch、fork 说明、真实栈服务与步骤顺序、artifact、夜间全量、Playwright 本地/CI 重试与报告）；读 `playwright.config.ts` 文件断言，不 import `scripts/**`。
- 文档：`AGENTS.md`（CI 必需检查改为 `verify` + `e2e-evidence`，新增证据门条目）与 `README.md`（新增「E2E 证据门」小节）写清必需检查、无需 E2E 直接通过、新提交使旧证据失效、手动兜底与 fork/夜间限制（完整测试文档留给工单 09）。

### 证据

- 契约测试：`bun run test -- tests/tools/e2e-workflows.test.ts tests/tools/workflows.test.ts` → `Test Files 2 passed (2)`、`Tests 46 passed (46)`（新增 25 + 既有 21）。扩展范围映射后再跑 `bun run test -- tests/tools/e2e-scope.test.ts tests/tools/e2e-workflows.test.ts tests/tools/workflows.test.ts` → `Test Files 3 passed (3)`、`Tests 78 passed (78)`。
- 工作流静态检查：actionlint v1.7.12（Windows 二进制从 rhysd/actionlint release 下载并校验 SHA256）+ shellcheck v0.12.0，在仓库根运行 `actionlint -shellcheck <shellcheck> -no-color` → 退出码 0（全部工作流零告警）；中途曾捕获 `runner` 上下文不允许出现在 job 级 env 的错误，已改为在步骤内用 `$RUNNER_TEMP`。
- YAML 解析：`yaml` devDependency 解析三个新工作流均通过（e2e-evidence：1 job；e2e：1 job / 2 触发；nightly：2 job / 2 触发）。
- e2e:scope 决策示例：`README.md` → `mode=none`；`packages/api/src/routers/shares.ts` → `mode=subset, segments=["04-share"]`；`.github/workflows/e2e.yml` → `mode=all`（10 段，测试基建规则 `e2e-infra`）；本分支相对 `integration/dev-environment-hardening` 实测 `mode=all`（8 个变更文件，其中 3 个 e2e 相关工作流/Playwright 配置命中 `e2e-infra`，文档与工单文件不要求 E2E），即本 PR 自身会触发全部 10 段。
- `bun run lint`：Biome 只读检查新增测试与配置 0 诊断（本机沙箱拒绝 Biome 写文件，按建议手工格式化后只读复查）。
- Playwright CI 配置实测：`CI=true bun scripts/run-playwright.ts test --list` → 退出码 0，列出 10 个文件 41 个测试；`test-results/e2e-report.json` 与 `playwright-report/index.html` 均生成，JSON 内的 reporter 为 `[list, json(outputFile=test-results/e2e-report.json), html(outputFolder=playwright-report, open=never)]`。
- `bun run verify`（合并前，实现提交 `5ba627a`）：退出码 0，`验证摘要：通过 5/5 步，总耗时 164.1s`（工单检查 3.3s；只读 lint 6.2s，0 诊断；类型检查 24.2s（本地沙箱逐工作区兜底）；单元测试 121.4s，35 文件 369 测试全过，含新增 25 个；构建 8.9s（本地沙箱逐工作区兜底））；轻预检 `PostgreSQL 16.16，数据库 cloudstorage；已应用 2 个迁移`。
- 合并 `integration/dev-environment-hardening`：`Already up to date`（集成分支未前进，仍为 `16cf379`）；随后补 e2e 工作流范围映射并重跑 `bun run verify`：退出码 0，`验证摘要：通过 5/5 步，总耗时 163.7s`（工单检查 3.3s、只读 lint 6.1s、类型检查 24.3s（兜底）、单元测试 121.1s、构建 8.9s（兜底））。

### 偏离与已知限制

- GitHub 不允许在「调用复用工作流」的 job 上设置 `timeout-minutes`；实际超时设在 `e2e.yml` 的 `e2e` job（60 分钟），nightly 的 `report-failure` 单独 10 分钟，`scope` 15 分钟。
- 真实栈需要默认创始人：`e2e.yml` 在迁移后增加非交互 `bun run setup -- install --yes --skip-install`，使用固定占位连接与默认创始人（`endmyworld`），再由 E2E global setup 重置为测试密码。
- 未在 GitHub 上实跑工作流：本机无推送权限；行为由 YAML 契约测试 + actionlint/shellcheck 静态锁定。仓库所有者需在分支保护中把 `e2e-evidence` 设为 required 才能阻断合并。
- fork PR 无法获得 `checks: write`/`actions: write`：证据门 job 会明确失败并给出「推送到本仓库后重跑」的说明；这是 GitHub 令牌模型限制，无法用 `pull_request_target` 安全绕过（不能在带写权限的令牌下执行 PR 代码）。
- 本机 DSH 沙箱拒绝 Biome 写文件（`os error 5`，与工单 02/03/05 同源），新测试与配置按 Biome 建议手工格式化，最终以只读 `bun run lint` 校验。
