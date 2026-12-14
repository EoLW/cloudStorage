# 06: 复制与移动检查目标锁，校验目标地址

**What to build:** 复制或移动到一个被锁保护的目标时被拒绝，不再绕开目标上的锁；目标地址必须与本服务同源且位于 WebDAV 根之内，越界路径与非法字符会被拒绝。执行允许的复制或移动后结果与现在一致。

Blocked by: 05

Status: resolved

- [x] 复制或移动写前检查目标路径的锁，被锁时返回 423。
- [x] 目标地址校验来源主机，并拒绝路径越界与 NUL。
- [x] 覆盖选项、目标已存在的前置条件失败、移到自身或子树的拒绝语义不变。
- [x] 新增进程内用例：目标被锁、来源主机不符、路径越界、含 NUL、正常复制与移动。
- [x] 现有 WebDAV 集成测试与端到端断言不改且通过。

## Comments

### 2026-12-15 实现与验证（impl-06）

实现：

- `packages/api/src/webdav/destination.ts`（新增）：COPY/MOVE 的 Destination 解析与校验收口为 `resolveDestination(destinationHeader, request, forwardedPrefix)`，返回 `ok/missing/invalid/outside-root`，调用方维持既有文案。
  - 顺序：URL 解析 → 仅允许 `http:`/`https:` → 来源主机 → 编码点段 → `parseDestinationSegments`（prefix 根优先、再回退 `/webdav`，沿用既有实现）→ 非空目标段 → 目标段非法字符。
  - 主机：允许集合 = 请求 URL host、`Host` 请求头（若有）、`x-forwarded-host` 第一个值（若有），按小写与默认端口归一后比较。存在 `x-forwarded-host`（含空值/首值为空）时 Destination host 必须属于允许集合；无该头且解析后的 `X-Forwarded-Prefix` 非空时放行主机校验、仅校验路径在 WebDAV 根内；其余（直连/无前缀）要求 Destination host 等于请求 URL host 或 `Host` 头。相对 Destination 经 `new URL(destination, request.url)` 解析自然同源；协议相对 `//evil/...` 解析出外部 host 后按同一规则拒绝；非 http/https 绝对 URL 直接 400 `Destination 不合法`。
  - 路径：`parseDestinationSegments` 为 null → `Destination 不在 WebDAV 根下`；空 segments（`/webdav`、`/webdav/`）→ `Destination 不合法`；百分号解码失败 → `Destination 不合法`；解码后的段拒绝 `.`、`..`、NUL、`/`、`\`、控制字符（<0x20 或 0x7f）→ `Destination 不合法`。
  - 编码点段：WHATWG `new URL` 实测会把字面 `..` 与 `%2e%2e`/`%2E%2E`/`%2e` 一并折叠（如 `/webdav/a/%2e%2e/b` → `/webdav/b`），折叠后无法区分来源。因此在 URL 归一前按原始 Destination 的路径部分（去掉制表符/换行、query、fragment，并把反斜杠按特殊 scheme 规则视为 `/`）检查：解码后为 `.` 或 `..` 的编码点段一律 400 `Destination 不合法`；字面 `..` 仍交给 URL 折叠——结果留在 WebDAV 根内按既有语义允许，离开根则 400 `Destination 不在 WebDAV 根下`。反斜杠归一防止 `a\%2e%2e` 借 URL 的 `\`→`/` 规则绕过编码点段检查。
  - 源路径 `hasInvalidWebdavSegments` 未改（仍只拒绝 `..` 与 NUL）。
- `packages/api/src/webdav/write.ts`：`handleCopyOrMove` 改为先 `resolveDestination`，再对 `destinationSegments` 调用 `checkWriteLock(deps.lockStore, destinationSegments, { ifHeader, lockToken })`，随后才是源 404、目标父/名称 409/400、Overwrite 412、MOVE 自身 403/进子树 409 与 `fileSpace.copy/move`。目标锁检查与源路径公共锁门同源：祖先链含自身与根、`If` 与 `Lock-Token` 子串匹配完整 token 或裸 UUID、锁存储缺失映射 500 `Redis 不可用，无法安全执行 WebDAV 写操作`、读取异常映射 500 `Redis 不可用，无法校验 WebDAV 锁`、命中未授权锁 423 `资源已被锁定`。其余写方法与 FileSpace 语义未动。
  - 写前顺序（固定，注释写在 `handleCopyOrMove` 上）：公共写门（只读 403 → 锁存储 500 → 源锁 423）→ Destination 缺失/URL/协议/主机/路径/段校验 400 → 目标锁检查（锁存储 500 / 目标祖先链 423）→ 源路径解析 404 → 目标父目录/名称校验 409/400 → Overwrite 412 → MOVE 自身 403 / 进子树 409 → `fileSpace.copy/move`。目标锁检查位于 Destination 校验之后、所有目标业务判定之前：非法目标先 400；合法目标即使源缺失/目标父缺失/Overwrite F 也先 423，避免绕开目标上的锁。无锁场景下结果与迁移前完全一致。

Destination 主机兼容决策与限制（工单要求记录）：

- 决策：无 `x-forwarded-host` 但解析后的 `X-Forwarded-Prefix` 非空时，放行 Destination 主机校验、仅校验路径在 WebDAV 根内。原因：现有集成测试 `apps/server/tests/webdav-worker.test.ts:671-733`（行 728 处 `X-Forwarded-Prefix: /api`、无 `x-forwarded-host`、`Destination: https://drive.example.com/api/webdav/...` 期望 201）断言不改且必须通过；该测试不经过 Next 代理，无法提供 `x-forwarded-host`。
- 限制：仅凭 `X-Forwarded-Prefix` 无法证明外部主机合法，主机校验在这种组合下被跳过（协议相对 `//evil/...` 若同时带前缀且路径在根内也会通过）。部署方必须确保反向代理设置/覆盖 `X-Forwarded-Host`（Next 代理与文档中的 nginx 均会设置）；一旦请求声明了 `x-forwarded-host`（即使首值为空），就严格按允许集合校验，不再触发前缀放行。非法 `X-Forwarded-Prefix` 解析为空串，也不触发放行。
- 其余场景（直连、无前缀、无 `x-forwarded-host`）严格同源：Destination host 必须等于请求 URL host 或 `Host` 头，否则 400 `Destination 不合法`。

TDD 红绿记录（工作树根 `D:\tmp\webdav-worktrees\ticket-06`）：

- 先写 `apps/server/tests/webdav-destination-validation.test.ts`（9 条）直调处理器：`bun run test -- apps/server/tests/webdav-destination-validation.test.ts` → 退出码 1，`Test Files 1 failed (1)`、`Tests 7 failed | 2 passed (9)`（目标锁、主机、路径等用例按预期失败；根锁用例与既有语义回归在旧实现下已通过，因为根锁被源路径锁门先挡、既有语义本就未变）。
- 实现 `destination.ts` 与 `write.ts` 后同命令 → 退出码 0，`Test Files 1 passed (1)`、`Tests 9 passed (9)`。

新增用例 `apps/server/tests/webdav-destination-validation.test.ts`（直调 `createWebdavProtocolHandler` + 真实 PostgreSQL + 内存 storage/queue + 内存 `LockStore` + 真实 `createFileSpace` 工厂 + 真实 `writeAudit` 审计端口；不启服务、不依赖真实 Redis；唯一 id 隔离并清理 driveNodes/objectPlacements/auditLogs/存储与锁）：

- 目标被锁：COPY/MOVE 到已存在被锁文件 → 423 `资源已被锁定` 且目标内容/源/存储对象/审计不变；`If` 令牌放行 COPY 覆盖（204）、`Lock-Token` 放行 MOVE 覆盖（204，源消失）；未锁目标仍 201。
- 目标不存在但路径被锁、目标祖先目录被锁（与源无共同祖先锁）、中间目录不存在但祖先被锁 → 均先 423；带令牌后分别按既有语义 201 / 409 `目标父目录不存在`，证明目标锁检查覆盖祖先链且先于目标父校验。
- 根锁与挂载根目录锁：COPY/MOVE 无令牌 423；带根令牌同时通过源路径锁门与目标锁检查 → 201。
- 顺序：目标锁先于源 404、目标父 409、Overwrite 412；Destination 主机校验先于目标锁（目标被锁 + 异构主机 → 400）；源锁先于 Destination 校验（源被锁 + 异构主机 → 423）；源被锁 COPY/MOVE 行为保持（无令牌 423，`If`/`Lock-Token` 放行 201）。
- 锁存储：`lockStore: null` → 500 `Redis 不可用，无法安全执行 WebDAV 写操作`；源路径链读取正常、目标祖先目录键读取抛错 → 500 `Redis 不可用，无法校验 WebDAV 锁`；均不落节点/对象/审计。
- 主机：异构主机 http/https 绝对 URL、协议相对 `//evil.example/...`、`ftp://`、`file:///` → 400 `Destination 不合法` 且无节点/审计；同主机绝对 URL、绝对路径相对值、裸相对值、`Host` 头主机、请求 URL 主机均 201；Host 头与请求 URL 主机不一致 → 400。
- 代理头：`x-forwarded-host` + `X-Forwarded-Prefix` 的 Next 代理场景（外部 host Destination）201；仅 `x-forwarded-host` 201；Destination 用内部请求 URL host 201；外部 host 不匹配、带前缀仍不匹配、`x-forwarded-host` 第二值、`x-forwarded-host` 空值 → 400；无 `x-forwarded-host` 但 `X-Forwarded-Prefix: /api` 的 `https://drive.example.com/api/webdav/...` 与回退 `/webdav/...` 均 201；前缀场景路径在根外 → 400 `Destination 不在 WebDAV 根下`；非法前缀不触发放行 → 400。
- 路径：`/webdav/../outside`、`/webdav/a/../../outside`、`/other/x` → 400 `Destination 不在 WebDAV 根下`；空目标 `/webdav`、`/webdav/` → 400 `Destination 不合法`；`%2e%2e`、`%2E%2E`、`a/%2e%2e/...`、`a\%2e%2e/...`、`%2e`、`%2e.` → 400 `Destination 不合法`；`%00`、`%2F`、`%5C`、`%01`、`%09`、`%1F`、`%7F` → 400 `Destination 不合法`；MOVE 同样校验；失败批次不增节点/对象/审计。字面 `..` 折叠后仍在根内 → 201；中文+空格目标 COPY/MOVE → 201，节点名称正确、可按编码路径读取、审计 `to` 为编码后 href。
- 既有语义：Overwrite F COPY/MOVE → 412；MOVE 同路径与小写等价写法 → 403；MOVE 进子树 → 409；COPY 进子树 → 400（FileSpace 文案）；正常 MOVE 201、COPY 新目标 201、COPY 覆盖 204；旧目标进回收站（`deletedAt/trashBatchId/originalParentId`）且旧对象保留；COPY 同路径覆盖自身 204；审计 `webdav.write`/节点 resourceId/from/to 保持。

验证（工作树根 `D:\tmp\webdav-worktrees\ticket-06`）：

- `bun run test -- apps/server/tests/webdav-destination-validation.test.ts apps/server/tests/webdav-protocol-write.test.ts apps/server/tests/webdav-worker.test.ts apps/server/tests/webdav-protocol.test.ts apps/server/tests/webdav-lock-store.test.ts apps/server/tests/webdav-lock-integration.test.ts apps/server/tests/webdav-lock-protocol.test.ts apps/server/tests/webdav-prefix.test.ts apps/server/tests/shared-child-lookup.test.ts tests/tools/e2e-scope.test.ts` → 退出码 0；`Test Files 10 passed (10)`、`Tests 128 passed (128)`（目标校验 9、写协议 12、worker 7、协议 18、锁端口 13、锁集成 8、锁协议 19、前缀 2、共享查询 8、e2e-scope 32）。
- `bun run check-types` → 退出码 0（`Tasks: 7 successful, 7 total`）。
- `bun run lint` → 退出码 0（`Checked 531 files in 2s. No fixes applied.`）。
- `bun run tracker:check --dir webdav-protocol-module` → 退出码 0（关单后执行，`工单检查通过：扫描 1 个功能目录、8 个文件`）。

说明与偏差：

- 未修改任何既有测试断言：`webdav-worker.test.ts`（含 :671-733 prefix 用例）、`webdav-protocol*.test.ts`、`webdav-lock*.test.ts`、`webdav-prefix.test.ts`、`shared-child-lookup.test.ts`、`tests/tools/e2e-scope.test.ts` 均原样通过；仅新增 `apps/server/tests/webdav-destination-validation.test.ts`。
- 既有断言（包括 prefix 场景 201、Overwrite F 412、MOVE 自身 403、进子树 409、源 404 先于目标父 409/Overwrite 412）全部保持。
- 新行为带来的预期变化：异构主机绝对 URL 与协议相对 URL 不再被接受（原实现只看 pathname）；非 http/https 绝对 URL 不再被接受；`..` 离开 WebDAV 根与编码 `%2e%2e` 现在明确 400（原实现可能折叠后落到根内或交由后续校验）。
- 按本轮约定未启动 dev 服务、未跑 E2E；`06-webdav` 端到端断言未改，由 lead 在集成验收阶段运行。
- 未修改 `.scratch/dev-environment-hardening/implementation-contract.md`、其他工单文件与规格；未 push。

### 2026-12-15 评审修复补充（impl-review-fixes）

- 目标锁顺序调整（Spec 评审 #4 / 用户故事 27）：原顺序把目标锁检查放在源/目标存在性与 Overwrite 判定之前，导致「目标已存在 + Overwrite F + 目标被锁」返回 423。现顺序为：公共写门 → Destination 缺失/校验 400 → 源 404 → 目标父/名 409/400 → Overwrite F 且目标已存在 412 → 目标锁检查（500/423）→ MOVE 自身 403/子树 409 → copy/move。语义：目标被锁且默认 Overwrite（T）→ 423（含目标不存在、祖先/根锁）；目标已存在 + Overwrite F → 412（即使被锁也不写）；Overwrite F 且目标不存在但祖先被锁 → 423；有效 If/Lock-Token 放行。
- Destination 主机校验收紧（Spec 评审 #3）：无 `x-forwarded-host` 但 `X-Forwarded-Prefix` 非空时的兼容放行分支仅适用于带 http/https scheme 的绝对 URL；protocol-relative（原始或清理后以 `//` 开头）与非 http(s) 目标一律按允许主机集合校验，不匹配 400。既有 `webdav-worker.test.ts:671-733` 的 `https://drive.example.com/api/webdav/...` + prefix 201 保持；上述「协议相对 `//evil/...` 带前缀也会通过」限制已消除。
- 用例调整（`webdav-destination-validation.test.ts`，有意按新顺序）：原「目标锁先于源 404 / 目标父 409 / Overwrite 412」断言改为源 404、目标父 409、Overwrite F 412 先于目标锁；目标父缺失 + 祖先被锁改为 409（带令牌仍 409）；新增 Overwrite F + 目标不存在 + 祖先被锁 → 423/令牌放行 201；锁存储读取失败用例先建目标父目录以走到目标锁分支。其余既有断言不变。

### 最终验收（lead，`a66ab13`）

- 合入评审修复后，`bun run verify` 退出码 0（6/6 步、45 个测试文件全部通过）；`bun run verify:e2e -- 06-webdav` 退出码 0、Playwright 2 passed；覆盖工单 01–07。证据与日志见 `spec.md` 的「最终验收证据」。
