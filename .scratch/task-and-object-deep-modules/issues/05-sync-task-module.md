# 05: 同步任务深模块

**What to build:** 同步任务的创建、执行、暂停、恢复、取消与失败项重试由新的同步任务深模块负责。模块通过队列端口入队，拥有严格状态迁移与条件更新，执行时逐条目重读暂停或取消状态；对象定位、读取、流式哈希与目标对象放置登记使用对象模块。完成、失败、冲突计数从条目重算；目标已有不同内容对象时记录冲突且不覆盖，冲突不算失败。控制面路由与后台执行适配器只做协议与框架适配；删除旧的同步执行导出以及路由直接写库、直接入队的逻辑。队列契约与响应形状保持不变。

**Blocked by:** 03

Status: resolved

- [x] 同步任务的创建、暂停、恢复、取消、失败项重试与入队由同步任务模块负责；队列契约不变，入队失败时任务记为失败并返回稳定领域错误。
- [x] 状态规则收紧：只有排队或执行中的同步任务可暂停，只有已暂停可恢复，只有非终态可取消，只有失败的同步任务可重试失败项；所有状态写入使用条件更新或事务，暂停或取消后不会被收尾覆盖为已完成。
- [x] 生产执行入口是整任务执行；执行中每个条目边界重读任务状态，暂停或取消在边界生效；恢复后只处理待处理条目，重试只重置失败条目；业务失败记为任务失败并正常返回，基础设施异常抛出交给队列现有重试策略；进度只由模块写回。
- [x] 完成、失败、冲突计数每次由逐项状态重算后写回现有列；列表与详情读取面不变。
- [x] 目标已有相同校验和对象时复用目标对象并幂等登记放置，不产生重复活跃放置；目标已有不同内容对象时记为冲突、不覆盖目标；冲突不算失败，任务以已完成带冲突数收尾。
- [x] 源对象缺失或复制异常使对应条目失败；所有对象读取、写入、流式哈希与目标放置登记使用对象模块；旧同步执行导出删除且不保留兼容转发。
- [x] 路由与后台执行适配器不再直接写同步任务或条目表、不再直接入队；适配器只做鉴权、输入校验、列表详情查询、序列化与错误映射；响应形状不变。
- [x] 新增模块级用例覆盖暂停与恢复、取消与收尾竞争、重试失败项、计数重算、冲突不覆盖与放置幂等；测试使用真实数据库、内存存储与内存队列端口，不启动 Web 框架、队列进程或 Redis。
- [x] 既有同步相关集成与冒烟断言保持通过；最终全链证据在 06 收齐。

## Comments

### 实现（2026-12-15）

- 新增同步任务深模块 `packages/api/src/sync/`（`errors.ts`、`state.ts`、`commands.ts`、`execute.ts`、`index.ts`）与顶层转发 `packages/api/src/sync.ts`（`@cloudstorage/api/sync`）；工厂 `createSyncTaskModule({ db, storage, queue, now })` 暴露 `start/pause/resume/cancel/retryFailed/execute`，不依赖 Hono/oRPC/BullMQ/Redis 类型。
  - `start`：校验源/目标连接存在且不同；事务写入 `sync_tasks`（queued，total 为去重后的源活跃放置文件节点数）与按节点去重的 `sync_items`（pending）；入队 `sync.run` / `{ taskId }` / `sync_<taskId>`；入队失败条件更新为 failed + `后台任务队列不可用，请检查 Redis` + finishedAt/updatedAt，并抛 `queue_unavailable("后台任务队列不可用，请检查 Redis 配置")`。
  - `pause`/`resume`/`cancel`/`retryFailed`：严格状态矩阵 + 条件更新；`retryFailed` 在事务内只重置 failed 条目并重算 completed(copied)/failed=0/conflicts(conflict) 与进度。
  - **修复 resume/retryFailed 的 BullMQ jobId 去重 bug**：`resume` 与 `retryFailed` 使用唯一 `sync_<taskId>_<now 毫秒>`（旧实现复用 `sync_<taskId>`，会被 BullMQ 已完成/失败 job 去重导致恢复/重试后永不执行）；`start` 仍为 `sync_<taskId>`。
  - `execute`：仅 queued/running；queued 条件更新 running；条目边界重读状态，paused/cancelled 立即停止后续；只处理 pending；目标对象存在时按校验和比较（不一致→conflict 不覆盖、不登记放置；一致或无校验和→copied + `ensureTargetPlacement`）；目标对象不存在时 `readObjectByKey`→`writeObject`，复制后校验和不一致→conflict（目标已有写入内容、不登记放置）；条目异常→failed + 错误截断 500，数据库异常向上抛出；每次从条目状态重算计数/进度并写回；收尾 cancelled 原样返回、paused 只写回计数/进度、其余条件更新 `WHERE status IN ('queued','running')`，绝不覆盖 paused/cancelled。
- `packages/api/src/routers/storage.ts`：删除 `enqueueSync`/`createSyncTask`/`requireSyncTask` 与直接写同步表/入队；`sync.start/pause/resume/cancel/retryFailed` 与 `setDefault` 的 sync 分支统一委托模块并映射 `SyncError`（task_not_found/connection_not_found→notFound；invalid_connection→badRequest；status_not_allowed→conflict；queue_unavailable→internalError）；响应形状、审计、list/get/status 与只读窗口保持原位。
- `apps/server/src/worker.ts`：删除旧 `runSyncTask` 与仅其使用的导入；`handleWorkerJob` 的 `sync.run` 改为 `createSyncTaskModule(...).execute(taskId)`；保留 `runTrashCleanup`、`new Worker("cloudstorage"...)` 与 `archive.extract` 分支（04 负责），未改解压逻辑。
- 测试（真实 PostgreSQL + memory-ports，不启动 Hono/BullMQ/Redis）：
  - `apps/server/tests/sync-task-module.test.ts`（32 例）：start/入队载荷/连接错误/入队失败；pause/resume/cancel/retryFailed 状态矩阵与终态拒绝；并发取消；resume/retryFailed jobId 带时间戳且彼此不同（防去重）；execute 成功与 0 条目；目标已有相同校验和复用与放置幂等；目标无校验和旧语义；目标不同内容冲突不覆盖；复制后校验和冲突；源对象缺失/目标读取失败/写入失败/放置登记异常；错误截断 500；重试失败项后只复制剩余 pending；暂停/恢复边界与 finishedAt 维持；取消边界与最后条目取消不被覆盖为 completed；数据库异常冒泡。
  - `apps/server/tests/storage-sync-router.test.ts`（8 例）：start/resume/retryFailed/pause/cancel 响应形状与错误映射、审计、队列 jobId；list/get/status 读取面与只读窗口；setDefault(sync:true/false) 切默认事务、createdById=context.user.id、审计顺序与入队失败映射。
  - `apps/server/tests/sync-worker.test.ts`（4 例）：`handleWorkerJob` sync.run 成功分发、业务失败不抛、paused/failed 原样返回不执行、注入 DB 故障时异常冒泡且不写 failed。

### 验证命令与结果

- `bunx tsc -b packages/api` → 退出码 0。
- `cd apps/server && bunx tsc --noEmit` → 退出码 0。
- `bun run test -- apps/server/tests/sync-task-module.test.ts apps/server/tests/storage-sync-router.test.ts apps/server/tests/sync-worker.test.ts` → 退出码 0，3 文件 44 例通过（32+8+4）。
- 相关回归：`apps/server/tests/webdav-worker.test.ts`、`archives-router.test.ts`、`archive-task-module.test.ts`、`objects-module.test.ts` 与上述同步用例同轮运行 → 退出码 0，7 文件 119 例通过。
- 全量单测：`bun run test` → 退出码 0，51 个测试文件 618 例全部通过（180.75s）。
- `bunx biome check` 覆盖全部改动/新增文件（`packages/api/src/sync*`、`routers/storage.ts`、`worker.ts`、3 个同步测试文件）→ 退出码 0，无修复项。
- `bun run tracker:check --dir task-and-object-deep-modules` → 退出码 0。

### 已知限制与偏离

- **pause→resume 旧 worker 边界**：暂停后立即恢复时，旧 worker 在下一个条目边界可能读到 queued 而继续，与新 job 并行；本次不做运行代际隔离（无 schema 变更）。条目写入与放置登记幂等、计数从条目重算，但可能产生一次重复复制。
- **复制后校验失败已写入目标**：目标对象不存在、写入后实际哈希与 `item.checksum` 不一致时，目标对象已留下写入内容且不登记放置（条目记 conflict、任务 completed 带冲突）；重试/后续同步按“目标已有对象”重新校验，若内容仍不匹配则继续记冲突，不会自动覆盖。
- **冲突不覆盖仅覆盖“目标对象已存在且校验和不一致”**；复制后校验失败属于已写入后的已知边界，未做目标回滚/删除。
- **暂停/取消只在条目边界生效**：不中断进行中的对象流；取消时在途条目可能已完成并计入 copied（计数始终与条目状态一致），但任务保持 cancelled，收尾不覆盖。
- **无真实 Redis/BullMQ 集成测试**：模块与适配器测试使用内存队列端口；真实队列去重修复的端到端效果由既有冒烟/E2E 与 06 最终全链证据覆盖（本轮未启动 Web/API/Worker/Redis 测试栈，未运行 E2E 与冒烟）。
- **测试文件组织**：Worker 适配器用例单独放在 `apps/server/tests/sync-worker.test.ts`（未并入模块或路由文件）。
- **额外覆盖**：在工单列出的用例外补充了写入失败、放置登记异常与并发取消用例；未发现契约/响应/队列字段/数据库结构偏离。

### 代码评审修复更正（2026-12-15）

- **更正 jobId 规则（恢复冻结契约）**：上文「resume/retryFailed 使用唯一 `sync_<taskId>_<now 毫秒>`」的修复偏离 spec「任务标识规则保持不变」与契约 §4/§5「jobId 不变」。现更正为 `start`/`resume`/`retryFailed` 一律使用 `sync_<taskId>`；去重问题改在 `apps/server/src/services.ts` 的 `BullQueueAdapter.enqueue` 解决：传入 jobId 且同 id 既有 BullMQ job 状态为 `completed`/`failed` 时先 `remove` 再 `add`；`waiting`/`active`/`delayed` 保持 BullMQ 原生去重语义。暂停后恢复、失败后重试在不改 jobId 规则的前提下仍能真正重新执行。
- **测试与路由断言**：`apps/server/tests/sync-task-module.test.ts` 与 `apps/server/tests/storage-sync-router.test.ts` 中 resume/retryFailed 的 jobId 断言已改为 `sync_<taskId>`；保留「恢复与重试可再次入队」断言（每次调用都以同 id 重新入队，由适配器清理终态 job）。
- **错误分类更正**：`sync/execute` 的条目 catch 仅在 `isObjectError(error)` 时记条目 failed；数据库/基础设施异常（含 `ensureTargetPlacement` 的 DB 写入失败、`requireConnection` 的 DB 错误）向上抛出，不再吞成条目失败或任务失败。`apps/server/tests/sync-task-module.test.ts` 中「目标放置登记遇数据库故障」用例改为断言 `execute` 拒绝、条目保持 pending、任务保持 running 且未写 failed；原有对象读取失败/写入失败（`ObjectError`）用例仍按条目失败处理。`objects/content.hashStream` 的流错误包装为 `ObjectError("object_read_failed")`，因此目标流哈希失败仍属条目业务失败。
- **源放置扫描归位**：`sync.start` 改用对象模块 `listActiveFilePlacements(connectionId)` 查询源连接上 `status=active` 且节点未删除的 `{ node, placement }`，再按节点首次出现去重；条目全集、去重与顺序语义不变，`sync/commands.ts` 不再直接查询 `objectPlacements`/`driveNodes`。
- **真实 Redis 手工验证（临时脚本不提交）**：
  - 命令：在 `apps/server` 下运行临时脚本 `bun verify-bullmq.tmp.ts`（用后已删除）。脚本通过 `createServices({ ...ENV, REDIS_URL })` 构造 `BullQueueAdapter`，并创建临时 BullMQ `Worker` 消费同一队列 `cloudstorage`；为避开主工作区运行中的 dev worker 对 Redis DB 0 队列的争抢，验证使用 `REDIS_URL` 的 DB 15 隔离。先以 `jobId = sync_verify_<uuid>` 入队 `{ marker: "first" }`，待 Worker 执行且 job 状态为 `completed` 后，再以**同一 `jobId`** 入队 `{ marker: "second" }`。
  - 结果：退出码 0；第一次执行后 job 状态 `completed`、data.marker=`first`；第二次同 jobId 入队后 Worker 再次执行（`seen` 依次为 `sync_verify_...:first`、`sync_verify_...:second`，`executions=2`），最终 job 状态 `completed`、data.marker=`second`，`pass: true`。证明适配器清理同 id 的已完成 job 后，同一 jobId 的第二次入队确实重新执行。
  - 说明：数据库结构、队列名、载荷、jobId 规则均无变更；适配器清理逻辑只在既有 job 状态为 completed/failed 时 remove，waiting/active/delayed 仍走 BullMQ 原生去重。此前「无真实 Redis/BullMQ 集成测试」的限制由本次手工验证补充，模块测试仍使用内存队列端口。
