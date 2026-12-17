# 04: 受控写工具、配额保护与审计日志

**What to build:** **管理员**授权的客户端能在沙箱内写入小文本和整理资料，默认保留同名原稿，误删后可恢复。只读授权无法发起写入，**创始人管理员**可追溯每次变更。

Blocked by: 01

Status: resolved

- [x] `write_text_file`、`create_folder`、`rename_node`、`move_node`、`copy_node`、`delete_node` 分别支持写文本、新建文件夹、重命名、移动、复制与软删。六个工具统一经 `FileSpace` 执行。
- [x] 只读**MCP 凭据**的 `tools/list` 隐藏全部写工具，`tools/call` 在服务端执行层拒绝直接调用任一写工具，**文件空间**无变化。
- [x] `write_text_file` 只接收按 UTF-8 编码后不超过 1 MB 的文本。默认 `conflict: "fail"`，同名时原稿保持不变。显式 `overwrite` 按 ADR-0010 将旧**节点**移入**回收站**，`keepBoth` 保留两份。
- [x] `delete_node` 仅软删至**回收站**。绑定的沙箱根文件夹本身禁止删除、移动和重命名。全部源与目标均须通过沙箱校验，越界时拒绝操作。
- [x] 新增物理字节前显式执行 `assertUploadAllowed` 校验**配额**。`write_text_file` 由工具按 UTF-8 字节数校验，`copy_node` 由受控写入口按复制计划的目标连接、总字节数及最大单文件字节数校验，通过后执行同一计划。全部写工具遵守**只读窗口**，提交后沿用异步**文档索引**规则，符合条件的写入和复制自动入队。
- [x] 六个工具均以签发**MCP 凭据**的**管理员**为操作者，在写事务中复核授权范围并写入 `audit_logs`。**审计日志**可查操作、目标、MCP 来源与凭据标识，不含明文令牌。
- [x] 官方 MCP 客户端与真实 PostgreSQL 端到端验证六个工具、只读双重限制、三种冲突结果、1 MB 等值与超界、**配额**和**只读窗口**拦截、沙箱根保护、目标越界、异步入队及**审计日志**落库。

## Comments

- 2026-12-17：经主人批准后由 `/to-tickets` 拆分生成。
- 2026-12-17 在独立 PostgreSQL 库 `cloudstorage_mcp_t04` 运行 `bun run db:migrate`，退出 0。官方客户端经本机 HTTP 连接 Hono `/mcp`，使用内存存储与队列。初次测试可复现工具缺失、只读列表暴露写工具以及复制未检查配额，修复后 `bun run test apps/server/tests/mcp-write-tools.test.ts apps/server/tests/mcp.test.ts --silent` 退出 0，共 20/20 项通过，其中本单新增 13 项。
- 实测只读凭据隐藏且直接拒绝全部六个工具，同步只读窗口阻断六种操作。UTF-8 文本 1,048,576 字节通过，多 1 字节拒绝。验证了默认冲突、保留两份、覆盖与软删保留旧对象、沙箱根和源目标校验。复制含 6 字节活跃文件的目录时，剩余 5 字节拒绝、6 字节通过。写入和复制按新节点入队，入队失败时仍保留正文和审计。逐条核对签发方、操作、目标、来源与凭据标识，审计不含明文令牌或正文。
- `bun run lint` 退出 0，保留原有 3 条警告及 1 条提示。目录配额汇总查询补充返回类型后，`bun run check-types` 退出 0（7/7），`bun run build --filter=server` 退出 0（5/5）。
- 首轮全仓测试在 Worker 构建前跳过 1 项，构建后重跑因共享临时目录出现其他任务的 `cloudstorage-worktree-*` 而退出 1。按 TESTING.md 将 `CLOUDSTORAGE_TEST_TMP` 设为 `D:\tmp\mcp-t04-isolated` 后，`bun run test --silent` 退出 0（68 个文件，776/776 项通过，无跳过）。`bun run tracker:check --dir mcp-server` 退出 0，扫描 7 个文件。
