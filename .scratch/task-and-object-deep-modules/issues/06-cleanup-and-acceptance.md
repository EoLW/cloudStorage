# 06: 收尾清理与整链验收

**What to build:** 归档 ZIP、解压与同步深模块都落地后，删除剩余的重复对象辅助与旧执行导出，确认连接查询、只读窗口、配额与通用节点查询仍留在原位；对改动的工作区运行类型检查、lint 与模块测试，并按项目测试约定运行归档端到端段落与冒烟，证明真实入口在重构后仍可用。本 ticket 不引入新行为，只完成清理与验收证据。

**Blocked by:** 04, 05

Status: resolved

- [x] 全仓不再保留旧归档、解压、同步或缩略图执行导出及兼容转发；对象定位、子树遍历、ZIP 打包、缩略图路径与流式哈希只有对象模块一份实现。
- [x] 连接查询、只读窗口、配额、通用节点查询与文件空间提交路径未被迁入对象模块，原有调用约定不变。
- [x] 所有改动的工作区通过类型检查；lint 通过；模块测试通过，且模块测试不依赖 Web 框架、队列进程或 Redis。
- [x] 按项目测试约定运行归档端到端段落与冒烟，真实入口通过，并在 Comments 记录命令、退出码与证据。
- [x] 数据库结构、队列任务名与载荷、oRPC 与 HTTP 响应形状、ZIP 命名与缩略图路径没有非预期变化；没有新增数据库迁移。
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

### 代码评审修复补充（2026-12-15）

本工单**未关闭**，`Status` 保持 `ready-for-agent`，验收项与 `spec.md` 未改；以下为代码评审修复后的补充记录。

- **文档与契约同步**：`implementation-contract.md` 已更新 `PackZipRoot.name` 可选、同步 jobId 规则与 BullMQ 适配器终态清理、错误分类（`ObjectError`=业务失败，DB/基础设施普通异常上抛，`hashStream` 流错误归 `ObjectError`）、e2e-scope 实际映射与已知限制；issue 05 Comments 已追加 jobId 更正与真实 Redis 验证。
- **残留清理**：原型 HTML 已从 `packages/api` 下的原型目录移到 `.scratch/task-and-object-deep-modules/prototype/worker-object-unification.html`（`git mv`，空目录删除；全仓无旧路径引用）；`biome.json` 移除原型目录的独立排除规则（`.scratch` 已排除）；`.gitignore` 撤销「本地临时产物」段，`biome.json` 保留 `!_tmp`/`!tmp-list*.txt`；`routers/storage.ts` 末尾无引用的 `export { inArray }` 已删除。
- **重复实现与边界归位**：归档失败辅助（`tagInfra`/`isInfraError`/`isControlPlaneRejection`/`markFailed`）集中到 `packages/api/src/archives/failure.ts`，`zip.ts` 与 `extract.ts` 共用；`truncateTaskError` 移到 `packages/api/src/lib/task-errors.ts`，archives 与 sync 的 state/execute 共用，sync 不依赖 archives；`sync.start` 的源放置扫描改走对象模块 `listActiveFilePlacements(connectionId)`，不再直接查询 `objectPlacements`/`driveNodes`。
- **错误分类与测试**：`objects/content.hashStream` 流错误包装为 `object_read_failed`；`objects/zip.packZip` 预检直接调用 `statObjectByKey`、不再二次包装普通 DB/连接/`adapterFor` 错误，`readObjectByKey` catch 直接 `fail(error)`；`archives/zip` 仅在 `isObjectError` 时记业务失败（`pack_aborted` 返回当前行，其余 `ObjectError` → failed），普通/基础设施异常上抛；`sync/execute` 仅 `isObjectError` 记条目 failed。`sync-task-module.test.ts` 放置 insert DB 故障用例改为断言 execute 拒绝、条目保持 pending、任务不写 failed；`archive-task-module.test.ts` 新增 zip 预检 `adapterFor` 抛普通 Error 的上抛用例与 stat 适配器错误按业务失败记 failed 用例。
- **术语与小修**：按 GLOSSARY 统一新增代码/测试/工单中的归档术语为「归档任务」「解压归档」等（技术词「压缩比」保留，`spec.md` 未改；issue 04 标题改为「解压归档迁入归档深模块」）；`ArchiveErrorCode` 新增 `create_failed`，路由映射 `internalError`，文案为「归档任务创建失败」/「解压归档创建失败」。
- **e2e-scope 实际映射**：`packages/api/src/archives.ts`/`archives/**`/`sync.ts`/`sync/**` → `05-archive`；`packages/api/src/objects.ts`/`objects/**` 本次未单独映射，继续全量兜底 `all`；`apps/server/src/data-plane.ts` 等保持既有 `03-upload`/`08-domain-free-proxy`/`10-upload-recovery` 映射（本次不扩范围）；`packages/api/src/routers/storage.ts` 由 `storage` 规则独立映射 `07-admin-storage`。`tests/tools/e2e-scope.test.ts` 32 例通过。
- **已知限制补充**：
  - 归档任务 cancel 后立即 retry 时，旧执行面可能在新任务 queued 状态下继续到下一个条目边界并与新 job 并行（无运行代际隔离、无 schema 变更；可能多产出一个结果节点或重复解压产物），与 sync pause→resume 同类。
  - 真实 ZIP 符号链接条目沿用旧基线：`unzipper@0.12.5` 的 `Parse({ forceStream: true })` 不产出 `SymbolicLink`（流式解析只读本地头，不读中央目录 external attributes），防御分支用解析流桩测试（详见 04 Comments）。
  - ZIP 提交期取消可能留下已提交结果节点/孤儿对象（任务仍保持 cancelled、`resultNodeId` 不写）；extract 取消/失败后已创建的部分目录与文件保留。
- **本次代码评审修复验证（工作树内，未跑 turbo/verify/build/E2E）**：
  - `bunx tsc -b packages/api` → 退出码 0。
  - `cd apps/server && bunx tsc --noEmit` → 退出码 0。
  - `bun run lint` → 退出码 0（`Checked 493 files in 2s. No fixes applied.`）。
  - `bun run test -- apps/server/tests` → 退出码 0（34 文件 428 例全部通过）。
  - `bun run test -- tests/tools/e2e-scope.test.ts` → 退出码 0（32 例通过）。
  - `bun run tracker:check --dir task-and-object-deep-modules` → 退出码 0（扫描 1 个功能目录、7 个文件）。
  - 真实 Redis 手工验证见 05 Comments「代码评审修复更正」：同 jobId 第二次入队经适配器清理已完成 job 后由临时 Worker 再次执行（退出码 0，`executions=2`）。

### 最终验收（2026-12-15，验收子智能体 verify-06）

主工作区 `D:\ProgramsData\works\cloudstorage`，分支 `integration/task-and-object-deep-modules`，验收起点 `c1626e4`；`bun install` 退出码 0（`Checked 538 installs across 666 packages (no changes)`）；起点 `git status --short` 仅既有未跟踪 `_tmp/`、`tmp-list.err.txt`、`tmp-list.out.txt`。测试栈命令：`$env:TEMP='D:\tmp'; $env:TMP='D:\tmp'; $env:TMPDIR='D:\tmp'; bun run dev`（同时启动 Web :3001 / API :3000 / Worker；就绪判定 `/health` 200 `{"status":"ok","database":true,"redis":true,"storage":true,"queue":true}`、Web `/` 200）。

#### 完整验证链

- 修复前（无测试栈）`bun run verify` → 退出码 0，6/6 步、230.3s：工单检查 3.5s（扫描 8 个功能目录、75 个文件）；只读 lint 8.2s（`Checked 493 files in 4s. No fixes applied.`）；类型检查 3.7s；单元测试 192.1s（`Test Files 51 passed (51)`、`Tests 639 passed (639)`）；构建 16.2s（6/6 任务，server 4 文件 2.21 MB + Next.js 22 页）；文档链接 6.7s（26 文件、21 条相对链接）。
- 收口树（含 `a6c698e` 与 `biome.json` 忽略行）`bun run verify` → 退出码 0，6/6 步、215.2s：工单 3.4s、lint 8.9s（`Checked 493 files in 4s. No fixes applied.`）、类型 3.7s、单测 192.0s（51 文件/639 例）、构建 3.8s（6/6 缓存；web/server 已在同树前一次 verify 中完成构建，14.2s）、文档链接 3.4s。
- 运行期数据说明：E2E reset 与冒烟会在 gitignored 根 `storage/` 生成测试对象（本次验收开始时该目录不存在）；其中 Markdown 对象会被 biome 当普通文档检查，故最终 `verify` 前清理了本次运行期测试数据，未提交任何运行期产物。

#### 归档端到端（`bun run verify:e2e -- 05-archive`）

1. 首次（默认环境）→ 退出码 1，1 failed：`getByText('压缩完成')` 60s 超时。Worker 日志：`任务失败 archive.zip jobId=archive_7ee931651be740b7bdfd582f40738d10 EPERM: operation not permitted, mkdtemp 'C:\Users\CHENYU~1\AppData\Local\Temp\cloudstorage-zip-XXXXXX'`。根因是环境：归档临时目录用 `os.tmpdir()`（`main` 基线 `apps/server/src/worker.ts:105` 相同，非本次回归），本机 DSH 下后台进程继承的用户 Temp 不可写；按 TESTING.md 的 Windows 约定以 `TEMP/TMP/TMPDIR=D:\tmp` 启动测试栈后 ZIP 通过。
2. 第二次（带 `D:\tmp`）→ 退出码 1，1 failed：`getByText('解压完成')` 60s 超时。DB 中任务 `2ca09ddac43045f4be154a008e53e1f4` 为 `extract/completed/100`，`result_node_id` 指向已创建的解压目录 `archive-1797292282935`（内含 `压缩内容.txt`）；Playwright trace 显示解压任务创建于 23:51:26.700、完成于 26.744，而创建后首次 `archives/list` 于 26.710 发出、约 26.753 返回时已为 `completed`。根因是既有前端竞态：`apps/web/src/components/drive/archive-tasks.tsx` 仅在“先观测到 active、后观测到 completed”时弹提示并刷新文件列表；首次观测即 completed 时不提示也不刷新（该组件与 `main` 无差异）。重跑一次即通过（`1 passed (13.8s)`，退出码 0），确认偶发。
3. 修复：提交 `a6c698e` `fix(web): 归档任务首次观测即完成时仍提示并刷新列表`。首次加载只记录既有任务；之后新出现或状态变化的 completed/failed 任务都提示并刷新。仅改 `archive-tasks.tsx`（+15/-9），不动 API/DB/队列。
4. 修复后连续 3 次 `bun run verify:e2e -- 05-archive` 均退出码 0、`1 passed`：用例 13.0s / 12.5s / 9.7s（总计 `E2E 通过` 21.9s / 21.2s / 18.4s）。断言链：已开始后台压缩 → 压缩完成 → `archive-<ms>.zip` 出现 → 下载文件前两字节 `PK` → 解压到新文件夹 → 解压完成 → 解压目录出现 → 进入后见 `压缩内容.txt`。
5. 重预检每次通过：PostgreSQL 16.16（数据库 cloudstorage，已应用 2 个迁移）、Redis PING、API `/health` 正常、Web 首页可访问、`BullMQ Worker 在线（队列 cloudstorage，1 个连接）`。

#### 功能冒烟（`bun run smoke`）

- 首次 `$env:SMOKE_PASSWORD='E2eReset12345'; bun run smoke` → 退出码 1：`auth/login 401 用户名或密码错误`。原因：05-archive 的 `ensureLoggedIn` 会走强制改密，E2E reset 后创始人密码由 `E2eReset12345` 变为 `E2ePass12345`；DB 直测 `E2eReset12345`→401、`E2ePass12345`→200（`must_change_password=false`）。
- 第二次 `$env:SMOKE_PASSWORD='E2ePass12345'; bun run smoke` → 退出码 0（7.0s，`功能冒烟测试全部通过`）。关键步骤：登录成功；创建测试目录与文本文件；收藏/最近使用/搜索；删除进回收站、恢复与重名处理；分享密码、访客会话与文件夹 ZIP；异步 ZIP 压缩完成；异步解压完成、得到 1 个项目；缩略图端点 200；WebDAV `MKCOL/PUT/GET/COPY/MOVE/LOCK/UNLOCK/DELETE`；邀请（临时密码）与删除管理员；审计日志 29 条、CSV 可导出；存储状态 `readOnly=false`、连接 1 个、已用 580 字节；设置/审计保留 180 天/健康 `{"web":true,"database":true,"redis":true,"storage":true,"queue":true}`。

#### 第 5 项核对（无结构/契约漂移）

- 数据库：`git diff --stat main...HEAD -- packages/db`、`git diff --name-status main...HEAD -- packages/db` 均为空；磁盘仍只有既有 2 个迁移（`20261203101045_tiny_mandroid`、`20261207112047_loose_kitty_pryde`）；verify 轻预检“已应用 2 个迁移”。
- 队列：`apps/server/src/worker.ts` 分发名与 main 完全一致（`git show main:apps/server/src/worker.ts`）：`mail.send`、`archive.zip`、`archive.extract`、`sync.run`、`thumbnail.generate`、`cleanup.trash`、`cleanup.audit`、`cleanup.uploads`；载荷仍为 `{taskId}`（archive.zip/archive.extract/sync.run）、`{nodeId}`（thumbnail.generate）、`{}`（cleanup.*）、邮件消息体（mail.send）。
- jobId：`archive_${taskId}`、`extract_${taskId}`、`sync_${taskId}`（创建/恢复/重试同规则；05 已恢复 `sync_<taskId>`）、归档失败重试 `${type}_${id}_${at.getTime()}`。`apps/server/src/services.ts` 的 `BullQueueAdapter.enqueue` 在带 jobId 入队前只清理 `completed`/`failed` 的同 id job，`waiting/active/delayed` 保留 BullMQ 原生去重；真实 Redis 验证见 05 Comments（同 id 再次入队 `executions=2`）。
- oRPC/HTTP 形状：归档 `create`/`extract`/`retry` → `{ task: toArchiveTaskInfo(...) }`、`list` → `{ items }`、`cancel` → `{ ok: true }`（与 main 逐项一致）；同步仍经 `routers/storage.ts` 返回 `{ task: toSyncTaskInfo(...) }` 等原形状（仅委托深模块）；数据面 `Content-Disposition` 仍为 `...; filename*=UTF-8''...`，单文件 `${node.name}.zip`、整盘 `download.zip`、分享 `${target.name}.zip`（与 main 相同）。
- ZIP 命名：归档默认 `archive-${Date.now()}.zip`（`archives/commands.ts:74`）；解压结果名为 ZIP 名去 `.zip`（空名回退 `extract-<ms>`）；E2E 实测 `archive-1797292282935.zip`（175 B，PK 头）。
- 缩略图路径：`<storage.rootDir>/.thumbnails/<nodeId>.webp`（`objects/thumbnail.ts` 的 `thumbnailPathFor`）；`apps/server/src/services.ts` 的 `removeThumbnail` 复用该函数，与 main 的 ``join(rootDir, ".thumbnails", `${nodeId}.webp`)`` 一致；冒烟缩略图端点 200。
- 验证方式：上述 `git diff`/`git show`/`git grep` 核对，加 `bun run verify`（51 文件/639 例）、`verify:e2e -- 05-archive`、`smoke` 真实入口验证。

#### 收口附加改动

- `a6c698e`：见上（既有归档提示竞态修复）。
- `biome.json`：`files.includes` 新增 `!.tmp-probe`（紧邻 `!_tmp`）。验收期间主工作区出现外部并行探针目录 `.tmp-probe/prod-*.mjs`（非本任务产生、未提交、未删除；后来已自行消失），未被忽略时会使 `bun run lint` 报 9 个错误；忽略后 lint 恢复 `Checked 493 files`。

#### 已知限制（承接并复核）

- 归档任务 cancel 后立即 retry：旧执行面可能在新任务 `queued` 状态下继续到下一个条目边界并与新 job 并行（无运行代际隔离、无 schema 变更；可能多出结果节点或重复解压产物），与 sync pause→resume 同类。
- 同步任务 pause 后立即 resume：旧 worker 在下一个条目边界可能仍看到 `queued` 而继续，与新 job 并行；条目写入与放置登记幂等、计数从条目重算，但可能产生一次重复复制。
- ZIP 提交期取消可能留下已提交结果节点/孤儿对象（任务保持 `cancelled`、`resultNodeId` 不写）；extract 取消/失败后已创建的部分目录与文件保留。
- 真实 ZIP 符号链接沿用旧基线：`unzipper@0.12.5` 的 `Parse({ forceStream: true })` 不产出 `SymbolicLink`，防御分支由解析流桩测试覆盖（详见 04 Comments）。
- e2e-scope 实际映射：`archives.ts`/`archives/**`/`sync.ts`/`sync/**`/`routers/archives.ts`/`components/drive/archive-tasks.*` → `05-archive`；`packages/api/src/objects.ts`/`objects/**` 未单独映射，走 `E2E_SCOPE_FALLBACK` 全量 `all`（`'packages/api/src/objects/zip.ts' | bun run e2e:scope --stdin` → 需要全部 10 段）；`routers/storage.ts` 仍由 `storage` 规则映射 `07-admin-storage`。
- 验收环境注意（非代码缺陷）：(1) Worker 归档临时目录用 `os.tmpdir()`（main 基线相同），本机 DSH 下需以 `TEMP/TMP/TMPDIR=D:\tmp` 启动测试栈，否则 ZIP 任务 `EPERM mkdtemp`；(2) E2E/冒烟会在 gitignored 根 `storage/` 留下运行期测试对象，其中 Markdown 文件会影响随后的 `bun run lint`/`verify`，建议先跑 `verify` 再起测试栈，或收口前清理测试数据（本次已清理）；(3) E2E 后创始人密码为 `E2ePass12345`，冒烟需使用该密码。

#### 最终结论

工单 01–06 全部 `resolved`，`spec.md` 置 `resolved`。第 4 项：`verify:e2e -- 05-archive`（修复后连续 3 次退出码 0、`1 passed`）与 `smoke`（退出码 0、全部步骤通过）均经真实入口通过；第 5 项：数据库/迁移、队列任务名与载荷、jobId、oRPC/HTTP 响应形状、ZIP 命名、缩略图路径逐项核对无预期外变化。唯一实现补充是验收中发现的既有归档提示竞态修复 `a6c698e`，以及外部探针目录的 biome 忽略行；无其他生产行为变更。
