# 04: 议题跟踪器检查器

**What to build:** 议题状态词表与规格终态有明确定义；非法状态、悬空阻塞、未终态规格、已完成却未勾验收会被验证链与提交钩子拦下；历史功能目录只按显式基线豁免；关闭工单有可照做的步骤。

**Blocked by:** 02, 03

Status: resolved

- [x] 状态词表与规格状态取值有文档定义，实际使用的终态被正式承认，写法统一。
- [x] 检查器拒绝非法状态、悬空阻塞、全部议题完成但规格未终态、已完成议题存在未勾验收。
- [x] 检查器可按功能目录单独运行，并接入根验证命令阻断；当前仓库在仅豁免历史目录的前提下全绿。
- [x] 提交钩子在议题目录变更时运行检查。
- [x] 关闭工单的固定步骤（状态、验收勾选、证据评论）有可照做的清单。

## Comments

- 2026-12-11 实现子智能体 impl-04（ticket 分支 `ticket/04-issue-tracker-checker`，基于集成分支 `fdc4bf8`）。

### 交付

- 检查器 `scripts/check-issues.ts`：默认扫描 `.scratch/*/spec.md` 与 `.scratch/*/issues/*.md`；支持 `--dir <feature>`（功能目录名、相对或绝对路径）与 `--json`（单行 `{ ok, violations: [{ file, line, code, message, fix }] }`）；退出码 0 通过、1 违规、2 参数用法错误。
- 规则：状态必须顶格 `Status: <值>` 且取词表六值（拒绝 `**Status:**` 与缩进）；`Blocked by` 引用文件必须存在，已 `resolved` 议题不得留下未 `resolved` 的阻塞项；功能内全部议题进入终态时 `spec.md` 必须存在且同为终态；`resolved` 议题不得存在未勾选验收项。唯一基线豁免 `.scratch/private-cloud-drive/` 的未勾验收项（原因写在检查器注释，其它目录不豁免）。
- 接入：`package.json` 新增 `tracker:check`；`scripts/verify.ts` 在 STEPS 最前面插入「工单检查」；`.githooks/pre-commit` 在暂存路径含 `.scratch/` 时运行 `bun run tracker:check`，失败即拒绝提交。
- 文档：`docs/agents/issue-tracker.md` 补状态词表、终态、规格状态取值、统一写法、检查器用法与「关闭工单」清单；`docs/agents/triage-labels.md` 正式承认 `resolved` 为终态；ADR-0016 中的命令名统一为 `tracker:check`。
- 测试：`tests/tools/check-issues.test.ts`（18 个），只通过 `bun` 子进程 + 临时议题目录 fixture 断言退出码与输出，未 import `scripts/**`。

### 证据

- `bun run tracker:check`：退出码 0，`✓ 工单检查通过：扫描 5 个功能目录、60 个文件`；`--dir dev-environment-hardening` 通过（10 个文件），`--dir private-cloud-drive` 通过（28 个文件）。
- 违规 fixture（测试内）：非法状态、加粗状态、悬空阻塞、已 resolved 引用未完成阻塞、全部议题终态但规格未终态、全部终态缺规格、未勾验收、规格缺状态 → 均退出码 1，输出含 `file:line` 与修复提示；`--dir beta` 只报告指定目录；`--dir does-not-exist` 退出码 2。
- `bunx vitest run tests/tools/check-issues.test.ts`：18 tests passed。
- `bunx biome check scripts/check-issues.ts tests/tools/check-issues.test.ts scripts/verify.ts package.json`：0 诊断；`bun run lint` 全仓 0 诊断。
- `bun run verify`：退出码 0，`验证摘要：通过 5/5 步，总耗时 180.5s`（工单检查 3.4s、只读 lint 6.5s、类型检查 33.4s（本地沙箱 turbo 兜底）、单元测试 114.9s（32 个文件 304 个测试）、构建 22.3s（兜底））。合并集成分支后按约定重跑，结论见文末。

### 偏离与已知限制

- “`Blocked by` 引用必须全部 `resolved`”按关闭语义执行：已 `resolved` 的议题不得保留未 `resolved` 的阻塞项；未完成议题允许带着未完成阻塞（进行中的 pm2 功能依赖此语义）。引用文件缺失一律报错。
- 本机 DSH 沙箱继续拒绝 Biome 直接写工作区（`拒绝访问 (os error 5)`）；新增/改动 TS 文件通过 `biome check --stdin-file-path ... --write --unsafe` 格式化，并由只读 `bun run lint` 确认 0 诊断。CI/正常环境不受影响。
- 合并后一次重跑出现与本工单无关的既有测试偶发失败（`tests/tools/worktree.test.ts` 30s 超时、`apps/server/tests/webdav-worker.test.ts` 因共享开发数据库里残留的同步任务返回 403）；单独重跑与随后全量重跑均通过，未修改这些测试。

## 合并后复跑

- 收尾时集成分支为 `fdc4bf8`（与本工单基点相同）；`git merge integration/dev-environment-hardening` → `Already up to date.`，最终实现提交 `cf4034d`。
- `bun run tracker:check`：退出码 0，`✓ 工单检查通过：扫描 5 个功能目录、60 个文件`。
- `bun run verify`：退出码 0，`验证摘要：通过 5/5 步，总耗时 141.8s`（工单检查 3.4s、只读 lint 6.9s、类型检查 34.3s（本地沙箱 turbo 兜底）、单元测试 88.0s（32 个文件 304 个测试）、构建 9.2s（兜底））。
- 提交钩子实测：`git commit` 输出「pre-commit: 检测到 .scratch/ 变更，运行工单检查」，工单检查通过后提交成功；随后 Biome 自动修复阶段沿用本工单已知的沙箱限制输出 `拒绝访问 (os error 5)`（只读 lint 由 verify 保证）。
