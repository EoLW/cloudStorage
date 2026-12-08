# 07: PM2 进程编排配置与生产部署文档

**What to build:** 在仓库根目录提供开箱即用的 PM2 进程编排配置，统一管理 Web、API 与后台 Worker 三个单节点 `fork` 进程及日志目录；同步补充面向服务器维护的生产部署文档，涵盖首次 **安装**、生产构建、PM2 常用启停/重载/日志运维命令，以及生产环境通过 Nginx 将 `/api` 与 `/webdav` 直通后端服务的推荐配置。

**Blocked by:** 05: 运行时 `API_URL`、`/api` 同源转发与 WebDAV 地址自适应, 06: 交互式数据库/Redis 安装流程、注释化根 `.env` 模板与只读 `install.lock`

**Status:** ready-for-agent

- [ ] 根目录内置 PM2 配置文件，定义 `cloudstorage-web`（默认端口 `WEB_PORT=3001`）、`cloudstorage-server`（默认端口 `PORT=3000`）与 `cloudstorage-worker` 三个 `fork` 单实例进程及 `logs/` 日志输出。
- [ ] 版本控制忽略规则包含 `install.lock` 与 PM2 运行日志目录 `logs/`。
- [ ] 生产部署文档完整覆盖前置依赖、首次 **安装**、构建、PM2 启动/重载/自启/排查以及 Nginx 反向代理 `/api`（去前缀直通后端）与 `/webdav` 的推荐示例。
- [ ] 全仓生产构建通过，并基于构建产物与 PM2 配置完成三进程真实启动与健康检查冒烟验证。
