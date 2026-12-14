# 03: 归档任务深模块：ZIP 全路径

**What to build:** 建立归档任务深模块，由它负责 ZIP 归档任务的创建、取消、重试、入队与整任务执行。模块拥有合法状态迁移并用条件更新或事务保护并发写入，自行通过队列端口入队；执行时通过对象模块打包，并在每个条目边界重新读取任务状态。控制面路由与后台执行适配器只做协议与框架适配；删除旧的 ZIP 执行导出以及路由中直接写任务表、直接入队的逻辑。队列任务名、载荷、任务标识规则与响应形状保持不变。

**Blocked by:** 01, 02

Status: resolved

- [x] ZIP 归档任务的创建、取消、重试与入队由归档任务模块负责；队列契约不变，入队失败时任务记为失败并返回稳定领域错误。
- [x] 状态规则收紧：只有非终态任务可取消；只有失败或已取消的归档任务可重试；已完成任务不能取消或重试；所有状态写入使用条件更新或事务，取消与收尾竞争不会把已取消写成已完成。
- [x] 生产执行入口是整任务执行；执行中在每个条目边界重读任务状态，取消在边界生效；任务内业务失败记为失败并正常返回，基础设施异常抛出交给队列现有重试策略；进度只由模块写回。
- [x] 执行使用对象模块的 ZIP 打包与对象定位；ZIP 命名、归档结果提交与响应形状保持现状；旧 ZIP 执行导出删除且不保留兼容转发。
- [x] 路由与后台执行适配器不再直接写归档任务表、不再直接入队、不再直接读写对象；路由只做鉴权、输入校验、列表详情查询、序列化与错误映射。
- [x] 新增模块级用例覆盖创建与入队、取消、重试规则、取消与收尾竞争、业务失败不触发队列重试与基础设施异常传播；测试使用真实数据库、内存存储与内存队列端口，不启动 Web 框架、队列进程或 Redis。
- [x] 既有 ZIP 归档相关集成、冒烟与端到端路径保持通过；最终归档全链证据在 06 收齐。

## Comments

- 2026-12-15 实现子智能体 impl-03（ticket 分支 `ticket/03-archive-zip`，基于 `integration/task-and-object-deep-modules` tip `51db2f5`，含对象模块写入源流错误转发；按 03 范围实现，解压执行留给 04）。

### 交付

- 归档任务深模块：新增 `packages/api/src/archives/`（`errors.ts` 稳定错误码与 `ArchiveError`/`isArchiveError`；`state.ts` 非终态判定、任务读取与错误截断；`commands.ts` `createZip`/`createExtract`/`cancel`/`retry`；`execute.ts` 整任务入口与 queued→running；`zip.ts` ZIP 执行；`index.ts` 工厂与类型）及顶层转发 `packages/api/src/archives.ts`（`@cloudstorage/api/archives`）。导出与契约 §3 一致：`createArchiveTaskModule({db,storage,queue,now})`、`ArchiveTaskModuleDeps`/`ArchiveTaskModule`、`ArchiveError`/`isArchiveError`/`ARCHIVE_ERROR_CODES`。
  - 创建：zip 先 `isWriteBlocked`（`read_only`）→ 逐节点 `getNodeById`（缺失/软删 `node_not_found`，文案「文件或文件夹不存在」）→ 名称 trim/补 `.zip`/`validateNodeName`（其错误包为 `invalid_name`）→ 任务 id 为 `crypto.randomUUID().replace(/-/g,"")`、`queued/0`、`parentId` 取首节点；extract 校验活跃文件且名以 `.zip` 结尾（非文件/非 ZIP 为 `invalid_source`「只能解压 ZIP 文件」），名称取去后缀或 `extract-<now ms>`，写 `sourceNodeId/parentId`。入队 `archive.zip/{taskId}/archive_<taskId>` 或 `archive.extract/{taskId}/extract_<taskId>`；入队失败条件更新「仍为 queued」的任务为 `failed`、`error="后台任务队列不可用"`、`finishedAt/updatedAt=now`，抛 `queue_unavailable`「后台任务队列不可用，请检查 Redis 配置」。
  - 取消：所有权（任务不存在或 userId 不符 → `task_not_found`「任务不存在」）；仅 queued/running；条件更新 `WHERE id=? AND status IN ('queued','running')` 置 `cancelled/error="用户已取消"/finishedAt/updatedAt`；终态与条件未命中重读后一律抛 `status_not_allowed`「任务已结束，不能取消」，不做幂等成功，不覆盖终态。
  - 重试：所有权同上；仅 failed/cancelled；条件更新置 `queued/progress 0/error null/finishedAt null/updatedAt`；jobId 为 `<type>_<taskId>_<now 毫秒>`（zip/extract 各自任务名）；其他状态抛 `status_not_allowed`「只有失败或已取消的任务可以重试」；入队失败同创建。
  - 执行：仅 queued/running 进入，其他状态原样返回，缺失返回 null；queued 条件更新 `running/progress 5`，running 续跑不重置进度且进度只增不减。ZIP 走对象模块 `packZip({roots: nodeIds.map(id=>({id})), shouldContinue, onProgress, onSkipped})}`，`shouldContinue` 每边界重读任务状态（仅 queued/running 为 true），进度按 `min(90, 10+floor(processed/max(1,total)*80))` 单调条件写回（`WHERE status IN ('queued','running')`），完成 100。打包到 `mkdtemp` 临时目录后：`getDefaultConnection`（缺失 → 业务失败「尚未配置默认存储连接」）→ `generateObjectKey("zip")` → 对象模块 `writeObject`（流式 SHA-256、`application/zip`、stat 大小）→ 提交前重读（非活动状态直接返回、不提交结果节点）→ `FileSpace.commitFile(keepBoth)` → 条件更新 `completed/100/resultNodeId/error null/finishedAt`，未命中重读返回；`finally` 清理临时目录。
  - 业务失败 vs 基础设施：`object_read_failed`（预检/打包/流读取失败）、其他打包错误、缺默认连接、提交跳过「ZIP 文件保存被跳过」、提交业务拒绝 → 条件更新 `failed`（错误截断 500）并正常返回，未命中不覆盖 cancelled；`pack_aborted` 返回当前行不记失败；`writeObject` 的 `object_write_failed`、数据库错误（含条件回调内 DB 错误）向上抛出。模块内数据库调用打标以区分基础设施异常，不导入 oRPC/BullMQ/ioredis/ApiContext。
- 路由 `packages/api/src/routers/archives.ts`：只保留鉴权、输入校验、`list` 查询、`toArchiveTaskInfo` 序列化与 `ArchiveError`→ORPC 映射（`task_not_found/node_not_found/invalid_source`→`notFound`；`invalid_name`→`badRequest`；`read_only`→`forbidden`；`status_not_allowed`→`conflict`；`queue_unavailable`→`internalError`）；`create/extract/cancel/retry` 全部委托模块，响应形状不变（`{task}` / `{ok:true}` / `list {items}`）；解压创建已迁入模块；删除无用的 `eq` 再导出、直接写任务表、直接入队、节点/只读查询与 `validateNodeName` 导入。
- Worker `apps/server/src/worker.ts`：新增并导出 `handleWorkerJob(deps,{name,data})` 作为唯一分发入口，`startWorker` 仅调用它；保留 `new Worker("cloudstorage"` 字面量、`runTrashCleanup` 导出与 `cleanup.*`/`mail.send`/`thumbnail.generate`；`archive.zip` → 归档模块 `execute`；`archive.extract` 暂留旧 `runExtractTask`、`sync.run` 暂留旧 `runSyncTask`（分支处注释标明 04/05 迁移）；删除 `runZipTask` 导出、`isSkippableObjectError` 与 ZIP 专用旧逻辑，移除不再使用的 fs/archiver 导入。
- 测试：
  - 新增 `apps/server/tests/archive-task-module.test.ts`（28 用例）：创建 zip（默认/自定义名、trim/补后缀、入队载荷与 jobId、任务行、只读、非法名、节点缺失/已删、入队失败）、创建 extract（去后缀/空名回退、载荷/jobId、非法源/缺失/只读、入队失败）、取消（queued/running 成功、终态矩阵、所有权、并发取消唯一成功）、重试（failed/cancelled 重置与三类 jobId、非可重试矩阵、所有权、入队失败、并发重试唯一成功）、ZIP 执行（成功：ZIP 内容/命名、结果节点/placement、流式 SHA-256 校验、进度快照 running 5→50、resultNodeId/finishedAt；running 续跑；终态原样返回与缺失 null；getObject 包装内在条目边界取消；putObject 包装内结果上传期间取消不建结果节点；源对象缺失业务失败；业务失败收尾遇并发取消不覆盖 cancelled；已删除/无放置跳过、全部跳过产出空 ZIP；缺默认连接业务失败；结果 putObject 失败抛 `object_write_failed` 且任务保持 running/未写 failed）。
  - 新增 `apps/server/tests/archives-router.test.ts`（8 用例）：create/extract/cancel/retry/list 响应形状与委托入队、错误码映射（`invalid_name/node_not_found/invalid_source/read_only/status_not_allowed/task_not_found/queue_unavailable`）、list 只返回当前用户并按创建时间排序、终态/所有权拒绝。
  - 更新 `apps/server/tests/webdav-worker.test.ts`（9 用例）：zip 用例改为 `handleWorkerJob({name:"archive.zip"})`（extract 仍直接调用旧 `runExtractTask`）；新增业务失败不抛错并记 failed、结果 putObject 失败冒泡且不写 failed 两个适配器用例。

### 证据

- `bunx tsc -b packages/api` → 退出码 0。
- `cd apps/server && bunx tsc --noEmit` → 退出码 0。
- `bunx biome check packages/api/src/archives.ts packages/api/src/archives packages/api/src/routers/archives.ts apps/server/src/worker.ts apps/server/tests/archive-task-module.test.ts apps/server/tests/archives-router.test.ts apps/server/tests/webdav-worker.test.ts` → 退出码 0，`Checked 12 files ... No fixes applied`（本机 Biome 直接 `--write` 忽略路径，改用 `check --write --stdin-file-path` 对齐后只读复检通过）。
- `bun run test -- apps/server/tests/archive-task-module.test.ts` → 退出码 0，28 passed。
- `bun run test -- apps/server/tests/archives-router.test.ts` → 退出码 0，8 passed。
- `bun run test -- apps/server/tests/webdav-worker.test.ts` → 退出码 0，9 passed。
- 合并集成 tip `51db2f5`（fast-forward）后：`bun run test -- apps/server/tests` → 退出码 0，31 文件 363 用例全部通过（真实 PostgreSQL + 内存存储/队列端口；未启动 BullMQ 或真实 Redis）；同轮类型检查与只读 lint 均退出码 0。
- 按契约未在外部工作树运行 `turbo`/`bun run verify`/`build`、E2E 与冒烟；最终归档全链（E2E 05-archive、冒烟）证据在 06 收齐。
- `bun run tracker:check --dir task-and-object-deep-modules` → 退出码 0（提交前复核）。

### 偏离、已知限制与交接

- 解压执行仍留给工单 04：模块 `execute` 对 extract 任务原样返回（`execute.ts` 注释标明接入点）；worker 的 `archive.extract` 仍走旧 `runExtractTask`（旧执行未使用条件更新，04 迁移前解压取消/收尾竞争仍按旧行为）；解压「创建」已迁入模块、路由已委托。04 需在 `execute.ts` 接入 extract 执行并新增 `extract.ts`、改 worker 分发、删除 `runExtractTask` 导出并把 webdav-worker 的 extract 用例改用模块/适配器；`createExtract` 已按契约可用。
- 同步执行仍留给工单 05：`runSyncTask` 保持私有旧实现，经 `handleWorkerJob` 的 `sync.run` 分支调用；05 迁移时改该分支并删除旧函数与对应导入。
- `packZip` 沿用 02 行为，无旧 20_000 条目截断（保留 1000 层深度保护）；归档 ZIP 命名/条目顺序完全由对象模块决定（根文件夹无目录条、按节点名生成路径）。
- 已知限制（与契约 §7 一致，写入 06）：取消恰发生在结果提交（`commitFile`）期间可能留下已提交结果节点（任务仍保持 cancelled、`resultNodeId` 不写）；结果上传期间取消（提交前重读命中）时已上传结果对象成为孤儿、不清理；取消/失败后已创建的部分结果保留。`pack_aborted` 仅在重读任务已离开 queued/running 时出现，按「不写 failed、返回当前行」处理。
- `handleWorkerJob` 对格式异常（缺少 `data`）的任务会把 taskId 取为字符串 `"undefined"` 并静默返回 null，不再像旧 `runZipTask` 那样访问 `job.data.taskId` 抛 TypeError；正常 BullMQ 载荷（`{taskId}`/`{nodeId}`）不变。`archive.zip` 队列任务名、载荷、jobId 与任务 id 规则未变。
- 未修改 `implementation-contract.md`、`biome.json`、`.gitignore`、`e2e-scope` 与其他工单文件；测试临时数据每用例自建并按用户/根子树清理。
