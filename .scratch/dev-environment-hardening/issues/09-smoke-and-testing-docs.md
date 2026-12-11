# 09: 冒烟命令与测试文档单一来源

**What to build:** 功能冒烟与实机冒烟成为可发现的正式命令，先打印前置条件、失败给可读原因；测试说明合并为唯一一份并与现状一致（启动、环境、E2E 与证据门、冒烟、日志、跨平台注意），删除过期副本；协作指南有带触发词的指针；文档相对链接可用；流程词统一。

**Blocked by:** 02, 03, 04, 05, 06, 07, 08

Status: resolved

- [x] 功能冒烟与实机冒烟是正式命令，默认连接本地开发入口，允许环境覆盖。
- [x] 冒烟命令先打印前置条件（运行栈、管理员口令状态），失败时给出可读原因。
- [x] 测试说明合并为单一来源并删除过期副本；内容覆盖测试栈启动、环境变量、E2E 与证据门、冒烟、日志、跨平台注意。
- [x] 协作指南含带触发词（起测试栈、跑 E2E、跑冒烟、开工单）的指针。
- [x] 文档中的相对链接经检查可用。
- [x] 流程词统一为验证链、门禁、测试栈、工单检查器，不进入产品术语表。

## Comments

实现与验收（2026-12-11）：

- **冒烟命令**：新增 `scripts/smoke.ts`（底层 `apps/server/tests/feature-smoke.ts`）与 `scripts/smoke-live.ts`（底层 `apps/server/tests/live-smoke.ts`），共用 `scripts/lib/smoke.ts`；默认目标 `http://127.0.0.1:3000`，`BASE_URL` 可覆盖；先打印目标地址、`/health` 状态、账号环境变量、管理员口令状态与数据提醒；不可达时给 `bun run dev` / `bun run doctor` 修复提示；支持 `--check-only` 与 `--json`，前置条件通过后运行底层脚本并透传退出码。`package.json` 增加 `smoke`、`smoke:live`。实测（三进程测试栈在线、PostgreSQL/Redis 可用）：`bun run smoke -- --check-only` 与 `bun run smoke:live -- --check-only` 均退出码 0，打印 `✓ API /health：HTTP 200，status=ok，database=true redis=true storage=true queue=true`。
- **测试文档单一来源**：新增 `TESTING.md`（测试栈启动、命令总表、E2E 段落与证据门、冒烟前置条件、日志与 CI artifact、跨平台注意、工单检查器与关闭清单指针，并链接 ADR-0016）；删除 `TEST_INFRA.md`、`TEST_READY.md`；README 的验证段落与 AGENTS.md 改为指向 TESTING.md。AGENTS.md 验证章节收敛为「先读 TESTING.md」+ 触发词表（起测试栈 / 跑 E2E / 跑冒烟 / 开工单）并保留高频命令。流程词统一为验证链、门禁、测试栈、工单检查器，未写入 GLOSSARY.md。
- **文档相对链接检查**：新增 `scripts/check-docs-links.ts`（扫描已跟踪的 README.md、AGENTS.md、TESTING.md 与 docs/**；跳过外链、纯锚点、代码块与行内代码、未跟踪文件；`--json` 输出坏链接的文件 + 行号 + 目标）；接入 `scripts/verify.ts` 的 STEPS 末位。实测 `bun run docs:links`：24 个文件、20 条相对链接，0 失效。
- **工具测试**：`tests/tools/smoke.test.ts` 8 例（stub `/health`、降级/不可达、`--check-only`、`--json`、非法 BASE_URL、退出码透传）与 `tests/tools/check-docs-links.test.ts` 5 例（有效/失效链接、未跟踪与范围外文件、`CLOUDSTORAGE_ROOT`、真实仓库全绿），共 13 例通过。
- **验证链**：`bun run verify` 退出码 0，通过 6/6 步（工单检查、只读 lint、类型检查、单测 148.3s、构建、文档链接），总耗时 195.4s。本机 Biome/turbo 子进程写工作树受限，按工单 02 的兜底方式逐工作区执行等价命令（检查内容未降低）。
- **规格终态**：本工单是规格最后一个议题，按工单检查器不变量（全部议题完成 ⇒ 规格必须终态）把 `.scratch/dev-environment-hardening/spec.md` 改为 `Status: resolved`。
