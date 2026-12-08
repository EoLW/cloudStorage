# 05: 迁移 WebDAV 与 BullMQ Worker 到 FileSpace

**What to build:** 将 `apps/server/src/webdav.ts` 的全部写操作（`MKCOL`/`PUT`/`DELETE`/`COPY`/`MOVE`）和 `apps/server/src/worker.ts` 的文件写入与回收站清理迁移到 `FileSpace`，修复 WebDAV 提前软删与漏设 `originalParentId`，让 `cleanup.trash` 在同步只读期静默跳过，并完成全仓旧写 helper 彻底清理与最终验证。

**Blocked by:** 02

**Status:** resolved

## 背景与目标

参考规格：[spec.md](../spec.md#33-5-个入口迁移映射)

当前 `webdav.ts` 与 `worker.ts` 各自维护了平行于 oRPC 的目录创建、对象入库、递归复制与软删逻辑，存在以下缺陷：

- `webdav.ts:PUT` 在 `putObject` 之前就软删旧节点，且 `DELETE`/`PUT` 软删均漏设 `originalParentId`；
- `webdav.ts:copyNode` 重复实现递归复制且未统一重名后缀逻辑；
- `worker.ts` 的 `archive.zip`/`archive.extract` 重复实现 `createFolderPath`/`insertFileNode`，且 `cleanup.trash` 未在同步只读期间跳过。

## 改动范围

1. `apps/server/src/webdav.ts`：
   - 新增薄错误映射函数（将 `ORPCError` 的 `BAD_REQUEST`→400、`FORBIDDEN`→403、`NOT_FOUND`→404、`CONFLICT`→409 等统一转换为 WebDAV HTTP 响应）。
   - `MKCOL`、`PUT`、`DELETE`、`COPY`、`MOVE` 全部委托 `createFileSpace(context)`：
     - `PUT` 先写入新物理对象到默认连接，成功后调用 `FileSpace.commitFile({ conflict: "overwrite", ... })` 原子替换旧节点，彻底消除写前软删；
     - `DELETE` 调用 `FileSpace.moveToTrash`，补齐 `originalParentId`；
     - `COPY` / `MOVE` 分别调用 `FileSpace.copy` / `FileSpace.move` + `rename`，删除内联的 `copyNode` 递归实现。
   - 保留 Redis 锁（ADR-0005）、ETag 条件请求与 WebDAV 专属审计日志。
2. `apps/server/src/worker.ts`：
   - `archive.zip`、`archive.extract` 使用 `FileSpace.ensureFolderPath` 与 `FileSpace.commitFile`，删除内联的 `createFolderPath` 与 `insertFileNode`。
   - `cleanup.trash` 先调用 `await fileSpace.isWritable()`；若处于同步只读状态则记录日志并静默返回，否则调用 `fileSpace.purge` 清理超过 30 天的过期回收站节点。
3. 清理残留旧代码：
   - 确认 `packages/api/src/lib/uploads.ts` 中 `softDeleteNode`、`findSiblingByName` 与 `packages/api/src/lib/trash.ts` 中 `purgeNodes` 已彻底删除（如工单 03/04 因等待本工单暂留，在此一并删除）。
   - 检查 `packages/api/src/lib/nodes.ts` 仅保留纯读 helper。

## 验收标准

- [x] `webdav.ts` 所有写方法均委托 `FileSpace`，不再直接写 `drive_nodes`/`object_placements`/`share_links`，`PUT` 失败时旧文件不被提前移入回收站。
- [x] `worker.ts` 删除重复的 `createFolderPath`/`insertFileNode`，`cleanup.trash` 在同步只读期静默跳过且不报错重试。
- [x] 全仓不再存在 `lib/uploads.ts:softDeleteNode`、`lib/uploads.ts:findSiblingByName` 与 `lib/trash.ts:purgeNodes`。
- [x] `bun run check-types`、`bun run test`、`bun run build` 全部通过；WebDAV 写路径与 Worker 任务经过真实入口验证。

## Comments

- 已于集成分支 `feat/file-space-deepening-impl` 合入并验证（`1234d01` + 清理提交 `decf6c8` + 代码评审修复 `76d0b87` 对齐 WebDAV MOVE 状态码 + Playwright E2E 24/24 通过）。
