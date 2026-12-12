# 01: 格式与 lint 基线

**What to build:** 仓库第一次可以「完整只读 lint 全绿」：检查不再扫描生成物、行尾统一、格式只发生一次机械提交；只读检查与自动修复是两条独立命令，CI 只用只读那条。

**Blocked by:** None (can start immediately)

Status: resolved

- [x] 一次完整只读 lint 在全仓零诊断通过，且不再检查生成的类型文件。
- [x] 仓库内行尾统一；Windows 检出不再产生整文件格式差异。
- [x] 纯格式化提交只含格式变化，忽略空白后的 diff 无语义改动。
- [x] 自动修复与只读检查是两条独立命令，文档说明各自用途。

## Comments

- 2026-12-11 实现子智能体 impl-01（ticket 分支 `ticket/01-lint-baseline`，基于 `93afaa0`）。

### 提交

- `3c194f3` chore(lint): 拆分只读检查与自动修复命令并统一行尾约定
- `3f52b6e` style: 对全仓应用 Biome 机械格式化
- `689d5b9` fix(lint): 修复剩余 lint 诊断并保留有依据的抑制
- 本提交: 勾选验收项、状态改为 resolved 并记录证据

### 证据

- 最终只读检查：`bunx biome check .` → 退出码 0，`Checked 463 files. No fixes applied.`，0 errors / 0 warnings / 0 infos。在生成 `apps/web/next-env.d.ts`、`apps/web/.next/` 与三个 `src/env.ts` 之后复跑仍为 0；这些生成物已由 `biome.json` 的 `!**/src/env.ts`、`!**/next-env.d.ts` 等排除。
- 行尾统一：`git ls-files --eol` 共 488 个跟踪文件，485 个为 `w/lf`，仅 `cli.ps1` 为 `w/crlf`（`.gitattributes` 有意保留 CRLF）。新建临时 worktree（`git worktree add --detach <tmp> HEAD`）后统计同样为 `w/crlf=1 w/lf=485`；`README.md` 字节统计 CR=0 / LF=130，确认 checkout 即 LF。
- 纯格式化提交：`git show --stat 3f52b6e` → 155 files changed, 4038 insertions(+), 3673 deletions(-)。`git show --ignore-all-space --stat 3f52b6e` 仍显示 134 文件（527+/162-），原因是 `-w` 按行比较，无法忽略折行、尾逗号位置移动与 Markdown 表格分隔行对齐，这些均由格式化器产生、无语义变化。更强的机械性证据：把父提交 `3c194f3` 检出并用同一 Biome 版本执行 `format --write`，再与 `3f52b6e` 逐文件比较 `git hash-object` 与提交 blob 哈希，155/155 完全一致（mismatched=0）。
- 命令拆分：`bun run lint` = `biome check .`（只读，退出码 0）；`bun run lint:fix` = `biome check --write .`；`bun run check` = `bun run lint:fix` 兼容别名。README「验证」与根 AGENTS.md「验证」已写明 `check`/`lint:fix` 会写入文件。
- 手工修复：`biome check --write` 无安全修复可应用（0 changed），剩余 20 warnings + 13 infos 逐条处理：`useOptionalChain` 2、`noNonNullAssertion` 1、`noUnusedImports` 1、`noUselessFragments` 1、`useDomNodeTextContent` 3（2 处改 `textContent`，1 处 body 文本检查保留 `innerText` 并注明原因）、`noImgElement` 2（跨源且需会话凭据的图片，保留并注明）、`noImportantStyles` 9（3 处改为提高选择器优先级，6 处保留并注明原因）、`noDescendingSpecificity` 1（调整顺序）、`useExhaustiveDependencies` 12（5 处重置/触发器副作用保留并注明原因，1 处无法生效的 useMemo 改为普通计算）、`suppressions/unused` 1（删除失效注释）。
- 类型检查：逐个工作区 `bun run check-types`（api/auth/db/storage/ui/server/web）全部通过；`turbo run check-types` 在本机 DSH 沙箱下创建 `.turbo` 目录被拒绝（环境限制，与代码无关），故改为直跑各工作区脚本。
