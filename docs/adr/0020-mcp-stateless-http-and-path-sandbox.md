# MCP Server 采用无状态 Streamable HTTP、路径沙箱与独立凭据

面向外部 AI 客户端开放私人云盘读写与语义检索能力时，需要避免 2GB 单节点重启导致的会话失效，同时防止外部 Agent 越权访问目录、绕过 **配额** 或误覆写破坏文档。决定将 MCP 协议与工具注册收口为 `packages/api/src/mcp/` 框架无关深模块（对齐 ADR-0017 WebDAV 模式），在 Hono 层以无状态 `WebStandardStreamableHTTPServerTransport` 挂载于 `ALL /mcp`；鉴权使用独立于登录态与 **WebDAV 凭据** 的 **MCP 凭据**，并通过显式根目录绑定标志实施路径沙箱；所有写工具强制经由 `FileSpace` 执行并显式补齐 **配额** 校验与 **审计日志**。

## Considered Options

- **采用有状态 MCP 会话（服务端常驻内存会话表）**：单节点 2GB 内存下存在常驻状态泄漏风险，且 PM2 重启会直接中断外部客户端连接。已放弃。
- **仅靠 `root_node_id ON DELETE SET NULL` 表达根目录限制**：当绑定文件夹被永久清除后，外键置空会把受限凭据静默提权为全 **文件空间** 访问。已放弃。
- **直接复写 `drive_nodes` 或允许 `write_text_file` 默认覆盖写**：绕过 `FileSpace` 会破坏 **只读窗口**、命名冲突与 **文档索引** 入队一致性；默认覆盖写极易因 Agent 误调用损坏现有文件。已放弃。
- **在 API 进程对任意大文档直接现场运行 PDF/DOCX 解析响应 `read_file_text`**：会破坏 ADR-0012 的进程隔离，外部 Agent 连续分页读取大文件时极易引发 API 进程 OOM。已放弃。

## Consequences

- `mcp_credentials` 引入不可隐式放宽的 `scoped_to_root` 标志：当绑定根目录但 `root_node_id` 为空、目标根目录位于 **回收站**，或签发该凭据的 **管理员** 已被禁用时，鉴权层一律拒绝访问；只读凭据在 `tools/list` 阶段即隐藏全部写工具。
- 路由接入遵循 ADR-0013 与 WebDAV 一致模式：Hono 挂载 `ALL /mcp` 并显式配置 MCP 协议头 CORS（遵循 ADR-0015），Next.js 兜底代理与生产 Nginx 配置同步透传 `/mcp`（关闭响应缓冲），设置页按当前访问源动态拼接展示接入地址。
- 因 `FileSpace.commitFile` 本身仅校验 **只读窗口** 而不校 **配额** 或写 **审计日志**，MCP 写工具必须在调用 `FileSpace` 前显式执行 `assertUploadAllowed` 并在完成后写入 `audit_logs`；`write_text_file` 默认 `conflict: "fail"` 且限 UTF-8 小文本，显式覆盖沿用 ADR-0010 将旧 **节点** 移入 **回收站**，删除工具仅允许软删且禁止删除凭据根目录本身。
- `read_file_text` 对 PDF / DOCX 优先直接拼接已就绪的 **文档分块** 返回；未索引文件仅对小体积文档在 API 侧做单并发兜底提取，超限未索引文件拒绝现场解析并自动触发后台索引入队。
