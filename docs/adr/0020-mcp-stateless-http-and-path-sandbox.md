# MCP Server 采用无状态 Streamable HTTP、路径沙箱与独立凭据

Phase 2 实现本决策，依赖 [ADR-0019](./0019-ai-rag-in-postgres-and-isolated-queue.md) 已落地的 AI 深模块。为避免 2GB 单节点重启导致会话失效，并防止外部 AI 客户端越权访问或误覆盖文档，决定沿用 [ADR-0017](./0017-webdav-protocol-module.md) 的 WebDAV 模式，将协议与工具注册收口为 `packages/api/src/mcp/` 框架无关深模块。Hono 以无状态 `WebStandardStreamableHTTPServerTransport` 挂载 `ALL /mcp`，通过独立于登录态与 **WebDAV 凭据** 的 **MCP 凭据** 实施路径沙箱。所有写工具经由 `FileSpace` 执行。

## Considered Options

- **采用有状态 MCP 会话（服务端常驻内存会话表）**：单节点 2GB 内存下存在常驻状态泄漏风险，且 PM2 重启会直接中断外部客户端连接。已放弃。
- **仅靠 `root_node_id ON DELETE SET NULL` 表达根目录限制**：当绑定文件夹被永久清除后，外键置空会把受限凭据静默提权为全 **文件空间** 访问。已放弃。
- **直接复写 `drive_nodes` 或允许 `write_text_file` 默认覆盖写**：绕过 `FileSpace` 会破坏 **只读窗口**、命名冲突与 **文档索引** 入队一致性。默认覆盖写极易因 Agent 误调用损坏现有文件。已放弃。
- **在 API 进程为 `read_file_text` 现场解析任意大小的 PDF / DOCX**：会破坏 [ADR-0012](./0012-single-node-deployment-for-v1.md) 的进程隔离，外部 Agent 连续分页读取大文件时极易引发 API 进程 OOM。已放弃。

## Consequences

- 鉴权时检查 `mcp_credentials`。**MCP 凭据** 已撤销、已过期或签发它的 **管理员** 已被禁用时，拒绝访问。对只读凭据，`tools/list` 隐藏全部写工具，`tools/call` 强制拒绝调用写工具。
- `scoped_to_root` 为真时，`root_node_id` 只认原 **节点** 标识，标识为空、目标不存在、类型非文件夹或位于 **回收站** 时一律拒绝访问。沿用 [ADR-0021](./0021-private-chat-session-lifecycle.md) 的恢复规则，原 **节点** 恢复后可继续使用凭据，永久清除后凭据永久失效。即使原路径出现同名文件夹，也不得按路径重绑或放宽为全 **文件空间** 访问。
- 按 [ADR-0013](./0013-domain-free-deployment.md)，Next.js 兜底代理与生产 Nginx 透传 `/mcp` 并关闭响应缓冲。WebDAV 路由当前未挂载 CORS。参照 [ADR-0015](./0015-upload-task-lifecycle-module.md) 的线缆头放行约定，Hono 为 `/mcp` 显式配置 MCP 协议头的 CORS `allowHeaders` 与 `exposeHeaders`。设置页沿用 `resolveWebdavEndpoint` 的推导规则，优先使用运行时配置的 `API_URL`，未配置时按当前访问源拼接 `/mcp` 展示接入地址。
- 六个写工具通过 `createScopedFileSpace` 返回的受控接口执行，遵守 **只读窗口**，在写事务中复核范围并记录 **审计日志**。新增物理字节前必须显式调用 `assertUploadAllowed` 校验 **配额**。`write_text_file` 由工具按 UTF-8 字节数校验，`copy_node` 由受控写入口根据复制计划中的目标连接、总字节数和最大单文件字节数校验，通过后执行同一计划。
- `write_text_file` 仅限 UTF-8 小文本，默认 `conflict: "fail"`，显式覆盖沿用 [ADR-0010](./0010-overwrite-uses-trash-instead-of-versions.md) 将旧 **节点** 移入 **回收站**。删除工具仅允许软删，删除、移动、重命名工具均禁止操作凭据绑定的根目录本身。
- `read_file_text` 读取 PDF / DOCX 时，若 **文档索引** 的 `status = "ready"` 且 `ai_document_chunks` 中存在 **文档分块**，即优先复用，无需匹配当前向量化模型。Phase 1 默认重叠 80 字符（`AI_DEFAULT_CHUNK_OVERLAP`），应按 **文档分块** 分页返回或去除重叠，不保证直接拼接能无损还原原文。
- API 依据 Phase 1 的 2 GB 单节点实测基线，将未索引文档的本地提取上限固定为 5 MB（含等值），每个进程同时只提取一份，不调用外部模型。后台索引上限 `retrieval.maxFileSizeMb`（默认 20 MB）独立可调。上传后 Worker 可因超过后台上限将小文档标为 `skipped`，此时仅当 `ai_document_indexes.skip_reason = 'size_exceeded'` 且文件不超过 5 MB 时仍允许本地提取，关闭 AI 后也可读取。
- 其余 `skipped` 文档直接返回跳过原因，不现场解析或入队，包括无文本层扫描件（`no_text_layer`）、历史原因未知（`skip_reason IS NULL`）以及超过 5 MB 的已跳过文档。跳过判定只使用结构化原因码，不解析错误文案。
- 超过本地上限的未索引文档一律拒绝现场解析。仅当 AI 总开关已启用、向量化模型已就绪、文件未超过后台索引上限且未标记为 `skipped` 时，才自动将 **文档索引** 任务入队。否则直接返回具体原因，不入队。AI 未启用时保持零外发。
- MCP 语义检索工具复用 `packages/api/src/ai/` 的两级门控混合检索，按当前向量化模型过滤。**检索作用域** 始终排除 **回收站**，`scoped_to_root` 为真时仅限 `root_node_id` 指定的文件夹子树。AI 未启用或未就绪时，语义检索工具明确报错，不影响普通文件读写。检索和索引只校验向量化模型，问答仍须同时配置对话模型。
