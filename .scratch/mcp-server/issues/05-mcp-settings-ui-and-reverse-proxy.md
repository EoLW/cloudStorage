# 05: 设置中心的 MCP 接入页与无域名反向代理

**What to build:** **管理员**可从「WebDAV」旁的「MCP 接入」页复制当前环境可用的地址，签发和撤销本人凭据，并把配置复制到外部客户端。通过 IP 访问或生产反向代理接入时都能完成握手。

Blocked by: 01

Status: resolved

- [x] 系统导航在「WebDAV」旁提供「MCP 接入」入口，**创始人管理员**与**普通管理员**均能打开 `/settings/mcp`，**分享访问者**无法访问。
- [x] 地址卡片通过 `resolveMcpEndpoint` 复用 `resolveWebdavEndpoint` 推导规则，优先使用运行时 `API_URL`，未配置时按当前访问源拼接 `/mcp`。可一键复制地址和使用令牌占位符的常见 MCP 客户端 JSON 配置示例。
- [x] 列表只展示本人**MCP 凭据**，含名称、脱敏前缀、只读或读写徽章、全**文件空间**或文件夹**展示名**、最后使用与创建时间。改名后展示原文件夹的当前名称，在**回收站**内也一样。原**节点**缺失或类型异常时回退至签发快照。状态区分正常、文件夹在**回收站**、原文件夹已失效、已过期和已撤销。
- [x] 新建弹窗可填写名称、选择只读或读写、指定全文件空间或经文件夹选择器绑定文件夹、设置有效期（7 天、默认 30 天、90 天、永不过期）。签发后一次性显示明文令牌并可一键复制含令牌的配置，关闭后不可再查。撤销须二次确认并刷新状态。
- [x] 按 ADR-0013，Next.js 同源兜底代理支持 `/mcp` 和 `/api/mcp`，均转发至后端 `/mcp`，保留认证和协议头，关闭二次压缩与缓冲。生产 Nginx 推荐配置文档增加 `location ^~ /mcp`，关闭 `proxy_buffering` 与 `proxy_request_buffering`。
- [x] 运行时配置测试覆盖绝对地址、相对前缀和未配置场景。无域名代理转发、Nginx 契约与设置页组件测试覆盖双入口、头透传、缓冲、权限、状态、复制与撤销。全仓类型检查及构建通过。

## Comments

- 2026-12-17：经主人批准后由 `/to-tickets` 拆分生成。

- 2026-12-17 完成验收。先观察地址推导、代理匹配与响应头、Nginx 配置以及页面行为测试失败，再逐项实现。运行 `bun run test apps/web/tests/runtime-config.test.ts apps/web/tests/api-proxy.test.ts apps/server/tests/mcp.test.ts` 退出 0，3 个文件共 27 项通过。Nginx 采用静态配置契约验证。
- 在 `API_URL` 留空的 Next.js 开发服务上设置 `E2E_WEB_URL=http://127.0.0.1:34251`，运行 `bun x playwright test -c apps/web/tests mcp-settings.spec.ts --workers=1 --output=test-results/mcp-settings --reporter=list` 退出 0，7 项通过。浏览器组件测试仅替换 RPC 响应，覆盖两类管理员、分享访问者、五种状态、目录选择、有效期、剪贴板和确认撤销。另实测明暗主题、390 像素窄屏及 Tab 焦点。
- 另用真实 Hono 应用、PostgreSQL 临时管理员、内存队列与存储联调，浏览器签发只读、全文件空间、永不过期的凭据。两个入口的 OPTIONS 均返回 204，官方 MCP 客户端均通过初始化、ping、listTools。页面撤销后两端均返回 401，响应带 `X-Accel-Buffering: no` 和 `Cache-Control: no-store, no-transform`。测试记录已清理。环境策略拒绝另启生产 Web 进程，联调使用开发服务。
- `bun run lint`、`bun run check-types`（7/7）、`bun run build`（6/6，Next.js 产物含 `/settings/mcp` 与 Proxy）、`bun run docs:links` 均退出 0。默认开发库首次 `bun run test` 退出 1，3 个解压测试收到额外 ai.index 任务，1 个工作树测试超过 30 秒。独立空库 `bun run db:migrate` 和 `bun run test --testTimeout=90000` 均退出 0，67 个文件共 767 项通过，测试库已清理。
- `bun run tracker:check --dir mcp-server` 退出 0，扫描 1 个功能目录、7 个文件。
- 提交后复查补测慢响应的目录选择。根目录及子目录加载期间禁用确认，收到对应目录的展示名后才能选择。复跑页面测试 7/7、地址与代理单测 20/20、类型 7/7、构建 6/6，均退出 0。lint 退出 0，3 条已有警告及 1 条已有提示均在本单改动之外。
- 2026-12-18：统一「文件夹」文案，补充未知状态回退、默认 30 天、永不过期及签发失败提示断言。独立 Next.js 开发服务执行 `bun x playwright test -c apps/web/tests mcp-settings.spec.ts --workers=1 --reporter=list` 退出 0，10/10 通过。
