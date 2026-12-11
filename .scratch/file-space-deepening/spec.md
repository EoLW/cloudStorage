# 文件空间写入与节点生命周期深化规格（FileSpace Deepening）

Status: resolved

## 1. 背景与目标

当前逻辑**文件空间**（`drive_nodes` + `object_placements` + `share_links`）的写操作与生命周期规则散落在 5 个入口（`filesRouter`、`uploadsRouter`、`trashRouter`、`webdav.ts`、`worker.ts`），依赖 `lib/nodes.ts`、`lib/objects.ts`、`lib/uploads.ts`、`lib/trash.ts` 中大量浅层 helper 手工拼装，已导致以下真实问题：

1. **语义漂移与数据隐患**：
   - `webdav.ts` 与 `lib/uploads.ts:softDeleteNode` 软删进入**回收站**时漏设 `originalParentId`，影响恢复归位。
   - `uploads.ts:create`（创建上传任务时）与 `webdav.ts:PUT`（`putObject` 之前）提前软删旧同名文件，上传取消或写入失败时旧文件已丢失，违背 **ADR-0010**。
   - `trash.ts:deleteForever` / `empty` 缺少同步期只读守卫（**ADR-0009**）。
2. **Seam 被绕过导致零单测**：
   - `context.storage.adapterFor` 已在 `services.ts` 注入但全仓 0 处调用，13 处绕过它直调 `lib/objects.ts:adapterForConnection`（且静默吞掉凭据解密异常）；缩略图删除直接硬编码 `node:fs`。
   - 所有文件空间写路径与事务状态机在 Vitest 中处于 0 覆盖状态。

**目标**：激活最小存储网关 seam（`context.storage`），将文件空间的全部写路径与节点生命周期收拢为单一深 module `FileSpace`，让 5 个入口退化为薄协议适配层，并用 Vitest 集成测试锁死核心不变量。

---

## 2. 已确认的设计决策

| 编号 | 决策项                   | 结论                                                                                                                                                                                                                                                         |
| ---- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Q1   | 存储网关 seam 联动       | 本轮顺带激活并扩展 `context.storage`（含 `adapterFor` 与 `removeThumbnail`），消除绕过注入与 `node:fs` 硬编码。                                                                                                                                              |
| Q2   | 模块职责范围             | 仅收拢**写操作与节点生命周期**；`files.list` / `search` / `recent` / `favorites` 等纯读查询保留在现有 router。                                                                                                                                               |
| Q3   | 覆盖同名文件软删时机     | 统一延后到**新物理对象写入成功后的最终提交事务**中原子执行（旧节点软删入回收站并补齐 `originalParentId` + 撤销其分享链接 + 写入新节点与 placement）。                                                                                                        |
| Q4   | 副作用归属               | **缩略图入队**收进 `FileSpace`（经注入的 `QueuePort`）；**审计日志**留在各协议入口根据返回的结构化结果记录。                                                                                                                                                 |
| Q5   | 测试表面                 | 针对 `FileSpace` 公开 interface 编写 Vitest 集成测试：**真实本地 PostgreSQL 测试库 + 内存 Storage/Queue adapter**。                                                                                                                                          |
| Q6   | 同步只读期间的回收站清理 | `purge` 默认受同步只读守卫拦截；Worker 定时任务 `cleanup.trash` 在同步只读期间静默跳过，待同步完成后再清理。                                                                                                                                                 |
| Q7   | 错误模型                 | 复用 `packages/api/src/lib/errors.ts`（`ORPCError` 标准错误码 `BAD_REQUEST` / `FORBIDDEN` / `NOT_FOUND` / `CONFLICT`），WebDAV 入口通过薄映射表转为 HTTP 状态码。                                                                                            |
| Q8   | 命名、落位与清理         | 命名为 `FileSpace`（工厂 `createFileSpace({ db, storage, queue, now })`），落位 `packages/api/src/file-space.ts`；彻底删除 `lib/uploads.ts` 的 `softDeleteNode`/`findSiblingByName` 与 `lib/trash.ts` 的 `purgeNodes`，仅保留纯读 helper 在 `lib/nodes.ts`。 |

---

## 3. 架构与接口设计

### 3.1 最小存储网关 Seam（`packages/api/src/context.ts` & `apps/server/src/services.ts`）

扩展 `StorageService`（保留 `rootDir` 供本地数据面/临时分片使用）：

- `adapterFor(connection: StorageConnectionRow): StorageAdapter` — 唯一获取适配器的入口；凭据解密失败必须显式抛错（不再静默返回空密钥）。
- `removeThumbnail(nodeId: string): Promise<void>` — 删除本地 `.thumbnails/<nodeId>.webp` 缩略图缓存，屏蔽 `node:fs` 细节。

`packages/api/src/lib/objects.ts` 中删除或收敛 `adapterForConnection`：所有调用点改走 `context.storage.adapterFor(connection)`。

### 3.2 深 Module：`FileSpace`（`packages/api/src/file-space.ts`）

- **依赖注入（窄端口）**：

  ```ts
  type FileSpaceDeps = {
    db: Database;
    storage: Pick<StorageService, "adapterFor" | "removeThumbnail">;
    queue: Pick<QueuePort, "enqueue">;
    now?: () => Date;
  };
  ```
- **统一不变量（全部内聚在 `FileSpace` 内部）**：
  1. **同步只读守卫（ADR-0009）**：所有写方法入口先校验 `isWriteBlocked(db)`，同步中（`queued`/`running`/`paused`）抛出 `FORBIDDEN`。
  2. **展示名合法性与归一化**：统一调用 `validateDisplayName` / `normalizeName`，防非法字符与同级重名。
  3. **覆盖事务原子性（ADR-0010）**：`commitFile` 在同一 `db.transaction` 内处理 `conflict` 策略（`overwrite` 将旧节点及其子树软删入回收站、正确写入 `originalParentId`、撤销关联分享；`keepBoth` 自动追加唯一后缀；`skip` 返回跳过结果）；若数据库事务失败，自动补偿删除刚写入的物理对象。
  4. **软删与恢复一致性**：`moveToTrash` 收集整棵子树、统一设置 `deletedAt`、`trashBatchId`、每个节点的 `originalParentId` 并撤销关联分享；`restoreFromTrash` 原父目录不可用时回退根目录，支持 `cancel` / `suffix` 冲突策略。
  5. **安全物理清除**：`purge` 校验其他节点对同一 `(connectionId, objectKey)` 的引用计数，仅在无其他引用时通过 `storage.adapterFor` 删除物理对象，同步清理缩略图（`storage.removeThumbnail`）、分享链接、收藏与最近使用记录。
  6. **缩略图触发**：`commitFile` / `copy` 成功提交图片节点后，自动经 `queue.enqueue("thumbnail.generate", { nodeId })` 入队（入队失败不回滚已提交节点）。

- **公开操作表面**：
  - `isWritable(): Promise<boolean>`（供 Worker 定时清理判断是否静默跳过）
  - `createFolder(input)` / `ensureFolderPath(input)`
  - `commitFile(input)` — 覆盖新文件创建（含直接写 bytes 或已落盘对象键）、文本文件新建、上传完成（local/cloud）、WebDAV PUT、Worker 打包/解压产出的文件节点
  - `rename(input)`
  - `move(input)`（含防循环嵌套校验）
  - `copy(input)`（递归复制子树及底层物理对象，自动处理重名后缀与失败补偿）
  - `moveToTrash(input)`
  - `restoreFromTrash(input)`
  - `purge(input)`（支持单批永久删、清空回收站、或按过期节点 ID 批量清除）

### 3.3 5 个入口迁移映射

| 入口文件                              | 迁移内容                                                                                  | 迁移后职责                                                                                                  |
| ------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `packages/api/src/routers/files.ts`   | `createFolder`、`createTextFile`、`rename`、`move`、`copy`、`delete`                      | 参数校验 → 调 `FileSpace` → 写审计日志 → 序列化返回                                                         |
| `packages/api/src/routers/trash.ts`   | `restore`、`deleteForever`、`empty`                                                       | 参数校验 → 调 `FileSpace` → 写审计日志                                                                      |
| `packages/api/src/routers/uploads.ts` | `create`（去掉提前软删，改用 `ensureFolderPath`）、`finalizeLocalUpload`、`completeCloud` | 管理上传任务表与分片 → 调 `FileSpace.commitFile` 原子落库 → 写审计日志                                      |
| `apps/server/src/webdav.ts`           | `MKCOL`、`PUT`、`DELETE`、`COPY`、`MOVE`                                                  | 路径解析与 Redis 锁 → 调 `FileSpace` → 映射 `ORPCError` 到 HTTP 状态码 → 写审计日志                         |
| `apps/server/src/worker.ts`           | `archive.zip`、`archive.extract`、`cleanup.trash`                                         | ZIP 流处理 → 调 `FileSpace.ensureFolderPath`/`commitFile`；`cleanup.trash` 检查 `isWritable()` 后调 `purge` |

---

## 4. 工单依赖图

```mermaid
flowchart LR
  T01["01: 激活存储网关 seam"] --> T02["02: 实现 FileSpace 深 module 与 PG 集成测试"]
  T02 --> T03["03: 迁移 files / trash oRPC 路由"]
  T02 --> T04["04: 迁移 uploads 路由与覆盖事务修复"]
  T02 --> T05["05: 迁移 WebDAV 与 BullMQ Worker"]
```

- `01` → `02` 严格串行；
- `02` 完成后，`03`、`04`、`05` 可按任意顺序或并行交付。

---

## 5. 整体验收标准

- `bun run check-types` 全仓通过。
- `bun run test` 全量通过，新增 `FileSpace` Vitest 集成测试覆盖同步只读拦截、覆盖事务回滚、回收站 `originalParentId` 与恢复冲突、移动防循环、递归复制、引用计数物理删与缩略图清理。
- `bun run build` 受影响工作区通过。
- 涉及运行时行为时，验证对应入口（含 `bun run test:e2e` 或针对文件/上传/回收站/WebDAV 的真实回归）。
