# 05: 运行时 `API_URL`、`/api` 同源转发与 WebDAV 地址自适应

**What to build:** 前端彻底移除编译期注入的 `NEXT_PUBLIC_SERVER_URL`，改为服务端每次请求按运行环境读取 `API_URL` 并注入客户端。当 `API_URL` 未配置时，浏览器默认以当前访问源加 `/api` 作为后端根地址访问 oRPC 控制面、文件数据面（上传、下载、预览、缩略图、分享）及展示 WebDAV 连接地址；Next.js 内置 `/api/*` 兜底转发至可配置的 `API_INTERNAL_URL`（默认指向本机后端端口），实现改完 `.env` 只需重启进程而无需重新构建前端。

**Blocked by:** 01: 单一根目录 `.env`、动态 `STORAGE_ROOT` 与环境 Schema 收敛, 02: 移除 `BETTER_AUTH_URL` 与直连认证路由，支持自适应 CORS 与 `COOKIE_SECURE`

**Status:** ready-for-agent

- [ ] 前端不再使用 `NEXT_PUBLIC_SERVER_URL`；修改根目录 `.env` 中的 `API_URL` 后重启 Web 服务即可生效，无需重新执行前端构建。
- [ ] 未配置 `API_URL` 时，前端自动使用 `<当前访问源>/api` 发起控制面与数据面请求，并在设置页展示对应的 WebDAV 端点地址。
- [ ] 不经过外部反向代理直接访问 Web 端口时，Next.js 内置 `/api/*` 兜底转发将请求代理至 `API_INTERNAL_URL`（默认本机后端端口），登录、文件管理、上传下载与预览均可正常使用。
- [ ] 配置自定义 `API_URL` 后，前端控制面、数据面与 WebDAV 展示地址均按自定义根地址生效。
- [ ] 端到端测试在未配置 `API_URL` 的默认 `/api` 路径下验证登录、文件操作与 WebDAV 展示流程通过。
