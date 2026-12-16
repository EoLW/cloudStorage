# 后台任务拆为归档与同步两个深模块，对象读取与打包收口为共享模块

**归档任务**与**同步任务**的控制面在 `packages/api/src/routers/archives.ts`、`storage.ts`，执行面在 `apps/server/src/worker.ts`；对象定位、子树收集、ZIP 打包、缩略图路径与流式哈希又在 worker、data-plane 与 `packages/api` 之间各写一遍，控制面与执行面各自判断状态。决定拆出两个框架无关的任务深模块（归档 zip/extract、同步），共同依赖一个对象深模块（对象定位与读写、子树遍历、ZIP 打包、缩略图路径、流式哈希、同步目标**对象放置**）；控制面与执行面只调同一模块，`worker.ts`、`data-plane.ts` 与 router 退化为协议适配器。任务模块自己通过队列端口入队并拥有状态迁移，队列、数据库 schema 与 HTTP/oRPC 响应契约保持不动。

## Considered Options

- **一个 TaskModule 同时管理归档与同步**：两类任务的表结构、路由、条目语义都不同，合在一起会变成按 `type` 分支的大模块；原型里的 `TaskWorld` 只是把两个状态机摆在同一页的演示方便。已放弃。
- **只在 worker 与 data-plane 抽公共 helper**：能消除部分重复，但控制面与执行面仍有两套状态判断，取消、暂停、重试的边界还各写一遍；对象打包也仍是两份实现。已放弃。
- **对象模块放进 `packages/storage`**：对象定位依赖节点与对象放置的数据库规则，而该包只承载字节存储适配器；放 `packages/api` 才能与 uploads、webdav 同层被 router 复用。已放弃。
- **把 `FileSpace.commitFile` 也迁进对象模块**：它会带走节点命名冲突、审计、缩略图入队与提交事务，把已完成的上传与 WebDAV 重新拉开。已放弃，留在范围外。

## Consequences

- 状态合法迁移归任务模块：只有非终态可取消；只有排队或执行中的同步任务可暂停；只有已暂停可恢复；只有失败或已取消的归档任务可重试；只有失败的同步任务可重试失败项。状态写入使用条件更新或事务，确保收尾不会把已取消或已暂停的任务覆盖成已完成。这是相对当前宽松 router 的行为变更。
- 取消与暂停只在条目边界生效；中断进行中的对象流不在本次范围。
- 任务内的业务失败记录为任务 `failed` 并正常返回，BullMQ 不自动重试；只有基础设施异常抛出，交给 BullMQ 现有重试策略。
- 同步聚合计数由条目状态重算后写回现有列；重试只把失败条目重置为待处理并重算。冲突不算失败，任务以 `completed` 带冲突数收尾。
- 对象模块是 ZIP 打包的唯一实现，公开接口接受根条目、`shouldContinue`、`onProgress`、`onSkipped` 回调，不读取任务表，输出 Node Readable；任务模块为每条目注入数据库状态检查，数据面注入自己的策略。已删除或无活跃放置的条目跳过并回调，读取或流式传输失败中止并报错；数据面不再静默跳过读取错误。ZIP 的可观察条目命名保持现有两处行为。
- 对象模块吸收 worker 的 `placementFor`、data-plane 的 `filePlacement`、`lib/objects.ts` 中无外部引用的放置辅助函数、两处打包用子树收集，以及 `lib/nodes.collectSubtreeIds`（改为同一遍历的 ID 形态）；同时拥有缩略图路径与生成、流式哈希、对象内容读写与同步目标放置登记。`lib/nodes` 的通用节点查询与 `lib/objects.ts` 的连接、只读窗口、配额函数保留给后续候选 #04；解压的 zip-slip 校验、条目与压缩比限制及解压编排留在归档任务模块。
- 模块不抛 `ORPCError`、Hono 或 BullMQ 错误，只抛稳定领域错误码；写命令返回更新后的任务记录，适配器负责序列化与映射。模块以工厂加普通 deps 构造（任务模块含 `db/storage/queue/now`，对象模块至少 `db/storage`），不依赖 `ApiContext`、Hono、BullMQ 或 ioredis 类型。
- 新模块位于 `packages/api/src/archives/`、`sync/`、`objects/`，各配顶层转发文件以 `@cloudstorage/api/<name>` 引用；`lib/objects.ts` 保留原名。`FileSpace.commitFile` 仍是上传、WebDAV 与复制路径创建节点和对象放置的唯一提交路径。
- 模块级测试直接构造工厂，使用真实 PostgreSQL 与内存存储、队列端口，不启动 Hono、BullMQ 或 Redis；现有 worker 测试改为模块调用或只测适配器，`05-archive` E2E 与 smoke 保持通过；不保留 `runZipTask` 等旧导出做兼容转发。
