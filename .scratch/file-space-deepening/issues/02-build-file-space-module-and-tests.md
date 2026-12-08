# 02: 实现 FileSpace 深 Module 与 PostgreSQL 集成测试

**What to build:** 在 `packages/api/src/file-space.ts` 实现承载逻辑文件空间全部写路径与节点生命周期的深 module `createFileSpace({ db, storage, queue, now })`，并针对其公开 interface 编写基于真实本地 PostgreSQL 测试库 + 内存 Storage/Queue adapter 的 Vitest 集成测试。

**Blocked by:** 01

**Status:** resolved

## 背景与目标

参考规格：[spec.md](../spec.md#32-深-modulefilespace)

本工单只构建 `FileSpace` 深 module 及其自动化测试表面，**暂不迁移现有 5 个入口**（入口迁移由工单 03、04、05 并行或依次完成），确保本工单提交后既有代码零破坏且新 module 本身已被测试锁死。

## 改动范围

1. 新增 `packages/api/src/file-space.ts`，导出 `createFileSpace(deps)` 及所需输入/输出类型，并从 `packages/api/package.json`（如需子路径导出）或 `@cloudstorage/api` 入口暴露给 `apps/server` 与测试。
2. `FileSpace` 必须实现以下能力并强制不变量：
   - `isWritable(): Promise<boolean>`：查询是否存在 `queued` / `running` / `paused` 状态的 `sync_tasks`。
   - **同步只读守卫（ADR-0009）**：以下所有写方法（含 `purge`）入口统一校验只读态，只读时通过 `packages/api/src/lib/errors.ts` 抛出 `FORBIDDEN`。
   - `createFolder({ parentId, name, actorId })`：校验父目录存在且为文件夹、展示名合法、同级不重名。
   - `ensureFolderPath({ parentId, segments, actorId })`：逐级查找或创建子目录，遇到同名文件节点时报错。
   - `commitFile(input)`：支持两种物理来源——(a) 传入字节内容由模块生成对象键并写入默认连接；(b) 传入已写入目标连接的物理对象元数据（`connectionId`、`objectKey`、`size`、`checksum`）。在同一数据库事务内处理冲突策略：
     - `overwrite`：将旧同名节点及其子树软删进入回收站，**正确写入每个节点的 `originalParentId`**，撤销关联分享链接，同时插入新节点与 `object_placements`；
     - `keepBoth`：自动追加 `(1)` / `(2)` 唯一后缀；
     - `skip`：若已存在同名节点则不写入并返回 `{ skipped: true, existing }`。
     - 若数据库事务失败，自动补偿删除本次新写入的物理对象。
     - 事务提交成功后，若为图片类 MIME，经注入 `queue.enqueue("thumbnail.generate", { nodeId })` 入队（入队失败捕获日志，不回滚已提交数据）。
     - 返回结构化结果（`node`、`overwrittenNodeIds`、`skipped` 等），方便上层记录审计日志。
   - `rename({ nodeId, name })`：展示名校验与同级防重名。
   - `move({ nodeIds, targetParentId })`：校验目标为未删文件夹、防止移动节点到自身或后代目录（防循环嵌套）、处理重名冲突。
   - `copy({ nodeIds, targetParentId, actorId })`：递归复制文件与文件夹子树，底层物理对象通过 `storage.adapterFor` 复制到当前默认连接并生成新 `objectKey`，自动追加唯一后缀，图片节点入队缩略图，失败时补偿清理已复制物理对象。
   - `moveToTrash({ nodeIds })`：收集整棵子树，事务内设置 `deletedAt`、`trashBatchId`、每个节点的 `originalParentId` 并撤销所有关联分享链接。
   - `restoreFromTrash({ nodeIds, conflict: "cancel" | "suffix" })`：仅恢复已删节点；原父目录不存在或已删时回退到根目录；冲突时按策略返回冲突列表或追加后缀恢复。
   - `purge({ nodeIds })` / `emptyTrash()`：校验其他未删/保留节点对同一 `(connectionId, objectKey)` 的引用计数，仅当引用归零时调用 `storage.adapterFor(conn).deleteObject(key)`；调用 `storage.removeThumbnail(id)` 清理缩略图；清理分享链接、收藏、最近使用、`object_placements` 与 `drive_nodes`。
3. 新增 Vitest 集成测试 `apps/server/tests/file-space.test.ts`（或 `packages/api/tests/file-space.test.ts`，视 `vitest.config.ts` 匹配规则而定）：
   - 使用真实本地 PostgreSQL（隔离测试数据并在 `beforeEach`/`afterAll` 清理，严禁污染生产表或残留数据）+ 工单 01 提供的内存 `StorageService` 与 `QueuePort`。
   - 覆盖以下核心场景：
     1. 同步只读拦截（`queued`/`running`/`paused` 均拦截 `createFolder`/`commitFile`/`moveToTrash`/`restoreFromTrash`/`purge`，`completed`/`cancelled` 放行）。
     2. `commitFile` 覆盖事务：旧节点软删进入回收站且保留 `originalParentId`、旧分享链接被撤销；若事务异常回滚，旧文件完好无损且新物理对象被补偿删除。
     3. `commitFile` 的 `keepBoth` / `skip` 策略及图片节点自动入队 `thumbnail.generate`。
     4. `ensureFolderPath` 幂等创建多级目录与同名文件冲突拦截。
     5. `move` 防循环嵌套（目录移入自身或子孙目录被拒）。
     6. `copy` 递归复制子树并独立复制物理对象、重名自动加后缀。
     7. `moveToTrash` + `restoreFromTrash`（含原父目录已删回退根目录、`cancel`/`suffix` 冲突处理）。
     8. `purge` 引用计数保护（两个节点共享同一物理对象键时，彻底删除其一不删底层物理对象；删除最后一个才删物理对象，并清理缩略图）。

## 验收标准

- [x] `packages/api/src/file-space.ts` 实现完整，不包含任何对 `node:fs` 或 `audit_logs` 的直接依赖。
- [x] `vitest.config.ts` 可直接发现并执行新增的 `FileSpace` 集成测试。
- [x] 上述 8 类核心测试场景在 `bun run test` 中全部通过，且不依赖运行中的 Redis / S3 / 本地磁盘文件。
- [x] `bun run check-types` 全仓通过。

## Comments

- 已于集成分支 `feat/file-space-deepening-impl` 实现并验证（初始提交 `7795ee8`，代码评审修复 `76d0b87` 补齐 `commitFile` 前置校验补偿清理与 `purgeInternal` 先删 DB 再删物理对象/活跃节点过滤）。
