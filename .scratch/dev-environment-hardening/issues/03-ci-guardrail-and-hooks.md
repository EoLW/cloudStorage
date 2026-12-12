# 03: CI 守卫、供应链检查与本地钩子

**What to build:** PR 上自动出现静态、类型、单测与构建结论（真实数据库服务、零生产密钥），单一聚合必需检查始终有结果，纯文档改动走快速路径；CI 自身被静态与安全检查，依赖漏洞与锁文件漂移被发现，死代码与未用依赖只提示；Windows 上的行尾与路径回归可见；安装依赖即自动装好提交钩子，提交前自动格式化。

**Blocked by:** 02

Status: resolved

- [x] PR 自动运行只读 lint、类型检查、构建与真实数据库上的单测，结论在数分钟内出现。
- [x] 单一聚合必需检查在每个 PR 上都有结果；纯文档改动走快速路径但仍通过同一聚合检查。
- [x] 被覆盖的旧运行自动取消；依赖与构建缓存生效；每个任务有超时。
- [x] 所有环境值使用固定占位值，CI 不引入生产密钥。
- [x] 工作流文件本身被静态检查；依赖漏洞扫描与锁文件漂移检查在 CI 中运行。
- [x] 死代码与未使用依赖以提示形式出现，不阻断合并。
- [x] Windows 矩阵任务运行只读 lint、类型检查与构建（不依赖数据库）并通过，行尾与路径回归可见。
- [x] 安装依赖时自动启用仓库内提交钩子；提交前对暂存文件自动格式化，钩子可绕过但 CI 是最终守卫。

## Comments

- 2026-12-11 实现子智能体 impl-03（ticket 分支 `ticket/03-ci-guardrail-and-hooks`，基于集成分支 83632a8）。

### 交付

- `.github/workflows/verify.yml`：`pull_request` / `push: main` / `workflow_dispatch`；workflow 级 `concurrency`（PR 号，`cancel-in-progress`）。job `changes` 用 `dorny/paths-filter@v4`（`some-with-excludes`，排除 `**/*.md`、`docs/**`、`.scratch/**`、`LICENSE*`）输出布尔 `code`；`static`（lint → check-types → build）、`unit`（PostgreSQL 17 service + `db:migrate` + `test`）、`windows`（windows-latest，lint/check-types/build，不连数据库）仅在代码改动时运行；聚合 job `verify`（`if: always()`、`needs: [changes, static, unit, windows]`）把 skipped 视为通过、failure/cancelled 视为失败，是唯一必需检查。所有 job 有 `timeout-minutes`；Bun 1.4.5 + `actions/cache@v6` 缓存 `~/.bun/install/cache`、`.turbo`、`apps/web/.next/cache`。
- 占位环境：workflow 级固定假值，安装依赖前由 bash heredoc 写入根 `.env`（`DATABASE_URL` / `REDIS_URL` / `BETTER_AUTH_SECRET` / `STORAGE_ENCRYPTION_KEY`），满足 postinstall 的 varlock codegen；两个工作流都不含 `secrets.`。
- `.github/workflows/security.yml`：`bun audit --audit-level=high`、`bun install --frozen-lockfile` 锁文件漂移、固定版本 gitleaks 8.30.1（下载后校验 sha256，扫描 `git archive HEAD` 的已跟踪文件树）、`actionlint`（raven-actions/actionlint@v2）、CodeQL `languages: actions`（codeql-action v4）、`bunx knip`（job 级 `continue-on-error: true`，只提示不阻断）。
- 本地钩子：`.githooks/pre-commit`（POSIX sh，Git for Windows 可用）对暂存文件运行 `bunx biome check --write --staged --no-errors-on-unmatched`，并按暂存清单逐个 `git add --` 重新暂存；保留工单 04 插入 `bun run tracker:check` 的 TODO 注释，并写明 `--no-verify` 可绕过。`scripts/install-hooks.ts` + 根 `prepare` 脚本设置 `git config core.hooksPath .githooks`；无 git 仓库/CI 环境静默跳过，任何失败只提示、退出码 0。
- 契约测试：新增根 devDependency `yaml`（^2.9.1，仅开发期）；`tests/tools/workflows.test.ts`（19 个）解析真实工作流文件，断言聚合 job 名/条件/依赖、代码 job 脚本与本地一致、占位 `.env` 先于安装、无 `secrets.`、concurrency/timeout/缓存/Bun 版本、security.yml 的 audit/gitleaks/actionlint/codeql/knip。`tests/tools/install-hooks.test.ts`（7 个）用临时 git 仓库 fixture 验证安装、CI/非 git/无 git 时跳过、prepare 接线与钩子脚本契约。
- 文档：AGENTS.md「验证」节补充 `bun run prepare` 与两个工作流；README 新增「提交钩子」小节并在「验证」节说明 CI 检查。

### 证据

- `bun run verify`：退出码 0，`验证摘要：通过 4/4 步，总耗时 169.1s`（lint 6.3s、check-types 53.8s（本地沙箱兜底）、test 96.5s、build 12.4s（兜底））；`Test Files 30 passed (30)`、`Tests 276 passed (276)`，其中 `tests/tools/workflows.test.ts (19 tests)`、`tests/tools/install-hooks.test.ts (7 tests)`。合并集成分支（`7408724`，含工单 08）后 `bun install --frozen-lockfile` 退出码 0，在最终合并提交 `ef34d13` 上重跑 `bun run verify`：退出码 0，`通过 4/4 步，总耗时 128.3s`（lint 6.1s、check-types 27.7s（兜底）、test 85.7s、build 8.8s（兜底）），`Test Files 31 passed (31)`、`Tests 286 passed (286)`；actionlint 与 gitleaks 在合并树上重跑同样通过（退出码 0，`no leaks found`）。
- `bun run lint`：`Checked 479 files`，0 诊断。
- 工作流静态检查（本机 actionlint 1.7.12）：`actionlint -no-color -oneline .github/workflows/verify.yml .github/workflows/security.yml` → 退出码 0，无输出。
- 密钥扫描（本机 gitleaks 8.30.1）：`gitleaks dir <git archive HEAD 展开目录> --redact --no-banner --max-target-megabytes 5` → `no leaks found`，退出码 0。
- 钩子安装：`bun install --frozen-lockfile` 触发 prepare，输出 `✓ 已启用仓库内提交钩子：core.hooksPath=.githooks`，`git config --get core.hooksPath` 返回 `.githooks`。
- 钩子行为（stub 端到端）：在临时 git 仓库用 stub `bunx` 模拟 Biome 改写暂存文件后提交，提交内容为改写后的 `export const value = 1;`；未暂存的其他文件修改保持未暂存（`git status --short` 只有该文件），说明只重新暂存本次文件。
- 依赖审计（本机以 npm 官方 registry 运行）：`bun audit --audit-level=high` → 退出码 1，`xlsx@0.18.5` 2 个 high（GHSA-4r6h-8v6p-xvw6、GHSA-5pgg-2g8v-p4x9）；见「已知限制」。

### 偏离与已知限制

- 本机 DSH 沙箱拒绝 Biome 写文件（`拒绝访问 (os error 5)`，与工单 02 的 turbo EPERM 同源），因此 `bun run lint:fix` 本机不可用；新增/改动文件通过 stdin 方式格式化，并由只读 `bun run lint`（0 诊断）确认格式。CI/正常环境不受影响。
- `security.yml` 的 audit job 在首次运行时会因既有 `xlsx@0.18.5` 的 2 个 high 告警失败（SheetJS 新版不在 npm registry，需单独依赖升级工单处理）；它不属于唯一必需检查 `verify`，且失败即「依赖风险被发现」的信号。若暂时需要绿色 security，可单独决策加 baseline ignore。
- gitleaks 扫描当前已跟踪文件树，不回溯历史提交；历史密钥审计需另行安排（官方 action 的历史扫描需要组织 license，且会引用 secrets，与本工单「不引用 secrets」冲突）。
- 本机 Windows 上首次启动 bun 子进程偶发被 Defender 扫描拖慢，钩子测试用 `vi.setConfig({ testTimeout: 120_000 })` 放宽文件级超时；CI Linux 更快。
- 未在 GitHub 上实跑：仓库无远端推送权限。仓库所有者仍需在 GitHub 设置里把 `verify` 设为 branch protection 必需检查（并确认 Actions 允许 security workflow 的 `security-events: write`）。
