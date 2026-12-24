# 05: 协作导航精简、测试指南同步与全仓验收

**What to build:** 同步更新仓库协作指南与测试指南以覆盖新命令、单文件 Vitest 用法与 RAG 评测导航，保持 E2E 范围映射规则不变，并完成全仓验证链与隔离栈真实入口验证后在功能分支本地提交。

Blocked by: 02, 03, 04

Status: resolved

- [x] 更新仓库协作指南：新增 RAG 评测触发词导航（区分离线校验参数与会登录上传的校准，注明离线复算依赖原始记录保存）、明确单文件 Vitest 单测命令写法、合并重叠文档查询条款（保留原触发条件与联网文档查询约束）、删去滞后的旧 6 步验证链枚举并指向测试指南。
- [x] 更新测试指南：补齐离线复算、离线续汇总（注明面向本机隔离全量）、失败文档重试与只读 AI 诊断的命令语义及日常迭代工作流，不修改 E2E 范围映射规则与测试。
- [x] 全部验证通过：脚本类型检查、离线校验、定向 Vitest 单测、实机只读 AI 诊断（含 JSON 模式）、文档链接检查、工单检查器与完整 7 步验证链均退出码 0。
- [x] 运行范围判定并记录结果；在具备隔离测试栈条件时完成对应真实入口与 E2E 验证（不具备隔离条件时明确列出未验证项，绝不对个人或生产实例运行重置型 E2E）。
- [x] 仅显式暂存计划内改动文件并在功能分支本地提交（保留原有未跟踪文件，不执行远端推送）；在评论中注明 Bot 本地协作约定交由统筹 Bot 独立更新。

## Comments

- 2026-12-24：由 Neon 基于 v2.1 终审定稿拆分创建。
- 2026-12-24：`bun run check-types:scripts`、`bun run eval:rag -- --validate-only`（12 份、50 题、2 夹具、280 块）、`bun run test -- tests/tools/rag-eval.test.ts tests/tools/doctor.test.ts apps/server/tests/ai-config-and-probe.test.ts`（148/148）、`bun run doctor -- --ai` 与 `bun run doctor -- --ai --json`（单行，0 失败）、`bun run docs:links`（35 文件 100 链接）及 `bun run tracker:check --dir rag-eval-retro-hardening`、`bun run tracker:check` 均退出 0。
- 2026-12-24：`bun run verify` 复跑退出 0，7/7，386.9 秒，75 个文件 1009 项单测和 Worker 产物测试 1 项全通过。初次验证因并行测试冲突在隔离库遗留探活夹具，引发 3 项归档用例多出 ai.index 入队。诊断用例已迁至独立临时 schema，清理本次隔离库测试夹具后归档单测 47/47 通过，未改归档代码或断言。
- 2026-12-24：以 02 的三个定版 ID 实跑 `bun run eval:rag:calibrate -- --aggregate <ids> --json` 退出 0，生成本地批次 `calibration-a1fa181c-9ed2-4dd8-b753-d56477f6d934`，3 轮、topK 12、minSimilarity 0.25，与冻结基线解析值一致。未覆盖原件。
- 2026-12-24：`git diff --cached --name-only | bun run e2e:scope --stdin` 判定 all，26 个文件触发全部 12 段。**未运行重置型 E2E**。本机无已确认可安全重置的隔离应用栈，按用户确认不另建临时栈，留待后续 PR 的 GitHub CI `e2e-evidence` 执行。本地实测包括 HTTP 流式 CLI、隔离库探活 handler、诊断 CLI 和离线复盘。
- 2026-12-24：显式暂存计划内 26 个文件，在 `feat/rag-eval-retro-hardening` 本地提交，保留三项原有未跟踪内容，不推送。M5 的 Bot 本地协作约定由统筹 Bot 独立更新，未纳入仓库。
