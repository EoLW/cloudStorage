# 02: 移除 `BETTER_AUTH_URL` 与直连认证路由，支持自适应 CORS 与 `COOKIE_SECURE`

**What to build:** 彻底移除 `BETTER_AUTH_URL` 环境变量与冗余的直连认证 HTTP 路由，所有浏览器认证严格经由 oRPC 控制面承载。后端 `CORS_ORIGIN` 默认（或设为 `*`）通过动态回显请求 `Origin` 允许任意 IP 或域名直接携带凭据访问，自定义时支持逗号分隔多 Origin 白名单约束；新增 `COOKIE_SECURE`（默认 `auto`）按实际请求协议或反向代理协议头自动切换会话 Cookie 的 `Secure` 属性，兼顾纯 HTTP/IP 访问与 HTTPS 反向代理部署。

**Blocked by:** 01: 单一根目录 `.env`、动态 `STORAGE_ROOT` 与环境 Schema 收敛

**Status:** ready-for-agent

- [ ] `BETTER_AUTH_URL` 从环境 Schema、服务端配置与构建管线中移除；直接请求旧认证路径返回 404，登录、登出、会话查询与改密等认证流程继续通过 oRPC 正常工作。
- [ ] `CORS_ORIGIN` 未配置或设为 `*` 时，携带任意 `Origin` 的跨来源请求均返回对应 `Origin` 回显与 `Access-Control-Allow-Credentials: true`，且认证请求不被可信来源校验拦截。
- [ ] `CORS_ORIGIN` 配置为逗号分隔的多个 Origin 时，仅白名单内的来源被放行，名单外来源被拒绝。
- [ ] `COOKIE_SECURE` 为 `auto` 时，纯 HTTP 请求签发的会话 Cookie 不带 `Secure`，HTTPS 或携带 `X-Forwarded-Proto: https` 的请求自动附加 `Secure`；显式设为 `true` 或 `false` 时按配置强制生效。
- [ ] 应用级 HTTP 测试覆盖上述 CORS、Cookie 安全标志与直连认证路由移除场景，全仓类型检查与测试通过。
