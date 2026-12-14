# 01: 对象深模块与对象读取路径收口

**What to build:** 新增对象深模块，统一对象放置定位、子树遍历（带路径的条目与仅节点标识两种形态）、对象内容读取与写入、流式哈希、缩略图路径与生成、以及同步执行时的目标对象放置登记。文件数据面与 WebDAV 的文件读取、删除与清理等子树标识消费者、缩略图后台任务都改由它提供能力；删除后台执行器、文件数据面与 API 包中重复的放置和遍历辅助，以及 API 包中无外部引用的放置辅助。现有下载、WebDAV、缩略图与删除行为保持不变。

**Blocked by:** None (can start immediately)

Status: resolved

- [x] 对象模块以工厂加普通依赖对象构造，至少依赖数据库与存储，可注入时钟；不依赖请求上下文、Web 框架、队列框架或 Redis 客户端。
- [x] 对象放置定位、子树遍历的两种形态、对象内容读取与写入、流式哈希、缩略图路径与生成、同步目标对象放置登记只在对象模块中实现。
- [x] 文件数据面与 WebDAV 的文件读取改走对象模块，Range、ETag 与内容行为不变。
- [x] 删除与清理等需要节点标识列表的调用方改走对象模块的仅节点标识遍历；已删除节点不进入结果。
- [x] 缩略图后台任务改走对象模块；图片类型判断、跳过 SVG 与已删除节点、缩略图路径与现状一致。
- [x] 后台执行器、文件数据面与 API 包中重复的放置与子树辅助已删除；只读窗口、配额、连接查询、通用节点查询与文件空间提交路径保持不变。
- [x] 新增模块级用例覆盖对象放置缺失、已删除节点、两种遍历、对象读写、流式哈希、缩略图跳过与读取失败；现有下载、WebDAV、删除与缩略图相关测试保持通过。
- [x] 模块测试直接构造工厂，使用真实数据库与内存存储端口，不启动 Web 框架、队列进程或 Redis。

## Comments

- 2026-12-15 实现子智能体 impl-01（ticket 分支 `ticket/01-object-module`，基于 `6c64bfa`；已按实现契约 §2/§7 的收口裁定对齐遍历、判定顺序与导出）。

### 交付

- 对象深模块：`packages/api/src/objects/`（`index.ts` 工厂与类型、`errors.ts` 稳定错误码、`placement.ts` 放置定位与文件解析、`content.ts` 读取/写入/流式哈希、`subtree.ts` 唯一子树遍历、`thumbnail.ts` 资格/路径/生成、`sync-placement.ts` 目标放置登记），顶层转发文件 `packages/api/src/objects.ts`；对外导出 `@cloudstorage/api/objects` 按契约提供 `createObjectModule`、`ObjectError`/`isObjectError`、`collectSubtreeNodeIds`、`isThumbnailEligible`。
  - 放置：`findActivePlacement`/`resolveFile`/`statFile`/`readObject`/`statObjectByKey`/`readObjectByKey`/`writeObject`/`hashStream`；`resolveFile` 顺序为缺失 → `node_not_found`、软删 → `node_deleted`、非文件 → `not_a_file`、无活跃放置 → `placement_missing`；适配器异常分别包装为 `object_read_failed`/`object_write_failed`。
  - 遍历：`collectPathEntries`/`collectNodeIds` 与独立 `collectSubtreeNodeIds(db, rootIds, { includeDeleted })` 共用同一走查实现；默认只收活跃节点且不下钻已删子节点；`includeDeleted: true` 含已删根/子节点并继续下钻；路径形态根文件 → `name`、根文件夹 → `<rootName>/...` 且不产出根自身；路径形态沿用旧打包的 20_000 条目上限。
  - 缩略图：资格为非 SVG 图片 MIME；`thumbnailPath` 每次动态读取 `storage.rootDir`；`generateThumbnail` 跳过 `node_missing/deleted/not_file/not_image/svg/placement_missing`，生成参数与路径保持 `320 inside webp(78)`、`<rootDir>/.thumbnails/<nodeId>.webp`，临时文件失败清理；源对象读取失败为 `object_read_failed`。
  - 同步目标放置：`ensureTargetPlacement` 幂等登记，已有活跃放置（即使 objectKey 不同）返回 `existing` 不更新；时间戳使用注入时钟。
- 迁移：
  - `apps/server/src/data-plane.ts`：删除 `filePlacement`/`collectFilesUnder`；`streamNodeContent`（同时服务 WebDAV）改走 `statFile`/`readObject`，Range/ETag/304/416/响应头不变；缩略图路由用对象模块 `thumbnailPath`；`buildZipStream` 保留至工单 02，子树与对象读取改走对象模块并沿用现有静默跳过语义；`ObjectError` 按既有状态码与文案映射（含分享路由），`streamNodeContent` 继续导出。
  - `apps/server/src/worker.ts`：删除 `placementFor`/`ensureTargetPlacement`/`hashStream`/`collectFiles` 与 `runThumbnail` 导出；`runZipTask`/`runExtractTask`/`runSyncTask` 保留导出与现有行为，定位/读取/写入/哈希/目标放置/子树改走对象模块；`thumbnail.generate` 分发直接调用对象模块 `generateThumbnail`；`runTrashCleanup` 继续导出。
  - `packages/api/src/file-space.ts`：删除本地 `collectSubtreeIds`/`isThumbnailEligible`，softDelete 走默认活跃遍历，restoreFromTrash/purge 走 `includeDeleted: true`，行为与现状一致；提交路径、连接查询、只读窗口与缩略图入队逻辑原位保留。
  - `packages/api/src/lib/nodes.ts` 删除 `collectSubtreeIds`（其余节点/配额/连接查询保留）；`packages/api/src/lib/objects.ts` 删除 `activePlacementForNode`/`placementsForNodes`/`listActiveFileNodes`（连接与只读窗口保留）。
  - 依赖：`packages/api/package.json` 加入 `archiver`、`sharp`、`unzipper` 与 `@types/archiver`、`@types/unzipper`（版本沿用 server 现有声明），`bun install` 更新 `bun.lock`；server 侧声明按契约留到 06。
- 测试：新增 `apps/server/tests/objects-module.test.ts`（20 用例，真实 PostgreSQL + `helpers/memory-ports.ts` 内存存储 + 测试临时目录，不启动 Hono/Redis/队列），覆盖放置缺失、已删除节点顺序（含已删文件夹仍为 `node_deleted`）、两种遍历（活跃/含已删、嵌套已删、不下钻已删子节点）、读写与 Range、按对象键读写、流式哈希已知向量、写入并返回哈希、读写失败包装、缩略图跳过/生成/失败清理/动态根、目标放置幂等与注入时钟；每用例自建并清理节点、放置、连接与临时目录。

### 证据

- `bun install` → 退出码 0（`Saved lockfile`，新增依赖安装完成）。
- `bunx tsc -b packages/api` → 退出码 0。
- `cd apps/server && bunx tsc --noEmit` → 退出码 0。
- `bunx biome check`（改动的 15 个文件/目录）→ 退出码 0，`Checked 15 files ... No fixes applied`（本机 Biome 写文件被沙箱拒绝，按只读报告手工对齐格式后只读复检通过）。
- `bun run test -- apps/server/tests/objects-module.test.ts` → 退出码 0，`20 passed`。
- 既有受影响测试（真实 PostgreSQL + 内存端口）：
  - `error-status` 21、`file-space` 11、`files-trash-routers` 4、`webdav-worker` 7、`storage-seam` 5、`shared-child-lookup` 10、`webdav-protocol` 18、`webdav-protocol-write`、`webdav-destination-validation` → 9 文件 98 用例全部通过，退出码 0。
  - 上传与其余服务端测试（`upload-cleanup`/`upload-drain`/`upload-finalize`/`upload-part-route`/`upload-part`/`upload-task-module`/`uploads-overwrite`/`webdav-lock-*`/`webdav-prefix`/`share-access`/`root-env-storage`/`auth-cors-cookie`/`core-rules`）→ 15 文件 165 用例全部通过，退出码 0。
  - `objects-module`/`cli-installer`/`otp-flows`/`pm2-ecosystem`/`storage-s3` → 5 文件 50 用例全部通过，退出码 0。
  - 即 `apps/server/tests` 全部 29 个测试文件共 313 用例通过；未启动 Hono 之外的 Web 进程、BullMQ 或真实 Redis。
- `bun run tracker:check --dir task-and-object-deep-modules` → 退出码 0（见提交前复核）。
- 未运行 `turbo`/`bun run verify`/`build`、E2E 与冒烟：按契约在集成工作区与 06 收齐；本工单证据以模块测试、受影响服务端测试、类型检查与只读 lint 为准。

### 偏离与已知限制

- 按工单 01 范围，`packZip` 统一打包与删除 data-plane `buildZipStream` 留给工单 02：本工单保留 `buildZipStream`，但放置/子树/对象读取已全部改走对象模块，静默跳过语义保持至 02；`archiver`/`unzipper` 已提前加入 `packages/api` 依赖供 02/04 使用，当前 worker 仍从 server 侧依赖使用旧 `ZipArchive`/`unzipper`，直到 03/04 重写。
- `runZipTask`/`runExtractTask`/`runSyncTask` 按 01 范围保留导出与现有行为（03–05 才重写并删除）；`runThumbnail` 导出已按契约移除。`runSyncTask` 的迁移未新增直接执行用例（现有测试集无同步执行任务级用例），实现逐段对照旧逻辑改写，类型检查通过，05 将由同步模块用例覆盖。
- `writeObject` 返回实际写入字节数与流式 SHA-256：ZIP 结果与原实现相同（旧实现用 stat 大小 + sha256File），解压条目改用实际写入大小/哈希（旧实现用 ZIP 条目声明大小与流式 meter；正常输入一致）。
- 统一遍历去掉了旧 `collectFiles`/`collectFilesUnder` 每个父目录级的 20_000 截断循环，改为路径形态整体上限 20_000 条、节点标识形态不设上限（删除/恢复/清理必须完整）；深度保护保留 1000 层。`collectPathEntries` 对重复根节点去重（旧 worker 在重复 `nodeIds` 输入下可能重复打包，属异常输入）。
- 未修改 `implementation-contract.md`、`biome.json`、`.gitignore`。
