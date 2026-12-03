# WebDAV 使用 Class 2 与 Redis 锁

WebDAV 需要兼容 Finder、Windows 资源管理器及多客户端写入场景，因此实现 RFC 4918 Class 2 的 `LOCK`/`UNLOCK`，锁状态保存在 Redis 并设置租约超时。相比无锁 Class 1，这增加了锁生命周期和过期恢复逻辑，但能减少并发覆盖。

## Consequences

- 每个写操作仍需数据库权限检查，WebDAV 协议锁不能替代管理员授权。
- Redis 不可用时必须明确拒绝需要锁的操作，而不是静默退化成无锁写入。
