# 04: 迁移 uploads 路由并修复覆盖上传事务边界

**What to build:** 将 `packages/api/src/routers/uploads.ts` 的目录创建与本地/云端上传最终落库迁移到 `FileSpace`，将 `conflict: "overwrite"` 的旧文件软删从 `uploads.create` 延后至最终提交事务，并删除 `packages/api/src/lib/uploads.ts` 中错放的 `softDeleteNode` 和 `findSiblingByName`。

**Blocked by:** 02

**Status:** resolved

## 背景与目标

参考规格：[spec.md](../spec.md#2-已确认的设计决策)（Q3）

当前 `uploads.ts:create` 在创建上传任务时就立即调用 `softDeleteNode` 将旧同名文件移入回收站，且漏设 `originalParentId`：

- 若上传中途被管理员取消或断网失败，旧文件已经从原目录消失，违背 **ADR-0010**；
- 本地完成（`finalizeLocalUpload`）与云端完成（`completeCloud`）各自重复实现了节点入库、状态更新与缩略图入队，且缺少最终提交前的只读守卫复检。

## 改动范围

1. `packages/api/src/routers/uploads.ts`：
   - `create`：
     - 使用 `FileSpace.ensureFolderPath` 替代内联的相对路径逐级建目录逻辑；
     - 当 `conflict === "overwrite"` 时，**不再提前软删旧节点**，而是将 `conflictPolicy: "overwrite"` 持久化在 `upload_tasks` 中（校验同级目标合法性后继续创建上传任务）；
     - 当 `conflict === "skip"` 且已存在同名节点时，保持现有直接跳过语义。
   - `finalizeLocalUpload` 与 `completeCloud`：
     - 物理对象就绪后，统一调用 `FileSpace.commitFile`（传入任务记录的 `conflictPolicy`），在同一事务中原子完成“旧节点软删入回收站（含 `originalParentId`）+ 撤销旧分享 + 插入新节点与 placement + 触发缩略图入队”；
     - 自动获得提交时刻的同步只读守卫复检，若提交失败由 `FileSpace` 补偿清理新写入的物理对象；
     - 完成后更新 `upload_tasks` 为 `completed` 并记录原有审计日志。
2. `packages/api/src/lib/uploads.ts`：
   - 删除 `softDeleteNode` 与 `findSiblingByName`（注意：若工单 05 尚未完成且 `webdav.ts` 仍引用它们，请确认编译状态——可同步将 `webdav.ts` 的引用切走或在本工单注释说明待 05 删除；推荐优先在 04 结束后紧接着完成 05，或确保当前仓库 `check-types` 全绿）。
3. 补充单测或集成断言：验证 `conflict: "overwrite"` 下创建上传任务后立即 `cancel`，原文件仍完好保留在原目录且未被移入回收站；正常完成上传后旧文件才进入回收站并保留 `originalParentId`。

## 验收标准

- [x] `uploads.create` 在 `conflict: "overwrite"` 下不再提前软删旧文件；取消或失败的上传不会破坏原文件。
- [x] `finalizeLocalUpload` 与 `completeCloud` 均通过 `FileSpace.commitFile` 原子落库，消除双份节点插入与缩略图入队代码。
- [x] `uploads.ts` 不再手写逐级建目录逻辑。
- [x] 覆盖上传完成后，旧文件进入回收站、带有正确的 `originalParentId`，且关联分享链接已撤销。
- [x] `bun run check-types`、`bun run test` 与 `bun run build` 全部通过。

## Comments

- 已于集成分支 `feat/file-space-deepening-impl` 合入并验证（`fb246d3` + 清理提交 `decf6c8` + 代码评审修复 `76d0b87` 修复 `completeCloud` 后置异常误删已提交物理对象 + Playwright E2E 24/24 通过）。
