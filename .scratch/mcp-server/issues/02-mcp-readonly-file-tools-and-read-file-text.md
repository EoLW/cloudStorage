# 02: 沙箱内浏览、按展示名搜索与分页读取正文

**What to build:** **管理员**可让客户端在授权范围内找到资料、查看元数据和分页读取正文。对于 PDF 与 DOCX，客户端能直接读到已有或本地提取的正文，也能得知需要等待后台处理或无法读取的具体原因。

Blocked by: 01

Status: resolved

- [x] `list_directory` 可分页排序并返回相对路径与**文档索引**状态，`get_file_info` 返回**节点**元数据，`search_files` 按**展示名**搜索沙箱子树。全部读取工具拒绝越界并排除**回收站**。
- [x] `read_file_text` 通过既有**对象**读取能力按行或字符分页返回纯文本、Markdown 和代码的 UTF-8 正文及续读位置，不向外部模型发送数据。
- [x] 读取 PDF 与 DOCX 时，`ai_document_indexes` 状态为 `ready` 且 `ai_document_chunks` 有对应**文档分块**就优先复用，不要求匹配当前向量化模型。按分块序号分页，附页码或段落定位、续读位置与重叠提示，保留分块边界，避免直接拼接造成默认 80 字符重叠区重复。
- [x] Worker 将结构化跳过原因写入 `ai_document_indexes.skip_reason`，离开 `skipped` 状态时清空。仅因后台大小上限而跳过（`size_exceeded`）且不超过 5 MB 时允许本地提取。无文本层（`no_text_layer`）、历史原因未知（空值）等其余 `skipped` 记录直接返回原因，不现场解析、不入队，不按错误文案推断。
- [x] 其余未索引 PDF 与 DOCX 在 5 MB 以内（含等值）时由 API 进程共享并发度为 1 的信号量，取得许可后按同一规则复核索引状态，本地提取且零外发。成功、失败和中止后均释放许可，提取用临时目录无残留。
- [x] 超过 5 MB 的未索引文档一律拒绝现场解析。仅在 AI 开启、向量化模型就绪、大小不超过 `retrieval.maxFileSizeMb` 且非 `skipped` 时，按**节点**去重投递后台**文档索引**队列并提示稍后重试。否则返回具体原因，不入队、不外发。
- [x] 官方 MCP 客户端接入真实 PostgreSQL、现有内存存储与队列，端到端覆盖浏览隔离、分页、旧模型 `ready` 复用、`skipped` 短路及大小超限例外、5 MB 与后台上限边界、调高上限后手动重建、并发提取互斥、失败清理、各项入队条件及 AI 关闭零外发。

## Comments

- 2026-12-17：经主人批准后由 `/to-tickets` 拆分生成。
- 2026-12-17 完成工单 02。使用独立 PostgreSQL 库 `cloudstorage_mcp_t02`，`bun install --frozen-lockfile` 和 `bun run db:migrate` 均退出 0。工具参数采用相对 `path` 或 `nodeId`，从 0 起按 `offset`、`limit` 分页，`nextOffset` 为 null 表示末页。文本按 Unicode 码点或行读取，PDF 和 DOCX 按分块序号读取。
- `bun run test apps/server/tests/mcp-read-tools.test.ts --silent=true apps/server/tests/mcp.test.ts` 退出 0，19/19 通过，其中本单 12 项。官方客户端经真实 HTTP 访问 Hono，验证沙箱隔离、回收站、分页、旧模型与缺块、排队期间变为 skipped、互斥提取、断开连接后销毁对象流及临时目录零残留。内存队列验证 5 MB 加 1 字节、6 MB 等值、6 MB 加 1 字节、模型就绪条件、并发去重及失败重试，每项模型请求均为 0。
- `bun run lint` 退出 0（已有 3 条警告、1 条提示），`bun run check-types` 退出 0（7/7），`bun run build --filter=server` 退出 0（5/5）。本机使用 `node dist/index.mjs` 启动 API，`/health` 返回 200，官方客户端调用四个工具均成功。用本地存储读取补齐至 5 MB 的 30 页纯文本 PDF，Windows API 进程工作集调用前为 194.56 MiB、峰值 223.67 MiB。此数据仅代表该样例。
- 首次全仓测试与构建并行，生产 Worker 产物尚未生成时跳过 1 项。补充空文本用例并完成构建后，`bun run test --silent` 退出 0，68 个文件、775/775 全部通过。测试结束后已删除专属临时库。
- `bun run tracker:check --dir mcp-server` 退出 0，扫描 1 个功能目录、7 个文件。
