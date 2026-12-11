# 验证链与 CI 门禁

仓库此前没有任何自动守卫：无 `.github/`、无 pre-commit hook；自带的 `bun run check` 是 `biome check --write`（会改文件），且在 Windows `core.autocrlf=true` 下重写全仓行尾，实际不可用。验证靠会话里手拼命令（本次会话 `check-types`×6、`test`×5、`build`×4、全量 E2E×3），测试栈缺服务时只得到连库堆栈。E2E 是真实入口的唯一证据（本次 4MB 分片连接重置缺陷由它发现），但全量 4–5 分钟且出现时序 flake。决定把验证固定成三层：**可 lint 的仓库 + 一条 `verify` + 由确定性映射驱动的 E2E 证据门**；CI 的 PR 门禁只跑静态检查、单测与构建，E2E 不进入每 PR 的自动门禁。

## Considered Options

- **每个 PR 自动跑全量 E2E**：CI 冷启动 8–12 分钟，41 例串行且已观察到时序 flake；反馈变慢会诱发绕过门禁。已放弃；改为手动/夜间跑全量，PR 只跑映射要求的 spec。
- **E2E 是否需要跑靠人判断**：不可复现，且本次会话已证明「漏跑」没有兜底。已放弃；改为 `scripts/e2e-scope.ts` 的版本化路径映射（未匹配的 apps/packages 代码路径 → 全量 fail-safe），人只负责执行与例外裁决。
- **建议制 vs 硬门禁**：建议制（PR 摘要提示 + reviewer 确认）成本低但无法保证真跑。选择硬门禁：required check `e2e-evidence` 在不需要时直接成功、需要时保持 pending，直到手动 workflow 在 PR head SHA 上回写成功；代价是该 workflow 必须在所有 PR 上运行（不能加路径过滤），且 required check 需仓库所有者开启。
- **husky / lint-staged**：引入新依赖与新配置面。已放弃；改用仓库内 `.githooks/pre-commit` + `core.hooksPath`，仅作为可选本地加速，CI 才是强制守卫。
- **只检查变更文件、不清理存量格式**：仓库从未格式化，混着生成文件（biome 的 `useIgnoreFile:false` 也检查 `src/env.ts`）。已放弃；选择先排除生成文件、统一 LF、做一次纯格式化提交，此后全仓 lint 零报错。
- **清理 `private-cloud-drive` 的历史工单**：110 条未勾验收属于已完结历史，清理是纯噪声。已放弃；只在检查器里按目录白名单豁免，并把原因写进脚本注释。

## Consequences

- PR 门禁反馈约 2–3 分钟（安装 + lint + 类型 + 单测 + 构建）；需要 E2E 的改动会显式阻塞到真跑过为止，证据与 SHA 绑定，新提交会重置状态。
- 「产品不使用 Docker」（ADR-0007/0012）不变：CI 的 PG/Redis service containers 属于检查基建，不进交付物。
- 仓库所有者需在 GitHub 开启 `verify` 与 `e2e-evidence` 的 required checks；仓库侧只提供 workflow 与说明。
- 路径映射是需要维护的资产，必须带单测；映射漏判时以 reviewer 判断为准并在 PR 记录原因。
- 一次纯格式化提交产生大 diff，但语义为零、集中在一个提交内；此后 `lint` 只读、`check` 写入，职责不再混淆。
- 议题跟踪器有了机器可检查的状态词表与不变量（`tracker:check` 接入 `verify`）；历史白名单是显式技术债，不是静默放过。
- 验证语义固定为：`verify` 只做静态/单测/构建并要求 Postgres 可用（不启动服务、不重置数据）；`verify:e2e` 独立，要求 PG + Redis + Web/API/Worker 健康。本地 E2E `retries: 0`（让 flake 暴露），手动/夜间 CI `retries: 1`（带 JSON 产物）。
- 流程词（验证链、门禁、测试栈、工单检查器）不进入产品 `GLOSSARY.md`，落 `TESTING.md` 与 `AGENTS.md`；决策记录只保留本 ADR。
