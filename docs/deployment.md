# 生产环境部署指南

私人云盘（cloudstorage）采用单节点多进程架构，不使用 Docker 与多实例集群。Web、API 与后台 Worker 作为三个独立的 Node.js 进程运行在同一台主机上，由 PM2 统一守护与记录日志。

## 架构概览

| PM2 进程名            | 入口文件                              | 默认端口                  | 职责                                                                                                                     |
| --------------------- | ------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `cloudstorage-web`    | `apps/web/scripts/run-next.mjs start` | `WEB_PORT`（默认 `3001`） | Next.js 管理中心、公开分享页、内置 `/api/*` 兜底转发                                                                     |
| `cloudstorage-server` | `apps/server/dist/index.mjs`          | `PORT`（默认 `3000`）     | Hono HTTP 服务：`/rpc/*`、`/data/*`、`/webdav/*`、`/mcp`、`/health`、`/api-reference`                                    |
| `cloudstorage-worker` | `apps/server/dist/worker.mjs`         | 无监听端口                | BullMQ 双队列后台任务：主队列（邮件验证码、缩略图、ZIP 打包/解压、同步任务、清理）与独立低并发 AI 队列 `cloudstorage-ai` |

> 三个进程均为单实例 `fork` 模式（`instances: 1`）。本地 **存储连接** 读写的是**服务端所在主机**的磁盘（默认 `<项目根目录>/storage` 或服务端 `.env` 中的 `STORAGE_ROOT`，而非访问云盘的客户端电脑本地磁盘），因此不进行多节点横向扩展或 PM2 `cluster` 多实例部署。

## 前置环境

- **Bun**：`1.4.5`（最低 `>= 1.3`，用于依赖安装、构建与运维命令）
- **Node.js**：推荐 `>= 22 LTS`（`>= 22.18`）
  - 说明：`bun run setup -- install` 环境检查下限为 Node.js `>= 20`，但生产运行依赖 `varlock`（要求 `>= 22.3.0`）以及 `worker.mjs` 中的 `import.meta.main`（需 Node.js `>= 22.18`），因此生产节点请使用 Node.js `22 LTS` 及以上版本。
- **PostgreSQL**：已启动且具备可连接的数据库（默认库名 `cloudstorage`），且数据库主机必须已安装 **`pgvector >= 0.7.0`**（`vector` 扩展）与 **`pg_trgm`** 扩展（对齐 [ADR-0012](./adr/0012-single-node-deployment-for-v1.md) 补充要求与 [ADR-0019](./adr/0019-ai-rag-in-postgres-and-isolated-queue.md)）。
  - Ubuntu / Debian（以 PostgreSQL 16 为例）：`sudo apt install postgresql-16-pgvector postgresql-contrib`
  - 升级既有库内旧版扩展：`ALTER EXTENSION vector UPDATE;`
  - 未启用 AI 功能时保持零外发请求与零常驻向量索引内存。扩展核验、模型配置和索引重建见 [AI 私有文档问答部署指南](./ai-rag.md)。
- **Redis** 生产环境必须使用独立实例，配置 `maxmemory-policy noeviction`。BullMQ 队列与执行锁、限流状态和 WebDAV 锁保存在 Redis，上传租约保存在 PostgreSQL。
- **PM2**：需运维人员预先全局安装（`install` 命令不会自动安装 PM2）

```bash
npm install -g pm2
```

### Redis 内存策略

使用允许淘汰键的策略时，内存不足可能导致队列数据丢失或锁提前失效。不要与允许淘汰的缓存共用实例。
安装器和 `bun run doctor` 在 `PING` 成功后只读查询 `INFO memory`，检查 `maxmemory_policy`。
其他策略或策略未知只触发警告。若托管服务限制了查询权限，请在服务控制台确认策略。

1. 自管实例需要立即调整时，在已连接到目标实例的 Redis 客户端执行 `CONFIG SET maxmemory-policy noeviction`。安装器和自检均不会执行此命令。
2. 为使重启后仍生效，在 `redis.conf` 写入 `maxmemory-policy noeviction`。若单独使用 Docker Compose 管理 Redis，可在 `redis-server` 启动参数中加入 `--maxmemory-policy noeviction`。重启后再次运行 `bun run doctor` 确认。
3. 监控 `INFO memory` 中的 `used_memory`、`maxmemory` 及实例可用内存，并对 `INFO stats` 中 `evicted_keys` 的增长告警。`noeviction` 下达到内存上限时，需要分配内存的写入会失败，应提前扩容或清理无用数据。

## 首次安装与生产构建

全新拉取源码后，按以下顺序完成依赖安装、**安装**向导、健康巡检与全仓构建。

### 1. 安装工作区依赖

由于 CLI 入口直接导入工作区与第三方包，全新克隆仓库尚未存在 `node_modules` 时，必须先执行一次 `bun install`：

```bash
bun install
```

### 2. 执行一次性安装

```bash
bun run setup -- install
# 若已提前执行 bun install，可跳过重复安装：
bun run setup -- install --skip-install
```

Linux/macOS 与 Windows 也分别提供等效入口 `./cli.sh install` 与 `.\cli.ps1 install`。

`install` 命令执行流程如下：

1. **锁文件门禁**：检查项目根目录是否存在 `install.lock`。若已存在则直接拒绝重跑，不提供 `--force` 覆盖参数；版本升级请改用 `bun run setup -- migrate`。
2. **运行时检查与依赖确认**：校验 Node.js 与 Bun 版本；未传 `--skip-install` 时执行 `bun install`。
3. **采集并探测连接**：
   - **交互模式**（TTY 且未传 `--yes`）：依次采集 PostgreSQL（主机、端口、数据库名、用户名、掩码密码）与 Redis（主机、端口、可选掩码密码，留空表示无密码），自动对凭据中的特殊字符（如 `@`、`:`、`#`、`%`）进行 URL 编码。写入配置前立即执行真实连通性探测，失败时支持原地重试。
   - **非交互模式**（传入 `--yes` 或处于 CI / 非 TTY 环境）：跳过提问，沿用已有环境变量或默认本地连接串（PostgreSQL 默认角色 `postgres` / 密码 `postgres`，Redis 默认 `127.0.0.1:6379` 无密码）。
4. **生成根目录 `.env` 与类型**：自动生成 48 字节随机安全密钥（`BETTER_AUTH_SECRET` 与 `STORAGE_ENCRYPTION_KEY`），写出注释化的根目录 `.env`，并执行 `bun run env:generate`。
5. **准备存储与数据库**：创建本地默认 **存储连接** 根目录（默认 `<项目根目录>/storage`），执行 Drizzle 数据库迁移。
6. **初始化实例数据**：交互采集或使用默认值创建 **创始人管理员**（首次登录强制修改密码）以及默认本地 **存储连接**。
7. **生成只读锁文件**：仅在上述步骤全部成功后，在根目录写入 `install.lock` 并设为只读权限（`0444`）。中途任一步骤失败均不会生成 `install.lock`。

> 非交互默认 **创始人管理员** 凭据（仅在 `--yes` 或非 TTY 且数据库尚无管理员时生效）：用户名 `endmyworld`、初始密码 `12345678`、邮箱 `cyx.emw@qq.com`。

### 3. 巡检与全仓构建

```bash
# 安装完成后执行实例健康巡检（install.lock 不阻断 doctor）
bun run setup -- doctor

# 构建 Web 与 Server 生产产物（apps/server/dist/*.mjs 与 apps/web/.next）
bun run build
```

## 根目录 `.env` 配置与热重载

全仓（Web、API、Worker、数据库迁移与运维 CLI）统一只读取项目根目录 `.env`。`install` 生成的模板中仅 4 个必填项保持启用，其余 8 个可选项以 `# KEY=default` 附说明的形式注释存放，按需取消注释覆盖即可。

### 环境变量清单

| 变量名                   | 默认值 / 状态                                         | 说明                                                                                                            |
| ------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`           | 必填（已启用）                                        | PostgreSQL 连接串                                                                                               |
| `REDIS_URL`              | 必填（已启用）                                        | Redis 连接串                                                                                                    |
| `BETTER_AUTH_SECRET`     | 必填（自动生成 48 字节）                              | Better Auth 会话签名密钥（至少 32 位）                                                                          |
| `STORAGE_ENCRYPTION_KEY` | 必填（自动生成 48 字节）                              | **存储连接** 与 SMTP 凭据加密密钥（至少 32 位）                                                                 |
| `NODE_ENV`               | `# NODE_ENV=development`                              | 运行环境（`development` / `production` / `test`）；PM2 配置固定注入 `production`                                |
| `STORAGE_ROOT`           | `# STORAGE_ROOT=""`                                   | 本地存储根目录；留空或未设置时运行时动态解析为 `<项目根目录>/storage`                                           |
| `CORS_ORIGIN`            | `# CORS_ORIGIN="*"`                                   | 跨域允许来源；留空或 `*` 时动态回显请求 `Origin` 并保持 `credentials: true`；多个白名单来源以英文逗号分隔       |
| `COOKIE_SECURE`          | `# COOKIE_SECURE=auto`                                | 会话 Cookie `Secure` 策略：`auto`（按请求协议或 `X-Forwarded-Proto` 自动判定）、`true`（强制）、`false`（禁用） |
| `API_URL`                | `# API_URL=""`                                        | 前端公网 API 根地址；留空时客户端自动使用 `window.location.origin + "/api"`                                     |
| `API_INTERNAL_URL`       | `# API_INTERNAL_URL="http://127.0.0.1:${PORT:-3000}"` | Next.js `/api/*` 兜底代理与服务端请求后端的内部地址                                                             |
| `PORT`                   | `# PORT=3000`                                         | Hono API（`cloudstorage-server`）监听端口                                                                       |
| `WEB_PORT`               | `# WEB_PORT=3001`                                     | Next.js Web（`cloudstorage-web`）监听端口                                                                       |

### 修改 `.env` 后无需重新构建

`ecosystem.config.cjs` 仅注入 `NODE_ENV: "production"`，不会硬编码覆盖 `.env` 中的端口或地址变量。Web 端每次请求都会在服务端动态读取 `API_URL`（不依赖构建期环境变量），API 与 Worker 在启动时读取根目录 `.env`。

因此，修改 `API_URL`、`API_INTERNAL_URL`、`CORS_ORIGIN`、`COOKIE_SECURE`、`PORT`、`WEB_PORT` 或 `STORAGE_ROOT` 后，只需重启 PM2 进程即可生效，**无需重新执行 `bun run build`**：

```bash
pm2 restart ecosystem.config.cjs
```

> 若通过当前 Shell 预先导出了同名环境变量，它们会覆盖根目录 `.env`。修改端口或地址后建议使用 `pm2 restart ecosystem.config.cjs --update-env`，并确认启动 Shell 中未残留旧环境变量。

## 两种部署访问模式

### 模式 A：无域名 IP + 端口直连 / 端口未公开时的 SSH 转发（开箱即用）

适用于裸机快速验机或纯内网环境（例如 `http://192.168.1.50:3001`）：

1. 保持根目录 `.env` 中 `API_URL` 留空（注释状态）、`COOKIE_SECURE=auto`、`CORS_ORIGIN="*"`。
2. 开放端口或建立本地转发：
   - **若放行防火墙/安全组**：只需放行 **`3001`** 端口，**`3000` 端口可继续保持不公开**。
   - **若 `3000` 与 `3001` 均未公开（推荐临时验机）**：在本地电脑终端执行 SSH 本地端口转发（只需转发 `3001`）：

     ```bash
     ssh -N -L 3001:127.0.0.1:3001 <用户名>@<服务器IP>
     # 若本机 3001 被占用，可映射其他端口，例如 -L 13001:127.0.0.1:3001
     ```

     随后在本地电脑浏览器访问 `http://127.0.0.1:3001`（或 `http://127.0.0.1:13001`）。
3. 浏览器访问后，前端自动将 API 根地址推导为 `<当前访问源>/api`，WebDAV 和 MCP 地址分别为 `<当前访问源>/webdav` 和 `<当前访问源>/mcp`。所有控制面（`/api/rpc/*`）、数据面（`/api/data/*`）、WebDAV（`/webdav/*`，兼容 `/api/webdav/*`）和 MCP（`/mcp`，兼容 `/api/mcp`）均由 Next.js 内置兜底代理转发至 `API_INTERNAL_URL`（默认 `http://127.0.0.1:3000`）；对 `/api/*` 请求会自动剥离前缀并附加 `X-Forwarded-Prefix: /api`。
4. `COOKIE_SECURE=auto` 识别纯 HTTP 请求，不下发 `Secure` 属性，保证无 HTTPS 环境下登录态正常保持。

> 限制：模式下所有上传与下载流经 Next.js 代理层；Next.js 配置了 `proxyClientMaxBodySize: "256mb"`（默认分片 4 MiB、后端单分片上限 64 MiB，大文件上传通常不受影响，但大文件流式下载与实时 ZIP 打包会额外经过一层 Node.js 进程转发）。

### 模式 B：Nginx 反向代理（推荐生产环境）

对外公网或正式生产环境推荐保持 `3000` 和 `3001` 仅本机监听不公开，仅对外开放 `80` / `443` 端口，由 Nginx 终结 HTTPS（或暂时以纯 IP 走 `80` 端口 HTTP），并将 `/api/*`（去前缀）、`/webdav` 与 `/mcp` 直接转发给后端 Hono（`127.0.0.1:3000`），页面路由交给 Next.js（`127.0.0.1:3001`）：

1. **根目录 `.env` 推荐配置**：
   - `API_URL` 保持留空（同域走 `https://drive.example.com/api/*`，由 Nginx 拦截直通后端，不经 Next.js）；若使用独立 API 域名，则设为 `API_URL="https://api.example.com"`。
   - `CORS_ORIGIN="https://drive.example.com"`（公网环境建议收紧为实际访问来源白名单；若同时存在内网与公网域名，可用英文逗号分隔多个来源）。
   - `COOKIE_SECURE=auto`（需 Nginx 正确传递 `X-Forwarded-Proto $scheme`）或显式设为 `COOKIE_SECURE=true`（全链路仅允许 HTTPS 时使用）。
2. **HTTPS 证书**：本系统不自动签发或配置 TLS 证书，请由运维人员通过 Certbot、acme.sh 或已有证书文件配置。

## 推荐生产 Nginx 反向代理配置

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name drive.example.com;

    return 301 https://$host$request_uri;
}

server {
    # Nginx >= 1.25.1 建议改用 listen 443 ssl; 并单独配置 http2 on;
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name drive.example.com;

    # 请替换为实际签发的 TLS 证书路径
    ssl_certificate     /etc/letsencrypt/live/drive.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/drive.example.com/privkey.pem;

    # 1. API 控制面与数据面（剥离 /api 前缀直通 Hono，绕过 Next.js）
    # 注意 proxy_pass 末尾必须带 /，从而将 /api/rpc/... 转为 /rpc/...
    location /api/ {
        proxy_pass http://127.0.0.1:3000/;
        proxy_http_version 1.1;

        # 必须关闭缓冲，保障大文件分片上传、Range 媒体流与实时 ZIP 下载
        proxy_buffering off;
        proxy_request_buffering off;

        # 单分片最大 64 MiB，预留充足余量；若兼顾 /api/webdav PUT 可设为 0
        client_max_body_size 128m;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }

    # 2. WebDAV 入口（直通 Hono /webdav，不限单文件请求体大小）
    location ^~ /webdav {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        proxy_buffering off;
        proxy_request_buffering off;

        # WebDAV PUT 为整文件流式上传，禁止限制请求体大小
        client_max_body_size 0;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }

    # 3. MCP Streamable HTTP（保留 /mcp 路径、Authorization 和 MCP 协议头）
    location ^~ /mcp {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_request_buffering off;
        gzip off;
        proxy_set_header Accept-Encoding identity;
        # 为 1 MiB 文本的 JSON 转义和协议字段留出空间
        client_max_body_size 8m;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }

    # MCP 兼容入口单独剥离 /api，保持与 /mcp 相同的流式传输配置
    location = /api/mcp {
        proxy_pass http://127.0.0.1:3000/mcp;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_request_buffering off;
        gzip off;
        proxy_set_header Accept-Encoding identity;
        client_max_body_size 8m;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Prefix /api;
    }

    # 4. Web 前端页面与静态资源（Next.js）
    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
    }
}
```

配置好代理后，按 [MCP 配置与使用](./mcp.md) 签发凭据、连接客户端并验证访问范围。

### WebDAV 接入地址与 `Destination` 头说明

- 同源部署（`API_URL` 留空）下，管理中心 WebDAV 页面默认展示 **`https://drive.example.com/webdav`**（Windows 资源管理器为 `\\drive.example.com@SSL\webdav`），直接命中 Nginx `location ^~ /webdav` 直通后端 Hono（不限单文件请求体大小，且响应 `<D:href>` 与 `Destination` 路径天然一致）。
- 若未部署 Nginx 而直接访问 Next.js（`3001` 端口），Next.js 内置代理同样代理 `/webdav/*` 到后端 `/webdav/*`，页面展示的地址开箱即用。
- 若因历史客户端配置需要继续经由 `/api/webdav` 接入，后端已支持读取 `X-Forwarded-Prefix` 请求头（例如 `X-Forwarded-Prefix: /api`）自动为 `PROPFIND` / `LOCK` 的 `<D:href>` 补齐前缀并兼容解析 `Destination` 头；Nginx 侧需为 `location ^~ /api/webdav` 单独设置 `client_max_body_size 0` 与 `proxy_set_header X-Forwarded-Prefix /api;`。

### 上线后连通性验证

```bash
# 验证后端健康状态（需返回 HTTP 200 及 database/redis/storage/queue 全为 true）
curl -fsS https://drive.example.com/api/health

# 验证前端页面响应
curl -I https://drive.example.com/
```

## PM2 运维命令

所有 PM2 命令均在项目根目录执行，运行日志统一写入项目根目录下的 `logs/` 目录（已被 `.gitignore` 忽略）：

- `logs/cloudstorage-server-out.log` / `logs/cloudstorage-server-error.log`
- `logs/cloudstorage-worker-out.log` / `logs/cloudstorage-worker-error.log`
- `logs/cloudstorage-web-out.log` / `logs/cloudstorage-web-error.log`

```bash
# 启动全部 3 个生产进程
pm2 start ecosystem.config.cjs

# 查看进程状态与资源占用
pm2 status

# 实时查看全部日志（或指定单个进程，如 cloudstorage-worker）
pm2 logs
pm2 logs cloudstorage-worker --lines 100

# 重启全部进程（修改根目录 .env 后使用）
pm2 restart ecosystem.config.cjs
pm2 restart ecosystem.config.cjs --update-env

# 仅重启单个进程
pm2 restart cloudstorage-web

# reload（注意：在 fork 单实例模式下，PM2 对 reload 会退化为重启，建议直接使用 restart）
pm2 reload ecosystem.config.cjs

# 停止与移除进程
pm2 stop ecosystem.config.cjs
pm2 delete ecosystem.config.cjs

# 保存当前进程列表并配置系统开机自启（请按 pm2 startup 终端输出执行对应 sudo 命令）
pm2 save
pm2 startup
```

## 日常维护与故障排查

### 版本升级流程

`install.lock` 仅阻断重复执行 `install`，**不会阻断** `migrate`、`doctor` 与 `admin:password`：

```bash
git pull
bun install
bun run setup -- migrate
bun run build
pm2 restart ecosystem.config.cjs
```

### 重置管理员密码

```bash
bun run setup -- admin:password <username>
```

该命令会交互要求输入新密码（至少 8 位且拒绝常见弱密码）、强制设置首次登录改密标记、撤销该 **管理员** 全部活跃会话并写入 **审计日志**。

### 重新安装解锁

仅在确认需要重新执行首次 **安装** 时，手动解除 `install.lock` 只读属性并删除锁文件：

```bash
# Linux / macOS
chmod +w install.lock && rm install.lock
```

```powershell
# Windows PowerShell
attrib -R install.lock
del install.lock
```

### 常见故障排查

1. **运行健康巡检**：

   ```bash
   bun run setup -- doctor
   ```

   可一次性核查 Node.js/Bun 版本、PostgreSQL 连通性、**创始人管理员** 唯一性、默认 **存储连接**、数据库表数量、Redis 连通性与淘汰策略，以及本地存储目录权限。
2. **HTTPS 反代下登录成功但刷新立即掉线**：
   - 检查 Nginx 是否配置 `proxy_set_header X-Forwarded-Proto $scheme;`。当 `COOKIE_SECURE=auto` 时，后端依赖该请求头判断外层是否为 HTTPS；若缺失该头会误判为 HTTP。
   - 若通过纯 HTTP IP（如 `http://<IP>:3001`）访问，确认 `.env` 中没有误设 `COOKIE_SECURE=true`（纯 HTTP 浏览器会拒收 `Secure` Cookie）。
3. **WebDAV 目录为空或 `COPY` / `MOVE` 返回 `400 Destination 不在 WebDAV 根下`**：
   - 确认 Nginx 已配置 `location ^~ /webdav` 直通 `127.0.0.1:3000`，且客户端接入地址为 `https://<域名>/webdav`。
   - 若客户端仍挂载在 `/api/webdav` 且经由 Nginx 剥离前缀转发，确认 Nginx 已透传 `proxy_set_header X-Forwarded-Prefix /api;` 且未限制上传大小（`client_max_body_size 0`）。
4. **修改根目录 `.env` 后配置未生效**：
   - 确认已执行 `pm2 restart ecosystem.config.cjs`（或 `--update-env`）。
   - 检查启动 PM2 的 Shell 环境是否提前 `export` 了旧的 `PORT`、`WEB_PORT`、`API_URL` 等变量（进程环境变量优先级高于 `.env` 文件）。
5. **Worker 频繁重启或 Web 显示 `online` 但 `3001` 端口未监听**：
   - 检查当前运行 `pm2` 的 Node.js 版本（`node -v`），确认不低于 `22.18` / `22 LTS`。
   - 检查真实监听端口与日志，不要仅凭 `pm2 status` 显示 `online` 判断服务就绪：

     ```bash
     ss -tlnp | grep -E '3000|3001'
     pm2 logs --lines 50
     ```
   - 更新代码并重新构建后，建议彻底重建 PM2 进程以重置重启计数并加载最新产物：

     ```bash
     bun run build
     pm2 delete ecosystem.config.cjs && pm2 start ecosystem.config.cjs
     ```
