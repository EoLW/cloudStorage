# 04: 解压任务迁入归档深模块

**What to build:** 把解压任务的创建、取消、重试与执行迁入同一个归档任务深模块。执行时通过对象模块读取源 ZIP 对象、写入解压后的对象并登记目标放置与哈希，完整保留路径穿越校验、条目数与压缩比限制、根目录命名与逐条提交编排。状态迁移、入队与适配器边界沿用归档模块规则；删除旧的解压执行导出以及路由与后台执行器中的直接写库。

**Blocked by:** 03

Status: resolved

- [x] 解压任务的创建、取消、重试、入队与执行由归档任务模块负责；队列契约与成功响应形状不变。
- [x] 路径穿越校验、符号链接跳过、条目数限制、总解压量限制、压缩比限制、同名冲突与根目录命名行为保持不变。
- [x] 源 ZIP 读取、解压后对象写入、哈希与目标放置登记使用对象模块；对象模块不负责解压规则。
- [x] 严格状态迁移与条件更新适用于解压任务；已完成解压任务不能取消或重试，取消与收尾竞争不会覆盖终态。
- [x] 旧解压执行导出与路由、后台执行器中的直接任务表写入删除且不保留兼容转发；适配器只做鉴权、校验、序列化与错误映射。
- [x] 新增模块级用例覆盖安全边界、状态迁移与失败处理；既有解压相关集成与端到端断言保持通过；最终全链证据在 06 收齐。

## Comments

- 2026-12-15 实现子智能体 impl-04（ticket 分支 `ticket/04-extract`，基于 `integration/task-and-object-deep-modules` tip `bf9398d`；按 04 范围实现，未触碰 05 的 `sync.run`/`runSyncTask`）。

### 交付

- 新增 `packages/api/src/archives/extract.ts`（`executeExtractTask`）：解压整任务执行，保持旧 `runExtractTask` 语义并接入模块状态规则与对象模块。
  - 源 ZIP：`objects.resolveFile`（节点缺失/已删/非文件/无放置均为业务失败；无放置文案保持「ZIP 文件内容不存在」）→ `objects.readObjectByKey(connectionId, objectKey)`；读取失败（`ObjectError`）记为业务失败。
  - 根目录：`getDefaultConnection` 缺失 → 业务失败「尚未配置默认存储连接」；`appendUniqueSuffix(task.name.replace(/\.zip$/i,""), siblings.nameNormalized)` 去后缀并按同名追加后缀；`FileSpace.ensureFolderPath` 创建，`resultNodeId = rootFolderId`。
  - 条目：`unzipper.Parse({ forceStream: true })`；反斜杠归一为 `/`；拒绝空段、`..`、含 `\0` 或 `:`、以 `/` 开头（`autodrain` 跳过）；`SymbolicLink` 跳过；`Directory` 走 `ensureFolderPath`；`MAX_ENTRIES=10_000` / `MAX_TOTAL_BYTES=50GiB` / `MAX_RATIO=100` 与文案不变；文件条目用 `generateObjectKey(extensionOf(fileName))`、`objects.writeObject(contentType=guessMimeType(fileName), contentLength=uncompressed>0?uncompressed:null)`（实际大小与流式 SHA-256 由对象模块返回）、`FileSpace.commitFile(keepBoth, source.kind=object, actorId)`；不额外调用 `ensureTargetPlacement`。
  - 取消与竞争：每个条目边界重读任务状态；离开 `queued/running` 时对当前条目 `autodrain` 并停止，`finally` 释放 parser 与源流（源流提前出错时销毁 parser 使 `for await` 以业务失败收尾）；停止后返回当前行，不写 failed、不写 resultNodeId；取消/失败后进度不写 100。完成/失败写入一律条件更新 `WHERE status IN ('queued','running')`，未命中重读返回，绝不覆盖 cancelled/failed/completed。
  - 进度：初值 5 由 `execute.ts` 的 queued→running 条件更新写入；解析中沿用 `min(95, 5+floor(entries/max(entries,100)*80))`，仅大于上次进度时条件写回；完成 100。
  - 业务失败 vs 基础设施：`ObjectError`、显式业务错误（源缺失、限制、缺默认连接）与 FileSpace 控制面拒绝（`CONTROL_PLANE_REJECTION_CODES`）→ `markFailed`（错误截断 500）并正常返回；数据库等异常通过 `tagInfra` 打标后向上抛出。解压条目写入的 `object_write_failed` 按旧实现作为业务失败记为 failed。
- `packages/api/src/archives/execute.ts`：按 `task.type` 分流（zip→`executeZipTask`，extract→`executeExtractTask`）；extract 与 zip 共用「仅 queued/running、queued 条件更新 running/progress 5、其他状态原样返回、缺失返回 null」。
- `apps/server/src/worker.ts`：删除旧 `runExtractTask` 导出、解压常量与相关导入（`unzipper`、`Readable`、names/nodes/storage 中仅解压使用的导入、`archiveTasks`），不保留兼容转发；新增 `archiveTaskModule(context)` 小助手；`handleWorkerJob` 的 `archive.extract` 改为 `archiveTaskModule(systemContext(deps)).execute(taskId)`；保留 `runTrashCleanup` 导出与 `new Worker("cloudstorage"` 字面量；`sync.run`/`runSyncTask` 在 04 分支保持原样，合并 05 后由同步模块接管（见下）。
- 路由 `packages/api/src/routers/archives.ts` 已由 03 委托模块，本次复核无需改动（create/extract/cancel/retry 全部走模块，无直接任务表写入）。
- 测试：
  - `apps/server/tests/archive-task-module.test.ts` 增至 45 用例（新增解压 17 用例）：成功解压（嵌套目录/根目录去 `.zip`/内容与 SHA-256/placement 唯一与校验和/resultNodeId/完成态/进度范围与单调）；zip-slip（`../`、`dir/../../`、绝对路径、`:`、`\0`）跳过且合法条目与反斜杠归一化仍解压；`SymbolicLink` 条目跳过（解析流桩注入该类型）；压缩比超限；解压总量超限（ZIP64 本地头声明，不落海量数据）；条目数超限；空 ZIP 仍建根文件夹并完成；根目录同名追加后缀 + 任务名残留 `.zip`；同名文件 keepBoth；running 续跑；源节点/放置缺失与对象读取失败均 failed 不抛；默认连接缺失 failed 不抛；条目边界取消（putObject 首文件写入时取消：仅首文件提交、后续不处理、保持 cancelled/error「用户已取消」/resultNodeId null/进度<100）；最后一个条目期间取消不覆盖 cancelled；业务失败收尾遇并发取消不覆盖 cancelled；已完成/失败/已取消终态不可取消/重试且 execute 原样返回。
  - `apps/server/tests/webdav-worker.test.ts` 增至 11 用例：既有 zip+extract 用例的 extract 改走 `handleWorkerJob({name:"archive.extract"})`（保留 GET 断言）；新增 `archive.extract` 业务失败不抛并记 failed、数据库 select 故障注入时异常冒泡且任务保持 running/不写 failed。
  - 测试使用真实 PostgreSQL + memory-ports（内存存储/队列），不启 Redis/BullMQ；临时数据按用户与根子树清理，测试临时目录用 `mkdtemp`。

### 证据

- `bunx tsc -b packages/api` → 退出码 0。
- `cd apps/server && bunx tsc --noEmit` → 退出码 0。
- `bunx biome check packages/api/src/archives/extract.ts packages/api/src/archives/execute.ts apps/server/src/worker.ts apps/server/tests/archive-task-module.test.ts apps/server/tests/webdav-worker.test.ts` → 退出码 0，`Checked 5 files ... No fixes applied`（本机 Biome 直接 `--write` 无权限，按 03 同法手动对齐格式后只读复检通过）。
- `bun run test -- apps/server/tests/archive-task-module.test.ts apps/server/tests/webdav-worker.test.ts` → 退出码 0，2 文件 56 用例全部通过（archive 45 + worker 11）。
- `bun run test -- apps/server/tests` → 退出码 0，31 文件 382 用例全部通过（真实 PostgreSQL + 内存存储/队列端口；未启动 BullMQ 或真实 Redis）。
- `bun run tracker:check --dir task-and-object-deep-modules` → 退出码 0（提交前复核）。
- 合并 `integration/task-and-object-deep-modules`（tip `8ebbaa0`，含工单 05）到 ticket 分支：仅 `apps/server/src/worker.ts` 冲突，保留 `archive.extract` 归档模块分支、`sync.run` 同步模块分支与双方模块导入，并移除旧解压/旧同步遗留导入（`unzipper`、names/nodes/storage、`archiveTasks`、`getConnection`、`syncItems`/`syncTasks`、`eq`）；合并提交 `2ae3f3b`。合并后复核：`bunx tsc -b packages/api` 与 `cd apps/server && bunx tsc --noEmit` 退出码 0；biome 复检 5 文件退出码 0；`bun run test -- apps/server/tests` → 退出码 0，34 文件 426 用例全部通过。
- 按契约未在外部工作树运行 `turbo`/`bun run verify`/`build`、E2E 与冒烟；最终归档全链（E2E 05-archive、冒烟）证据在 06 收齐。

### 偏离、已知限制与交接

- `unzipper@0.12.5` 的 `Parse({forceStream:true})` 只会产出 `Directory`/`File`，不会产出 `SymbolicLink`（该库流式解析只读本地头，不读中央目录的 external attributes）。模块保留旧实现的 `entry.type === "SymbolicLink"` 防御分支，并以解析流桩注入 SymbolicLink 条目覆盖该分支；真实 ZIP 中的符号链接条目仍会被当作普通文件解压，与旧 `runExtractTask` 基线一致。若 06/后续需要真正拒绝符号链接，需要读中央目录 external attributes（本次按「保持原实现逻辑」未改）。
- 与旧实现一致，解压总量/压缩比上限依赖本地头声明的 `uncompressedSize/compressedSize`；使用 data descriptor 的 ZIP（部分流式打包器产出，本地头大小为 0）不会触发这两个上限。新增用例用带本地头大小的原始 ZIP 字节验证限额路径。
- 源节点缺失/已删除时的错误文案来自对象模块（「文件或文件夹不存在」/「资源已删除」）；无活跃放置保持旧文案「ZIP 文件内容不存在」。旧实现只检查放置、不清查源节点；本次按工单「源节点/放置缺失」要求补齐，均记为 failed 且不抛。
- 解压条目 `writeObject` 失败（`object_write_failed`）沿用旧行为记为业务失败（failed）；zip 结果对象上传失败仍按 03 契约作为基础设施异常上抛。
- 取消时对当前条目启动 `autodrain` 后立即停止并销毁 parser/源流，不等待整条读完；已创建的根目录与已提交文件保留、`resultNodeId` 不写（与契约 §7 一致）。
- 解压入口 `executeExtractTask` 仅经归档模块 `execute` 暴露；`runExtractTask` 已删除且无兼容转发。04 提交内 `runSyncTask` 与 `sync.run` 分支未改动；合并 05 后 `runSyncTask` 已由 05 删除、`sync.run` 委托 `createSyncTaskModule`。
- 未修改 `implementation-contract.md`、`biome.json`、`.gitignore`、`e2e-scope` 与其他工单文件。
