# 05: 迁入五个写方法，删除旧处理闭包

**What to build:** 建目录、上传、删除、复制与移动改由协议模块编排：仍委托文件空间完成覆盖进回收站、软删与移动语义；只读窗口、按声明长度查配额、审计与条件请求的行为不变。服务层原来的 Hono 处理闭包删除，只保留路由注册与转发，注册函数的签名不变。

Blocked by: 04

Status: resolved

- [x] 五个写方法由模块编排，文件空间的事务与写语义不变。
- [x] 只读窗口、配额预检、条件请求、审计动作名与现在一致。
- [x] 服务层旧处理闭包已删除，剩余代码只做路由注册与转发；注册签名不变。
- [x] 模块不导入服务层的流式读取实现或服务容器，相关能力改为端口注入。
- [x] 现有 WebDAV 集成测试与端到端断言不改且通过。
- [x] 新增写路径的进程内协议用例：建目录、上传覆盖、删除、复制、移动。

## Comments

### 2026-12-15 实现与验证（impl-05）

实现：

- `packages/api/src/webdav/write.ts`（新增）：MKCOL/PUT/DELETE/COPY/MOVE 五个写方法从服务层闭包迁入协议模块，由模块编排；文件空间事务与写语义（覆盖进回收站、软删、移动/复制、配额、缩略图/队列）仍全部委托 `FileSpace`。
  - 公共门顺序保持：`createFileSpace(context)` → `isWritable()` 403 `文件空间正在同步，暂时处于只读状态` → `checkWriteLock`（锁存储缺失 500 `Redis 不可用，无法安全执行 WebDAV 写操作` / 读取异常 500 `Redis 不可用，无法校验 WebDAV 锁` / 命中 423 `资源已被锁定`）→ 各方法业务校验。提前错误不 drain 请求体，保持现状。
  - MKCOL：`parentForSegments` → 缺名 400 / 已存在 405 / 缺父 409 → `createFolder` → 审计 `{method, path, name}` → 201。
  - PUT：顺序与流式写入保持——`parentForSegments` → 缺名 400 / 目标是文件夹 405 / 缺父 409 → If-None-Match `*` 412 / If-Match（无目标、不匹配、`*`）412 → `validateNodeName` → `contentLength = Number(header ?? 0)` → 无请求体 400 → 默认连接缺失 500 `尚未配置默认存储连接` → `assertUploadAllowed` 按声明长度预检 → `adapterFor(connection).putObject` 流式写入并边写边算 SHA-256（保持 `source:{kind:"object"}`，未改走 bytes 分支）→ put 失败删对象并 500 `写入对象失败：<message>` → `finalSize = contentLength > 0 ? contentLength : written` → `commitFile({conflict:"overwrite", source:{kind:"object",...}})` → skipped 500 `文件保存失败` → 审计 `{method, path, size}` → `existing ? 204 : 201`。
  - DELETE：`resolvePath` 缺失 404 → `moveToTrash` → 审计 `{method, path, name}` → 204。
  - COPY/MOVE：Destination 缺失 400 `缺少 Destination`；URL 解析/越界 400（沿用工单 06 前行为）；源缺失 404；目标缺名 400；目标缺父 409；Overwrite 缺省 T、仅 F 禁止（目标已存在 412 `目标已存在`）；MOVE 同路径 403 `源路径与目标路径相同`、进自身子树 409 `不能把文件夹移动到自身子目录中`；委派 `fileSpace.copy/move`；审计 `{method, from, to}`；按写入前 `destination.existing` 返回 204/201。顺序保持锁门 → Destination → 源 404 → 目标父 409 → Overwrite 412。
- `packages/api/src/webdav/errors.ts`（新增）：把原 `mapOrpcErrorToResponse` 语义迁入模块——BAD_REQUEST 400 / UNAUTHORIZED 401 + WWW-Authenticate 固定 challenge（正文 `需要 WebDAV 认证`、`text/plain; charset=utf-8`）/ FORBIDDEN 403 / NOT_FOUND 404 / CONFLICT 409 / TOO_MANY_REQUESTS 429 / 其他 ORPC 与未知错误 500（`error.message || "服务器内部错误"`）；其余错误响应为 `text/plain; charset=UTF-8`。工单 07 再改为共享状态表。
- `packages/api/src/webdav/ports.ts`：`WebdavProtocolDeps` 最终形状为 `{ streamFile, createFileSpace: (context: WebdavRequestContext) => FileSpace, audit: (context, entry: { action:"webdav.write", resourceType:"node", resourceId, metadata }) => Promise<void>, lockStore?: LockStore | null }`；时钟不单设端口，随 `context.now` 传入文件空间（接入层注入 `createFileSpace(context)`，测试显式传 `now: context.now`）。
- `packages/api/src/webdav/handler.ts`：`textResponse` 移到 `errors.ts`；在 UNLOCK 后按 `isWebdavWriteMethod` 分派给 `handleWebdavWrite`，其余未支持方法仍 405。未导入 Hono、Redis 客户端、apps/server 或服务容器；`@orpc/server` 仅用于领域错误类型。
- `apps/server/src/webdav.ts`：删除 MKCOL/PUT/DELETE/COPY/MOVE 闭包与旧 `mapOrpcErrorToResponse`；只剩 Basic/凭据/管理员/lastUsedAt/createUserContext 认证、`unauthorized`、端口构造（真实 `createFileSpace`、`writeAudit`、`createWebdavLockStore`、`streamNodeContent`）并 `protocol(c.req.raw, context)` 转发、`registerWebdav(app, deps)` 的 11 方法两条 `app.on` 路由注册与 `resolveForwardedPrefix` re-export。签名与注册方式不变，未改成 `app.all`。
- `scripts/lib/e2e-scope-map.ts`：webdav 规则 patterns 追加 `apps/server/src/webdav-lock-store.ts`、`packages/api/src/webdav.ts`、`packages/api/src/webdav/**`，改新模块仍命中 `06-webdav` 而非全量兜底；未改动 `tests/tools/e2e-scope.test.ts` 断言。
- 既有测试仅补充端口桩：`webdav-protocol.test.ts`、`webdav-lock-protocol.test.ts` 因 `createFileSpace`/`audit` 成为必填端口，在直调处理器构造处注入抛错桩（只读/LOCK/UNLOCK 路径不触碰），断言未改；其余既有测试文件与全部 E2E 断言未改。

TDD 红绿记录（工作树根 `D:\tmp\webdav-worktrees\ticket-05`）：

- 先写 `apps/server/tests/webdav-protocol-write.test.ts`（12 条）直调处理器：`bun run test -- apps/server/tests/webdav-protocol-write.test.ts` → 退出码 1，`Test Files 1 failed (1)`、`Tests 12 failed (12)`（写方法尚未迁入，全部返回 405 `不支持的 WebDAV 方法`）。
- 实现端口、错误映射、写编排与接入层瘦身后同命令 → 退出码 0，`Test Files 1 passed (1)`、`Tests 12 passed (12)`。

新增用例 `apps/server/tests/webdav-protocol-write.test.ts`（直调 `createWebdavProtocolHandler` + 真实 PostgreSQL + 内存 storage/queue + 内存 `LockStore` + 真实 `createFileSpace` 工厂 + 真实 `writeAudit` 审计端口；不启服务、不依赖真实 Redis；唯一 id 隔离并按现有范式清理 driveNodes/objectPlacements/auditLogs/syncTasks/存储与锁）：

- MKCOL：201 + 审计（action/resourceType/resourceId/metadata 及 actor/IP/requestId）；已存在 405、缺父 409、根缺名 400，失败不写审计。
- PUT：新建 201、覆盖 204；节点 checksum 为流式 SHA-256；旧节点 `deletedAt/trashBatchId/originalParentId` 进回收站；旧对象仍在内存存储、新对象另起 key；GET 新内容可读；两条审计 metadata（size 9/12）。
- DELETE：204；目录与子文件各自软删并保留 `originalParentId`/`trashBatchId`；审计 `{method, path, name}`；缺失与根 404 且不新增审计。
- COPY：Overwrite F 412；覆盖 204 且目标旧节点进回收站（`originalParentId`、旧对象仍在）；新副本内容可读；新建 201；COPY 进自身子树 400 `不能把文件夹移动或复制到自身及其子目录中`；审计 `{method, from, to}` 与 resourceId。
- MOVE：Overwrite F 412；同路径 403（含大小写等价写法）；进自身子树 409；覆盖 204 且旧目标进回收站、MOVE 后源 404、目标可读；新名称 201；审计 `{method, from, to}` 与 resourceId。
- COPY/MOVE 前置顺序：缺/非法/越界/空 Destination 400；源 404 先于目标父 409 与 Overwrite 412。
- 写门：同步 running 任务时 MKCOL/PUT 403 且不落对象/审计，只读 403 优先于锁存储缺 500；预置 WebDAV 锁无令牌 423、`If` 令牌放行 201；源被锁且缺 Destination 先 423（锁门先于 Destination）；目录锁阻止子写入、`Lock-Token` 放行；`lockStore: null` → 500 `Redis 不可用，无法安全执行 WebDAV 写操作`；`get` 抛错 → 500 `Redis 不可用，无法校验 WebDAV 锁`。
- PUT 条件请求：If-None-Match `*` 已存在 412 `目标已存在`；If-Match 无目标 412 `目标不存在`、不匹配 412 `版本已变化，请刷新后重试`、匹配与 `*` 放行 204；If-None-Match `*` 新建 201。
- PUT 物理失败：`failNextPut` 模拟 putObject 抛错 → 500 `写入对象失败：simulated storage write failure`；旧节点仍活跃、旧内容可读、旧对象唯一保留、无审计；新建失败无节点/对象/审计。
- 错误映射：BAD_REQUEST 400 / UNAUTHORIZED 401+challenge+小写 utf-8 / FORBIDDEN 403 / NOT_FOUND 404 / CONFLICT 409 / TOO_MANY_REQUESTS 429 / 其他 ORPC（GONE）500+原消息 / INTERNAL_SERVER_ERROR 500 / 普通 Error 500+消息 / 空消息与抛非 Error 500 `服务器内部错误`。

验证（工作树根）：

- `bun run test -- apps/server/tests/webdav-protocol-write.test.ts apps/server/tests/webdav-worker.test.ts apps/server/tests/webdav-protocol.test.ts apps/server/tests/webdav-lock-store.test.ts apps/server/tests/webdav-lock-integration.test.ts apps/server/tests/webdav-lock-protocol.test.ts apps/server/tests/webdav-prefix.test.ts apps/server/tests/shared-child-lookup.test.ts tests/tools/e2e-scope.test.ts` → 退出码 0；`Test Files 9 passed (9)`、`Tests 119 passed (119)`（新写协议 12、worker 7、协议 18、锁端口 13、锁集成 8、锁协议 19、前缀 2、共享查询 8、e2e-scope 32）。
- `bun run check-types` → 退出码 0（`Tasks: 7 successful, 7 total`）。
- `bun run lint` → 退出码 0（`Checked 529 files in 1842ms. No fixes applied.`）。
- `bun run tracker:check --dir webdav-protocol-module` → 退出码 0（关单后执行，扫描 1 个功能目录、8 个文件）。

说明与偏差：

- 现有测试断言未改；只有 `webdav-protocol.test.ts` 与 `webdav-lock-protocol.test.ts` 两处直调处理器构造补充了必填端口桩（`createFileSpace`/`audit` 抛错桩），因为这两个端口按端口化要求设为必填；未改任何 `expect`。
- 既有 `webdav-worker.test.ts`、`webdav-lock-*.test.ts`、`webdav-prefix.test.ts`、`shared-child-lookup.test.ts` 与 E2E `06-webdav` 断言均未修改；按本轮约定未启动 dev 服务、未跑 E2E，`06-webdav` 由 lead 在集成验收阶段运行。
- 顺手项 E2E 范围映射已保留：新增 patterns 后 `tests/tools/e2e-scope.test.ts` 既有 32 条断言原样通过，无需改测试。
- 工单 06 的 COPY/MOVE 目标锁与 Destination 来源/越界加固仍未做，本工单保持既有行为（例如异构主机 Destination 仍接受、不检查目标锁）；错误状态表仍为本工单迁移后的既有语义，工单 07 再收口。
- 未修改 `.scratch/dev-environment-hardening/implementation-contract.md`、其他工单文件与规格；未 push。

### 2026-12-15 评审修复补充（impl-review-fixes）

- 术语修正：上文「预置文件锁」改为「预置 WebDAV 锁」（GLOSSARY 避免词：文件锁）。
- 公共写门与 COPY/MOVE 目标锁门的 500/423 文案与映射抽为 `write.ts` 的 `lockGateResponse()` 共用；`LOCKED` 文案收口到 `lock.ts` 的 `LOCKED_MESSAGE`；5 处审计调用收口为 `recordWebdavWrite()`。写方法业务语义与审计动作名未变。
- COPY/MOVE 写前顺序经评审修复调整（目标锁改为位于源 404、目标父 409、Overwrite F 412 之后），当前顺序与语义以 `issues/06` 的「评审修复补充」与 `spec.md` 的「评审修复」为准；本工单验收项与 Status 不变。

### 最终验收（lead，`a66ab13`）

- 合入评审修复后，`bun run verify` 退出码 0（6/6 步、45 个测试文件全部通过）；`bun run verify:e2e -- 06-webdav` 退出码 0、Playwright 2 passed；覆盖工单 01–07。证据与日志见 `spec.md` 的「最终验收证据」。
