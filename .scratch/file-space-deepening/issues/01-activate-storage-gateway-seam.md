# 01: 激活并扩展存储网关 Seam（context.storage）

**What to build:** 将全仓绕过 `context.storage` 直调 `lib/objects.ts:adapterForConnection` 与硬编码 `node:fs` 删除缩略图的调用点统一收口到注入的 `StorageService` seam，修复凭据解密静默吞错问题，并为后续 Vitest 集成测试提供内存版 `StorageService` 与 `QueuePort` 测试辅助工具。

**Blocked by:** None (can start immediately)

**Status:** resolved

## 背景与目标

参考规格：[spec.md](../spec.md#31-最小存储网关-seam)

当前 `apps/server/src/services.ts` 已创建并注入 `context.storage.adapterFor(connection)`，但全仓 13 处业务代码全部绕过它直接调用 `packages/api/src/lib/objects.ts` 中的 `adapterForConnection`，导致：

- 无法在测试中注入内存 `StorageAdapter`；
- `lib/objects.ts` 吞掉了存储连接凭据解密异常并返回空密钥，而 `services.ts` 会显式报错，两套实现行为漂移；
- `packages/api/src/lib/trash.ts` 直接调用 `node:fs` 删除 `.thumbnails/<nodeId>.webp`，强绑定本地磁盘。

## 改动范围

1. `packages/api/src/context.ts`：在 `StorageService` 接口中补充 `removeThumbnail(nodeId: string): Promise<void>`。
2. `apps/server/src/services.ts`：在 `storage` 单例中实现 `removeThumbnail(nodeId)`（删除 `join(rootDir, ".thumbnails", `${nodeId}.webp`)`，文件不存在时静默忽略）。
3. `packages/api/src/lib/objects.ts`：
   - 让 `adapterForConnection(context, connection)` 内部直接委托 `context.storage.adapterFor(connection)`（或直接移除重复的 `buildAdapterConfig` / `createStorageAdapter` 逻辑，统一由 `context.storage.adapterFor` 负责，确保解密失败显式抛错）。
   - 检查 `packages/api/src/routers/storage.ts` 中用于**测试未保存新连接**的场景（如 `storage.test`）：未入库的临时配置可继续使用 `createStorageAdapter`，但已保存连接的运行时读写必须走 `context.storage.adapterFor`。
4. `packages/api/src/lib/trash.ts`：将缩略图删除改为调用 `context.storage.removeThumbnail(nodeId)`，移除 `node:fs/promises` 与 `node:path` 导入。
5. `apps/server/src/data-plane.ts`、`apps/server/src/webdav.ts`、`apps/server/src/worker.ts`：确认所有已保存连接的适配器获取统一经 `context.storage.adapterFor`（或经 `services.storage.adapterFor`）。
6. 新增测试辅助工具（如 `apps/server/tests/helpers/memory-ports.ts`）：提供内存 `StorageService`（内存 Map 实现 `StorageAdapter` 全套方法 + `removeThumbnail` 记录）与内存 `QueuePort`（记录入队任务列表），供工单 02 直接使用。

## 验收标准

- [x] `StorageService` 拥有 `adapterFor` 与 `removeThumbnail`，且 `apps/server/src/services.ts` 完整实现。
- [x] `packages/api/src/lib/objects.ts` 不再绕过 `context.storage` 私自构造生产 `StorageAdapter`，凭据解密失败时显式报错而非静默返回空密钥。
- [x] `packages/api/src/lib/trash.ts` 不再直接导入 `node:fs` 删除缩略图。
- [x] 提供可复用的内存 `StorageService` 与 `QueuePort` 测试辅助模块。
- [x] `bun run check-types` 与 `bun run test` 全部通过。

## Comments

- 已于集成分支 `feat/file-space-deepening-impl` 实现并验证（初始提交 `b58f7b9`，代码评审收尾 `76d0b87` 进一步移除废弃转发壳 `adapterForConnection`）。
