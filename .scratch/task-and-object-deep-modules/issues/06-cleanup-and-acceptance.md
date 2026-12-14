# 06: 收尾清理与整链验收

**What to build:** 归档 ZIP、解压与同步深模块都落地后，删除剩余的重复对象辅助与旧执行导出，确认连接查询、只读窗口、配额与通用节点查询仍留在原位；对改动的工作区运行类型检查、lint 与模块测试，并按项目测试约定运行归档端到端段落与冒烟，证明真实入口在重构后仍可用。本 ticket 不引入新行为，只完成清理与验收证据。

**Blocked by:** 04, 05

Status: ready-for-agent

- [x] 全仓不再保留旧归档、解压、同步或缩略图执行导出及兼容转发；对象定位、子树遍历、ZIP 打包、缩略图路径与流式哈希只有对象模块一份实现。
- [x] 连接查询、只读窗口、配额、通用节点查询与文件空间提交路径未被迁入对象模块，原有调用约定不变。
- [x] 所有改动的工作区通过类型检查；lint 通过；模块测试通过，且模块测试不依赖 Web 框架、队列进程或 Redis。
- [ ] 按项目测试约定运行归档端到端段落与冒烟，真实入口通过，并在 Comments 记录命令、退出码与证据。
- [ ] 数据库结构、队列任务名与载荷、oRPC 与 HTTP 响应形状、ZIP 命名与缩略图路径没有非预期变化；没有新增数据库迁移。
- [x] 无遗留的重复实现或旧导出，若有已知限制在 Comments 中写明。

## Comments

- 2026-12-15 清理实现子智能体 impl-06（ticket 分支 `ticket/06-cleanup-acceptance`，基于 `integration/task-and-object-deep-modules` tip `33df723`）。本工单**未关闭**、`Status` 保持 `ready-for-agent`、`spec.md` 未改；E2E/冒烟、合并后主工作区全链验证、工单第 4/5 项与最终 `spec.md` 关闭留给合并后的验收者。

### 清理与审计

- 旧执行导出：全仓 `git grep` `runZipTask|runExtractTask|runSyncTask|runThumbnail` 仅命中 `docs/adr/0018-task-and-object-deep-modules.md` 的说明与 `packages/api/src/archives/extract.ts` 的注释，无任何导出或兼容转发；`placementFor`/`collectFiles`/`collectFilesUnder`/`buildZipStream` 在 `packages/api/src`、`apps/server/src`、`scripts`、`tests` 中均无残留。
- `apps/server/src/worker.ts`：`handleWorkerJob` 是唯一任务分发入口（`startWorker` 调用它），保留 `runTrashCleanup` 导出并纳入分发，保留 `new Worker("cloudstorage"` 字面量；不直接写任务表、不判断状态、不读对象。
- `apps/server/src/data-plane.ts`：无 `filePlacement`/`collectFilesUnder`/`buildZipStream`/`archiver`/`sharp`/`unzipper`；三条 ZIP 路由统一调用对象模块 `packZip`，缩略图路由调用对象模块 `thumbnailPath`，文件读取走 `statFile`/`readObject`。
- 对象模块唯一实现（`packages/api/src/objects/`）：放置定位 `placement.ts`、内容读写与流式哈希 `content.ts`、子树遍历 `subtree.ts`、ZIP 打包 `zip.ts`、缩略图资格/路径/生成 `thumbnail.ts`、同步目标放置登记 `sync-placement.ts`；`archiver` 仅 `objects/zip.ts`、`sharp` 仅 `objects/thumbnail.ts`、`unzipper` 仅 `archives/extract.ts`（解压解析，非打包）。
- 清理发现并修复一处生产重复：`apps/server/src/services.ts` 的 `removeThumbnail` 原硬编码 `join(rootDir, ".thumbnails", nodeId + ".webp")`；现从 `@cloudstorage/api/objects` 导入对象模块的 `thumbnailPathFor`（`objects/index.ts` 新增导出该纯函数），删除本地路径拼接，行为不变。测试清理辅助（`apps/server/tests/helpers/memory-ports.ts` 与各测试内局部 `collectSubtreeIds`）不计生产实现；`collectSubtreeIds` 在生产代码中已无定义。
- 保留原位：`packages/api/src/lib/objects.ts` 仅剩 `getConnection`/`getDefaultConnectionOrThrow`/`isWriteBlocked`/`assertWritable`；`packages/api/src/lib/nodes.ts` 的节点查询、连接与配额函数未动；`packages/api/src/file-space.ts` 的 `commitFile`/`ensureFolderPath`、提交事务与缩略图入队保持原位。本工单改动未涉及数据库 schema、迁移、队列名/载荷、oRPC/HTTP 响应形状、ZIP 命名或缩略图路径。

### 依赖清理（含偏差说明）

- `apps/server/package.json` 已移除 `archiver`、`sharp`、`unzipper` 与 `@types/archiver`、`@types/unzipper`；`apps/server/src` 无这些导入（仅 `apps/server/tests` 的测试用例仍使用它们构造/解析 ZIP 与图片）。
- 偏差：本仓库 Bun 1.4.5 使用 isolated 安装，`packages/api` 的依赖位于 `packages/api/node_modules`，不会提升到根 `node_modules`。实测移除 server 声明后，`cd apps/server && bunx tsc --noEmit` 报 `Cannot find module 'archiver'/'unzipper'/'sharp'`，`bun run test -- apps/server/tests/objects-module.test.ts` 报 `Cannot find package 'sharp'`。因此未把 `@types/*` 留在 server `devDependencies`，而是把 5 个仅测试使用的包（`archiver`、`sharp`、`unzipper`、`@types/archiver`、`@types/unzipper`）加入根 `package.json` 的 `devDependencies`；生产运行时依赖仍只在 `packages/api/package.json`，`apps/server/package.json` 不再包含它们。合并后主工作区需执行一次 `bun install` 使根依赖链接生效。
- `bun install` 已更新 `bun.lock`（根新增 5 条、server 移除 5 条，无其他包版本变化）。

### e2e-scope 映射

- `scripts/lib/e2e-scope-map.ts` 的 `archive` 规则新增 `packages/api/src/archives.ts`、`packages/api/src/archives/**`、`packages/api/src/sync.ts`、`packages/api/src/sync/**`，仍映射 `05-archive`；`objects` 规则未新增，`packages/api/src/objects/**` 继续走全量兜底 `all`（改动对象模块会要求全部 E2E 段落）。
- `tests/tools/e2e-scope.test.ts` 的 archive 用例加入上述新路径（归档/同步示例文件），其他用例期望未改。

### 验证命令与退出码（均在工作树内运行）

- `bun install` → 退出码 0（`Saved lockfile`，666 packages）。
- `bunx tsc -b packages/api` → 退出码 0。
- `cd apps/server && bunx tsc --noEmit` → 退出码 0。
- `bun run lint` → 退出码 0（`Checked 491 files in 2s. No fixes applied.`）。
- `bun run test -- apps/server/tests` → 退出码 0（`Test Files 34 passed (34)`、`Tests 426 passed (426)`；真实 PostgreSQL + 内存端口，未启动 BullMQ/Redis）。
- `bun run test -- tests/tools/e2e-scope.test.ts` → 退出码 0（`32 passed (32)`）。
- `bun run tracker:check --dir task-and-object-deep-modules` → 退出码 0（`工单检查通过：扫描 1 个功能目录、7 个文件`）。

### 已知限制（按契约 §7 记录）

- 同步任务 pause 后立即 resume 时，旧 worker 在下一个条目边界可能看到 `queued` 而继续，与新 job 并行；条目写入与放置登记幂等、计数从条目重算，但可能产生一次重复复制；本次不做运行代际隔离（无 schema 变更）。
- ZIP 取消恰发生在结果提交期间可能留下已提交的结果节点（任务仍保持 `cancelled`、`resultNodeId` 不写）；extract 取消/失败后已创建的部分目录与文件保留。

### 留给验收者

- 在合并后的主工作区：执行 `bun install` 后运行 `bun run check-types`、`bun run build`、`bun run verify`；启动测试栈运行 `bun run verify:e2e -- 05-archive` 与 `bun run smoke`，记录命令、退出码与证据。
- 复核并勾选工单第 4 项（E2E/冒烟）与第 5 项（数据库结构、队列任务名与载荷、oRPC/HTTP 响应形状、ZIP 命名与缩略图路径无非预期变化、无新增迁移），确认后将 `spec.md` 置 `resolved` 并关闭工单 06。
