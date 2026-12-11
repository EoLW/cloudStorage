# 08: 工作树引导命令

**What to build:** 一条命令从集成分支创建出可编译、可测试的工作树；缺环境文件、基准分支不符、目标路径已存在等情况给出明确错误、不留半成品；输出机器可读结果供编排层使用；只做引导不做清理。

**Blocked by:** 02

Status: resolved

- [x] 一条命令从集成分支创建工作树并完成依赖准备与类型检查自检；自检失败即命令失败。
- [x] 目标路径已存在、分支已存在、环境文件缺失、基准分支不符时分别给出明确错误。
- [x] 输出机器可读结果，成功时包含后续可用的路径信息。
- [x] 只做引导，不负责清理工作树。

## Comments

- 2026-12-11：实现 `scripts/worktree.ts` 与 `bun run worktree:bootstrap`（参数 `--path`/`--branch`/`--base`/`--skip-install`/`--json`/`--help`），新增 `tests/tools/worktree.test.ts`（10 个用例，全部通过 spawn 进程 + fixture，不 import scripts 内部函数）；`package.json` 增加脚本，`AGENTS.md` 增加一条用法。所有校验在创建任何东西之前完成，校验失败返回 `phase: "validate"` 与 `problems[{code,message,fix}]`。
- 证据：`bun run vitest run tests/tools/worktree.test.ts` → `Test Files 1 passed | Tests 10 passed`；覆盖成功、目标路径已存在、分支已存在、根 `.env` 缺失、base 非 `integration/*`、base 不存在、`check-types` 退出 1、缺参、`--help`、人类可读输出。
- 证据（真实端到端）：在本工作树执行 `bun run worktree:bootstrap -- --path D:\tmp\cloudstorage-wt-08-probe --branch probe/08-worktree-bootstrap --json` → 退出码 0，耗时 27.0s；stdout 仅一行 JSON：`{"ok":true,...,"commit":"83632a820c9614fd8ea8a3a5a27354f38ba2d49b","steps":[{"id":"worktree","ok":true},{"id":"env","ok":true},{"id":"install","ok":true,"durationMs":12312},{"id":"check-types","ok":true,"durationMs":3975}]}`；工作树内分支为 `probe/08-worktree-bootstrap`、`.env` 已复制、`check-types` 7/7 任务通过。验证后已清理该探测工作树与分支。
- 证据（失败实测）：`--path D:\tmp`（已存在）→ `path-exists`；`--base main` → `base-not-integration`；`--branch integration/dev-environment-hardening` → `branch-exists`；三种情况均未创建目标目录与分支。`--skip-install` 时类型检查仍执行；自检失败时保留工作树现场（fixture `check-types` 退出 1 用例覆盖）。
- 证据（静态检查）：`bunx biome check scripts/worktree.ts tests/tools/worktree.test.ts package.json` 通过。
- 证据（验证链）：`bun run verify` → 通过 4/4 步，总耗时 133.6s；单元测试 29 个文件 / 260 个用例通过（含 `tests/tools/worktree.test.ts` 10 个）。本机 turbo 子进程写 `.turbo` 被沙箱拒绝，类型检查与构建按工单 02 的逐工作区兜底执行。
- 已知限制：`bun install` 与 `check-types` 继承当前进程环境，只复制根 `.env` 文件、不注入子进程；Windows 下 bun 派生子进程有约 3s/次的启动开销，端到端约 27s；本机 Biome 的 `--write` 被环境拒绝（os error 5），格式差异已按 `biome check` 建议手工应用。
