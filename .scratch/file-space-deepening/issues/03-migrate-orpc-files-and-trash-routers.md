# 03: 迁移 files 与 trash oRPC 路由到 FileSpace

**What to build:** 将 `packages/api/src/routers/files.ts` 和 `packages/api/src/routers/trash.ts` 的全部写操作迁移到 `FileSpace` 深 module，保持对外 oRPC 契约与审计日志不变，并删除 `packages/api/src/lib/trash.ts` 中重复的 `purgeNodes`。

**Blocked by:** 02

**Status:** resolved

## 背景与目标

参考规格：[spec.md](../spec.md#33-5-个入口迁移映射)

`files.ts` 中内联了 `createStoredNode`、`copyNodeRecursive`、目录创建、重命名、移动、复制、软删等大量底层表与存储协同代码；`trash.ts` 的 `deleteForever` / `empty` 缺少同步期只读守卫且直接调用旧 `lib/trash.ts:purgeNodes`。

## 改动范围

1. `packages/api/src/routers/files.ts`：
   - 写操作（`createFolder`、`createTextFile`、`rename`、`move`、`copy`、`delete`）全部委托 `createFileSpace(context)`。
   - 删除 router 内联的 `createStoredNode` 与 `copyNodeRecursive`。
   - 保留 `list`、`get`、`downloadUrl`、`touch` 等只读/访问记录端点不变。
   - 保留原有 `writeAuditLog` 语义（根据 `FileSpace` 返回的结构化结果记录动作与元数据）。
2. `packages/api/src/routers/trash.ts`：
   - `restore`、`deleteForever`、`empty` 全部委托 `createFileSpace(context)`，自动获得同步期只读保护（ADR-0009）。
   - 保留 `list` 查询与原有 `writeAuditLog`。
3. `packages/api/src/lib/trash.ts`：
   - 删除 `purgeNodes`（若 `findExpiredTrashNodes` 仍被 Worker 使用，先保留或移至合理位置，确保无任何未引用的废弃写函数）。
4. 核对 `packages/api/src/lib/nodes.ts`：清理不再被任何地方调用的写入类浅 helper，保留被只读查询共用的纯读 helper。

## 验收标准

- [x] `files.ts` 与 `trash.ts` 的所有写端点均通过 `FileSpace` 执行，不再直接 `insert`/`update`/`delete` `drive_nodes`、`object_placements` 或 `share_links`。
- [x] 同步任务处于 `queued`/`running`/`paused` 时，`trash.deleteForever` 与 `trash.empty` 返回 `FORBIDDEN`。
- [x] 前端调用契约（入参、返回值形状、错误码）与既有审计日志字段完全兼容。
- [x] `lib/trash.ts:purgeNodes` 已删除（工单 05 如尚未完成，注意确认 `worker.ts` 对 `purgeNodes` 的引用——若 `worker.ts` 仍引用它，可先在工单 03 将 `worker.ts` 仅替换该处调用为 `FileSpace.purge` 或在工单 05 统一删除 `purgeNodes`，确保本工单单独合入时全仓编译通过）。
- [x] `bun run check-types`、`bun run test` 与 `bun run build` 全部通过。

## Comments

- 已于集成分支 `feat/file-space-deepening-impl` 合入并验证（`83ecdb4` + 清理提交 `decf6c8` + Playwright E2E 24/24 通过）。
