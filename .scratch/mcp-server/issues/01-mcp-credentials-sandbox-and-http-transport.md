# 01: 独立 MCP 凭据、路径沙箱与无状态 HTTP 接入

**What to build:** **管理员**可为外部客户端签发本人专用的**MCP 凭据**，限定权限、文件夹与有效期。客户端可独立完成握手，服务重启后仍能请求。撤销授权或绑定文件夹失效后，客户端立即失去访问能力。

Blocked by: None

Status: resolved

- [x] 官方 MCP TypeScript SDK 版本由根工作区 catalog 统一管理。数据库迁移新增 `mcp_credentials`，每份凭据归属单个**管理员**，保存名称、脱敏前缀、令牌哈希、只读或读写权限、`scoped_to_root`、可空外键 `root_node_id`（`ON DELETE SET NULL`）、根文件夹**展示名**快照、创建时间、有效期、撤销时间和最后使用时间。
- [x] 受保护的控制面只允许**管理员**列出、创建和撤销本人**MCP 凭据**。绑定目标必须是未删除的文件夹。明文令牌仅创建时返回一次，撤销立即生效，创建与撤销均写入**审计日志**且不含明文。
- [x] API 包内框架无关的 `mcp` 深模块以标准 HTTP 请求与响应为边界，每次请求独立创建无状态 `WebStandardStreamableHTTPServerTransport` 并注册工具，请求结束释放资源。Hono 挂载 `ALL /mcp`，PM2 重启后无需恢复内存会话。
- [x] 逐请求核验 Bearer 令牌并在通过后更新最后使用时间。缺失、无效、撤销或过期返回 401，签发方已禁用或绑定范围不可访问返回 403。管理中心登录态、**WebDAV 凭据**和**分享链接**均不能替代令牌。
- [x] 路径解析拒绝 `..`、越界标识及**回收站**内容。`scoped_to_root` 为真时，仅认原**节点**，标识为空、目标不存在、类型非文件夹或处于**回收站**一律拒绝。恢复原**节点**可续用，永久清除后永久失效，同路径重建不得重绑或放宽为全**文件空间**。
- [x] 按 ADR-0015 的协议头约定为 `/mcp` 显式配置 CORS `allowHeaders` 与 `exposeHeaders`，预检允许认证、内容协商和 MCP 协议头，跨源客户端能读取所需响应头。
- [x] 以官方 MCP 客户端、真实 PostgreSQL 和可注入时钟经 HTTP 验证无状态握手、401/403、凭据归属与生命周期、路径穿越与越界拒绝、原**节点**移入**回收站**、恢复及永久清除。补齐 CORS 预检测试，既有全仓验证通过。

## Comments

- 2026-12-17：经主人批准后由 `/to-tickets` 拆分生成。
- 2026-12-17：工单 01 已完成。根 catalog 锁定安装 SDK 1.32.2，`bun install`、`bun run db:generate`、`bun run db:migrate` 和 `bun run doctor` 均退出 0。开发库已应用 6 个迁移，含 `20261217125120_true_mother_askani`。自检仅提示默认开发端口未启动。
- `bun run test apps/server/tests/mcp.test.ts` 退出 0，7 项通过。官方客户端经本机 HTTP 连接 Hono 与独立协议处理器，验证无状态握手、更换应用实例、实时鉴权、原节点生命周期、沙箱、控制面、审计和 CORS。生产构建启动后实测 `/health` 200、`OPTIONS /mcp` 204 和匿名 `POST /mcp` 401，Hono CLI 批量检查 4/4 通过。
- `bun run lint` 首次因生成快照格式退出 1，格式化该快照后退出 0（已有 3 条警告、1 条提示）。`bun run check-types` 退出 0（7/7），`bun run build` 退出 0（6/6），`bun run docs:links` 退出 0。
- `bun run test` 在已有数据且启用 AI 的开发库首次退出 1（759/763），3 个归档断言收到额外索引任务，1 个索引断言统计到既有数据。保留开发库配置，改用独立空白 PostgreSQL 库，通过进程环境指定 `DATABASE_URL`，`bun run db:migrate` 和 `bun run test` 均退出 0（67 个文件，763/763）。`bun run tracker:check --dir mcp-server` 退出 0，扫描 7 个文件。
