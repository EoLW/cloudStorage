# WebDAV 协议收口为框架无关深模块，锁经端口访问 Redis

WebDAV 的路径解析、锁编排、XML 拼装、写后补偿与错误映射都嵌在 `apps/server/src/webdav.ts` 的一个 Hono 闭包里，单测必须组装 Hono、数据库与凭据；同一错误在 WebDAV、数据面与上传数据面各有一份映射，状态码与响应体互不一致。决定把协议语义收进 `packages/api/src/webdav/`，输入输出用标准 Fetch `Request`/`Response`，通过端口取得 FileSpace、锁存储、审计与身份上下文；认证仍留在 server 适配层，锁继续存 Redis（ADR-0005），但以窄的 `LockStore` 端口注入，续期与比较-删除要求原子执行。

## Considered Options

- **只在 `apps/server` 内拆分文件**：模块仍依赖 Hono 与 ioredis，测试仍需完整基础设施，别的适配器也无法复用。已放弃。
- **锁迁到数据库与上传租约统一**：上传租约要求可查询、可接管；WebDAV 锁面向单个资源、生命周期短，Redis 不可用时可明确拒绝写入。两者需求不同，留在 Redis（ADR-0014 的后果段已区分）。已放弃。
- **自定义请求/响应结构**：省掉一层转换，但等于重新实现 HTTP 方法与头语义，Range、If、Lock-Token 都要再映射一遍。已放弃。

## Consequences

- 协议行为冻结，只修三处可复现缺陷：COPY/MOVE 检查目标路径的锁、锁键与节点匹配统一规范化、`Destination` 校验来源与路径越界。
- 共享、Depth、锁请求体、`If` 语法解析与 PROPPATCH 不在本次范围，各自另立议题。
- 锁键规范化方式改变后，旧键上的在途锁不会匹配，靠既有 TTL（最长 1 小时）自然过期，不做双键兼容。
- 后续把错误状态码表与 data-plane 合并时，会顺带修正两处口径：未知错误统一 500、`GONE` 统一 410。
