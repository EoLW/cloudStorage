# 01: 共享按名查子节点的查询

**What to build:** 文件空间与 WebDAV 路径解析共用同一套「按父节点与规范化名查活跃子节点」的查询。WebDAV 每段路径不再拉取整层子节点再线性查找，而是按名称查一行；取父路径时不再重复解析。管理员看到的行为与现在一致。

Blocked by: None (can start immediately)

Status: resolved

- [x] 该查询只有一份实现，文件空间与 WebDAV 路径解析都调用它。
- [x] 逐段解析改为按名查询，不再拉取整层子节点。
- [x] 取父路径时不重复解析整条路径。
- [x] 大小写与 Unicode 等价名称的匹配行为与现在一致。
- [x] 现有 WebDAV 集成测试与端到端断言不改且通过。
- [x] 新增共享查询的进程内用例：命中、大小写等价、Unicode 等价、不存在、已删除节点不计入。

## Comments

### 2026-12-15 实现与验证（impl-01）

实现：

- 在 `packages/api/src/lib/nodes.ts` 新增唯一实现 `findActiveChildByName(db, parentId, name)`：按 `parentId`、`nameNormalized = normalizeNameKey(name)` 与 `deletedAt is null` 查一行；大小写与 Unicode 等价语义沿用现有 `normalizeNameKey`（NFC + 小写）。
- `packages/api/src/file-space.ts` 删除私有 `findActiveSibling`，7 处调用（createFolder、ensureFolderPath、commitFile 预检与事务内、rename、move、copy）统一改为共享查询；未改事务与写语义。
- `apps/server/src/webdav.ts` 的 `resolvePath` 逐段调用共享查询（每次按名查一行）；`parentForSegments` 只解析父段后按名查末段；`PROPFIND` 列目录仍用 `getChildren` 拉取整层子节点（仅用于目录列举，不参与路径解析）。
- 新增 `apps/server/tests/shared-child-lookup.test.ts`（真实 PostgreSQL，唯一 id 隔离与定向清理）：覆盖共享查询命中、大小写等价、Unicode（NFC/NFD）等价、不存在与父节点隔离、已删除节点不计入且同名活跃节点仍命中；WebDAV GET 大小写 + Unicode 等价路径逐段调用共享查询且不调用 `getChildren`；WebDAV MKCOL 取父路径只逐段解析父段一次，末段与缺失父节点都不重复解析。

TDD 红绿记录：

- 先写共享查询 6 条用例：`bun run test -- apps/server/tests/shared-child-lookup.test.ts` → 退出码 1，6 failed（`findActiveChildByName is not a function`）；实现共享查询并合流文件空间后 → 退出码 0，6 passed。
- 再补 WebDAV 路径解析 2 条用例：退出码 1，2 failed（`lookupMock` 调用为 `[]`，旧实现仍走 `getChildren`）；改为逐段共享查询后 → 退出码 0，8 passed。

验证命令（工作树根 `D:\tmp\webdav-worktrees\ticket-01`）：

- `bun run test -- apps/server/tests/webdav-worker.test.ts apps/server/tests/file-space.test.ts apps/server/tests/shared-child-lookup.test.ts` → 退出码 0；3 files / 26 tests passed（webdav-worker 7、file-space 11、shared-child-lookup 8）。
- `bun run test -- apps/server/tests/uploads-overwrite.test.ts apps/server/tests/upload-task-module.test.ts apps/server/tests/upload-finalize.test.ts apps/server/tests/upload-drain.test.ts apps/server/tests/upload-cleanup.test.ts apps/server/tests/upload-part.test.ts apps/server/tests/upload-part-route.test.ts apps/server/tests/files-trash-routers.test.ts` → 退出码 0；8 files / 83 tests passed（文件空间查询合流的回归）。
- `bun run check-types` → 退出码 0（7 successful, 7 total）。
- `bun run lint` → 退出码 0（Checked 511 files，无待修复项）。
- `bun run tracker:check --dir webdav-protocol-module` → 退出码 0。

说明与偏差：

- 现有 WebDAV 集成测试 `webdav-worker.test.ts` 与 E2E 断言未改动。按本轮工作树约定未启动 dev 服务与 E2E，`06-webdav` E2E 段落未在本工单执行，留待集成验收阶段统一运行；E2E 断言文件未改动。
- 未修改 `.scratch/dev-environment-hardening/implementation-contract.md` 及其他工单文件。

### 最终验收（lead，`a66ab13`）

- 合入评审修复后，`bun run verify` 退出码 0（6/6 步、45 个测试文件全部通过）；`bun run verify:e2e -- 06-webdav` 退出码 0、Playwright 2 passed；覆盖工单 01–07。证据与日志见 `spec.md` 的「最终验收证据」。
