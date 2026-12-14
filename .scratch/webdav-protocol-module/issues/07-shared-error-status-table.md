# 07: 共享错误状态表，统一 WebDAV 与文件数据面的状态码

**What to build:** WebDAV 与文件数据面共用一张「领域错误到 HTTP 状态」的表；同一个错误在两个入口得到一致的状态码。响应体各自保留（WebDAV 为纯文本、文件数据面为 JSON 错误体）。未知错误统一为 500，已删除资源统一为 410。WebDAV 只消费领域标准错误码。

Blocked by: 06

Status: resolved

- [x] 状态映射只有一张共享表，WebDAV 与文件数据面都查它。
- [x] 响应体形状不变：WebDAV 纯文本、文件数据面 JSON。
- [x] 未知错误统一 500；已删除资源统一 410。
- [x] WebDAV 不引入上传任务专属的稳定码。
- [x] 新增用例：两入口对未知错误与已删除资源的状态码一致；具体业务错误的状态码与现在一致。
- [x] 现有 WebDAV 集成测试与端到端断言不改且通过。

## Comments

### 2026-12-15 实现与验证（impl-07）

实现：

- `packages/api/src/lib/errors.ts`：新增唯一共享表 `DOMAIN_ERROR_STATUS`（BAD_REQUEST 400 / UNAUTHORIZED 401 / FORBIDDEN 403 / NOT_FOUND 404 / CONFLICT 409 / GONE 410 / TOO_MANY_REQUESTS 429 / INTERNAL_SERVER_ERROR 500）与 `httpStatusForDomainError(code)`；查询用 `Object.hasOwn` 只认表自身键（`toString`/`constructor`/`__proto__` 等原型链键不算命中），未知码、空码、大小写不符码、上传专属稳定码统一回退 500。新增 `gone(message = "资源已删除", data?)` 工厂返回 `ORPCError("GONE")`，作为 410 的领域错误来源。
- `packages/api/src/webdav/errors.ts`：`mapOrpcErrorToResponse` 的 switch 改为查共享表；`UNAUTHORIZED` 仍走 `unauthorizedResponse()`（401 + `WWW-Authenticate` + 固定正文 `需要 WebDAV 认证`，不纯文本化、丢弃原 message）；其余 ORPC 按共享表返回纯文本 `error.message`（空则 `服务器内部错误`），GONE → 410、未知码 → 500；非 ORPC → 500 纯文本。未 import `uploads/errors`，未引入上传专属稳定码。协议处理里直接 return 的 400/403/404/405/409/412/423/500 状态与文案未改动（R2）。
- `apps/server/src/data-plane.ts`：
  - 删除本地 `ORPC_ERROR_STATUS`；`shareErrorResponse` 的 ORPC 状态改查共享表（GONE→410、未知码→500 而非旧 404、NOT_FOUND 仍 404），非 ORPC → 500 JSON `{error:"INTERNAL_SERVER_ERROR", message:fallbackMessage}`；ORPC 仍用 `error.message || fallbackMessage`；响应体形状 `{error,message}` 不变。
  - `filePlacement` 的 `NOT_FILE`/`NO_PLACEMENT` 改为领域错误（`badRequest("该节点不是文件")` 400、`notFound("文件不存在")` 404）；节点/文件夹读取路由统一走 `nodeReadErrorResponse`：
    - 404 NOT_FOUND（经共享表判断）时在 catch 中按 id 查 `getNodeById`：存在且 `deletedAt` 非空 → 经 `gone()` 查共享表返回 410 `GONE`/`资源已删除`；否则返回路由原文案 404（`文件不存在`/`文件夹不存在`）。未改全局 `getActiveNode` 语义，share-access 的 NOT_FOUND 404 断言不受影响。
    - 400 BAD_REQUEST 保持 `该节点不是文件`/`该节点不是文件夹`；其余领域错误按共享表映射。
    - 未知错误（非 ORPC，如存储适配器抛错，或未知/内部 ORPC 码）→ 500 `{error:"INTERNAL_SERVER_ERROR", message:"服务器处理请求失败"}`，不泄漏内部细节。
  - `/data/download`：缺 ids 仍 400；无可下载活跃项时，若请求里存在已软删节点 → 经 `gone()` 查共享表返回 410 `GONE`/`资源已删除`（JSON），否则仍 404 `NOT_FOUND`/`下载内容不存在`；含活跃项仍正常打包 200。
  - 上传数据面 `UPLOAD_ERROR_STATUS`/`uploadPartErrorResponse`、上传控制面 `routers/uploads.ts`、`adminContext` 的 401/403 JSON、`app.onError` 均未改动；WebDAV 不消费上传码。
- 测试：新增 `apps/server/tests/error-status.test.ts`（19 条），不启服务、不依赖真实 Redis（内存 Redis/storage/queue/LockStore 端口），DB 用真实 PostgreSQL 且按唯一 id 隔离并在 afterEach/afterAll 清理；覆盖共享表全码/未知码/空码/原型链键、`gone()` 文案与 data、WebDAV MKCOL/PUT 注入 `gone()` 410、未知 ORPC 码/上传语义码/普通 Error 500、既有映射与 UNAUTHORIZED 挑战不变、文件数据面软删 410（content/download/folders zip/ids 下载）、不存在 404、非文件/非文件夹 400、NO_PLACEMENT 404、存储适配器未知错误 500 且不泄漏、`/data/download` 各分支、`/data/shares` 失效/软删 404 与非 ORPC 500/ORPC GONE 410/未知码 500、两入口未知错误同为 500 与已删除 410 一致性、活跃文件 200 成功路径。

R1 决策（410 触发面）：

- 现状确认：改动前全仓没有任何代码抛 `GONE`；软删节点在 WebDAV 按路径是 404（节点不在活跃命名空间，同名活跃节点可遮蔽），文件数据面按 ID 也是 404（catch-all）。share-access 对撤销/过期/软删目标抛 NOT_FOUND，并有既有测试守住 404。
- 本次决策：共享表固定 `GONE→410`、未知码→500；文件数据面在**按 ID** 的读取/下载/文件夹 ZIP/`ids` 下载入口，于 catch 中按 id 查 `getNodeById` 明确区分「存在但已软删」→ 410 `GONE`；资源不存在仍 404。WebDAV **不改路径解析**：按路径仍 404（命名空间语义），410 只由领域错误 `gone()` 经共享表触发；新增用例用注入抛错端口让 WebDAV 写方法抛 `gone()` 验证 410 纯文本，并断言软删节点按 WebDAV 路径仍 404。未改全局 `getActiveNode` 语义；share-access 既有 404 断言不动。
- 已知限制/影响：当前生产路径没有代码主动抛出 `gone()`，因此 WebDAV 的 410 目前只能由注入端口/未来明确区分「已删除」的领域代码触发；文件数据面的 410 已通过按 ID 的软删判断对外生效。若未来希望 WebDAV 按路径也返回 410，需要单独产品决策并处理同名活跃节点遮蔽问题，不在本工单范围。

测试与验证（工作树根 `D:\tmp\webdav-worktrees\ticket-07`，2026-12-15）：

- TDD 红灯：先写 `apps/server/tests/error-status.test.ts` 并更新既有 GONE 断言；实现前 `bun run test -- apps/server/tests/error-status.test.ts` → 退出码 1（12 条失败：共享表未导出、WebDAV GONE/未知错误、文件数据面 404→410/500 等按预期失败）。
- 实现后：
  - `bun run test -- apps/server/tests/error-status.test.ts apps/server/tests/webdav-destination-validation.test.ts apps/server/tests/webdav-protocol-write.test.ts apps/server/tests/webdav-worker.test.ts apps/server/tests/webdav-protocol.test.ts apps/server/tests/webdav-lock-store.test.ts apps/server/tests/webdav-lock-integration.test.ts apps/server/tests/webdav-lock-protocol.test.ts apps/server/tests/webdav-prefix.test.ts apps/server/tests/shared-child-lookup.test.ts apps/server/tests/file-space.test.ts apps/server/tests/share-access.test.ts apps/server/tests/files-trash-routers.test.ts apps/server/tests/upload-part-route.test.ts apps/server/tests/uploads-overwrite.test.ts tests/tools/e2e-scope.test.ts` → 退出码 0；`Test Files 16 passed (16)`、`Tests 185 passed (185)`（新增 error-status 19 条；执行前确认 `D:\tmp\webdav-protocol-notes\e2e.lock` 不存在）。
  - `bun run check-types` → 退出码 0（`Tasks: 7 successful, 7 total`）。
  - `bun run lint` → 退出码 0（`Checked 532 files in 2s. No fixes applied.`）。
  - `bun run tracker:check --dir webdav-protocol-module` → 退出码 0（关单后执行）。

既有断言调整（有意，已与 lead 确认）：

- `apps/server/tests/webdav-protocol-write.test.ts` 的「错误映射」用例中，`ORPCError("GONE", { message: "已删除" })` 旧期望 500 是工单 07 之前对旧映射的刻画；按本工单共享表 + WebDAV 入口要求改为 410，并将该条标签由「其他 ORPC 错误」改为「GONE 已删除」。其余断言全部保持不动。
- `webdav-worker.test.ts`、`webdav-protocol.test.ts`、`webdav-lock*.test.ts`、`webdav-prefix.test.ts`、`shared-child-lookup.test.ts`、`file-space.test.ts`、`share-access.test.ts`、`files-trash-routers.test.ts`、`upload-part-route.test.ts`、`uploads-overwrite.test.ts`、`tests/tools/e2e-scope.test.ts` 原样通过。

已知限制与未做：

- 未启动 dev 服务、未跑 E2E、未 push；按约定 `06-webdav` 端到端由 lead 在合入集成分支后运行并补证据（本工单未改 E2E 断言）。
- `/data/nodes/:id/thumbnail` 未纳入共享映射（本工单要求面为 content/download/folders zip/download/shares；缩略图缺失仍 404 既有语义）。
- 上传数据面与上传控制面的映射差异（forbidden 403 vs 404、lease_lost 409 vs 403）保持原样，未被共享表统一（R8）。
- 文件数据面 `shareErrorResponse` 非 ORPC 的 500 body 按任务约定用 fallbackMessage（如 `分享链接不存在或已失效`），不泄漏内部异常信息。
- 未修改 `.scratch/dev-environment-hardening/implementation-contract.md`、其他工单文件；只提交本工单相关文件与规格收口。

### 2026-12-15 评审修复补充（impl-review-fixes）

- 缩略图纳入错误收尾（Spec 评审 #2）：`/data/nodes/:id/thumbnail` 先按 id `getNodeById`；存在且 `deletedAt` 非空 → 410 JSON `{error:"GONE",message:"资源已删除"}`（即使缩略图文件仍在）；缩略图缺失（ENOENT）仍 404 `{error:"NOT_FOUND",message:"缩略图不存在"}`；其它意外错误 → 500 `{error:"INTERNAL_SERVER_ERROR",message:"服务器处理请求失败"}`，不泄漏内部细节；活跃节点 200 行为不变。上文「thumbnail 未纳入共享映射」的限制已解除。
- `/data/download` 口径（有意调整）：只要请求 ids 中存在已软删节点就 410 GONE JSON，即使同时含活跃项（不再静默丢弃已删项）；仅活跃项正常 200 打包，均不存在/无活跃 404。`error-status.test.ts` 中混合 ids 旧 200 期望改为 410，并补仅活跃项 200 断言。
- 抽 `data-plane.ts` 的 `goneJson(c)` 统一 410 JSON（节点读取、缩略图、批量下载共用）。
- R1 不变：share-access 对软删/撤销/过期目标仍抛 NOT_FOUND→404，既有 `share-access.test.ts` 断言不改；WebDAV 按路径软删仍 404；410 仅由 `gone()` 经共享表触发。
- 本工单 Status 与勾选不变；验证见 `spec.md` 的「评审修复」小节。

### 最终验收（lead，`a66ab13`）

- 合入评审修复后，`bun run verify` 退出码 0（6/6 步、45 个测试文件全部通过）；`bun run verify:e2e -- 06-webdav` 退出码 0、Playwright 2 passed；覆盖工单 01–07。证据与日志见 `spec.md` 的「最终验收证据」。
