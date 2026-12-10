# 首版采用单节点部署

首版运行在单台部署主机上。Web、API 和 BullMQ Worker 可以分别作为 Node.js 进程运行，但共用一个部署节点。PostgreSQL 与 Redis 可以位于同一主机或外部主机，但本地 `storage/` 只属于当前主机，不承诺多节点共享本地目录、跨实例接管上传或高可用故障切换。Redis 仍用于后台任务、限流、WebDAV 锁和短期状态，但横向扩容不属于首版验收目标。

## Consequences

- 本地连接只能在运行服务的节点上使用。
- Web、API 与 Worker 必须保持进程隔离，避免后台同步、压缩或缩略图任务阻塞 HTTP。
- 上传租约存于数据库而非 Redis（见 ADR-0014）；WebDAV 锁与后台任务状态仍存 Redis。
- 生产部署需要由用户自行提供进程守护、HTTPS 反向代理和数据库/Redis 服务。
