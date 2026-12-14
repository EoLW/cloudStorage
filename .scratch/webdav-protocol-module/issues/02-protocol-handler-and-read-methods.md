# 02: 抽出协议处理器，迁入只读方法

**What to build:** WebDAV 的只读方法（能力探测、列目录、下载与头请求）改由一个新的协议模块执行：入口收标准 Fetch 请求、出口返回标准响应；路径解析与 XML 拼装随迁。服务层只负责注册路由与转发。挂载方式、列目录字段与下载行为完全不变。

Blocked by: 01

Status: resolved

- [x] 能力探测、列目录、下载与头请求四类方法由协议模块处理；服务层不再保留这些方法的协议逻辑。
- [x] 模块以标准 Fetch 请求与响应为接口，不导入 Web 框架类型；依赖通过端口注入。
- [x] 响应 XML 的字段、目录地址的尾斜杠、根地址与反向代理前缀处理、错误状态码与现在一致。
- [x] 新增进程内协议用例（直调模块）覆盖：能力声明、列目录字段、Range 与缓存校验、认证挑战路径。
- [x] 现有 WebDAV 集成测试与端到端断言不改且通过。
- [x] 模块测试不依赖启服务、不依赖真实 Redis。

## Comments

### 2026-12-15 实现与验证（impl-02）

实现：

- 新增协议模块 `packages/api/src/webdav/`（`handler.ts`、`paths.ts`、`resolve.ts`、`xml.ts`、`ports.ts`、`index.ts`）与桶文件 `packages/api/src/webdav.ts`，导出 `createWebdavProtocolHandler(deps)`，返回 `(request: Request, context: WebdavRequestContext) => Promise<Response>`；模块只依赖标准 Fetch 类型与 API 包内查询，不导入 Hono、`apps/server` 或 Redis 客户端。
- 迁入 OPTIONS、PROPFIND、GET、HEAD：路径解析（`resolveForwardedPrefix`/`parseSegments`/`resolvePath`/`parentForSegments`）、XML 拼装（`buildPropfindResponse`，另将 `buildLockResponse` 一并收口供 04 复用）、href 与反代前缀；`apps/server/src/webdav.ts` 在认证后把这四个方法转发给协议处理器，服务层不再保留这四类方法的协议逻辑。
- 端口注入：`WebdavProtocolDeps = { streamFile: WebdavStreamFilePort }`；接入层用现有 `streamNodeContent` 实现 `streamFile`（该函数在基线上已由 `data-plane.ts` 导出，本工单未改数据面）。GET/HEAD 的 Range、If-None-Match、ETag、Content-Range、CSP/nosniff、HEAD 去 body、读取异常吞成 404 均保持逐字节一致；模块边界已对 HEAD 统一去 body。
- 认证边界不变：Basic 解析、凭据/管理员加载、`lastUsedAt` 更新与 `createUserContext` 留在 `apps/server/src/webdav.ts`；认证成功后才进入模块，返回 `ApiContext & { user }`。`registerWebdav(app, deps)` 签名、11 个方法与两条 `app.on` 注册不变；`resolveForwardedPrefix` 仍从 `apps/server/src/webdav.ts` 导出（模块实现后 re-export）。
- 尚未迁移的 MKCOL/PUT/DELETE/COPY/MOVE/LOCK/UNLOCK 逻辑暂留服务层，改为复用模块导出的 `resolveForwardedPrefix`/`parseSegments`/`parseDestinationSegments`/`hasInvalidWebdavSegments`/`hrefFor`/`resolvePath`/`parentForSegments`/`buildLockResponse`，不复制路径解析与 XML；供 03-05 迁移删除。

TDD 红绿记录：

- 先写 OPTIONS/PROPFIND 直调用例：`bun run test -- apps/server/tests/webdav-protocol.test.ts` → 退出码 1（`Cannot find package '@cloudstorage/api/webdav'`）；实现模块后 8 passed。
- 再补 GET/HEAD、路径等价与认证用例：同命令 → 退出码 1（6 failed，GET/HEAD 尚未接入协议模块）；实现 `streamFile` 端口与接入层转发后 18 passed。

验证（工作树根 `D:\tmp\webdav-worktrees\ticket-02`）：

- `bun run test -- apps/server/tests/webdav-protocol.test.ts apps/server/tests/webdav-worker.test.ts apps/server/tests/webdav-prefix.test.ts apps/server/tests/shared-child-lookup.test.ts` → 退出码 0；`Test Files 4 passed (4)`、`Tests 35 passed (35)`（协议 18、worker 7、共享查询 8、前缀 2）。
- `bun run check-types` → 退出码 0（7 successful, 7 total）。
- `bun run lint` → 退出码 0（`Checked 519 files`，无待修复项）。
- `bun run tracker:check --dir webdav-protocol-module` → 退出码 0（关单后执行）。

新增协议用例 `apps/server/tests/webdav-protocol.test.ts`（真实 PostgreSQL、内存 storage/queue、`redis: null`；唯一 id 隔离与定向清理；不启服务、不依赖真实 Redis）：

- 直调协议模块：OPTIONS 能力声明；PROPFIND 固定属性集合/字段顺序/命名空间/转义/href（根 `/webdav/`、集合尾斜杠、实际子项名）、Depth 仅区分 `0` 与非 `0`（`1`/`infinity`/`0,`/缺省）且只列一层、忽略请求体、`X-Forwarded-Prefix` 生效与非法前缀回退、缺失 404、非法编码与 NUL 400；GET 全文与下载头（ETag 取 placement 校验和）、Range 206（显式/后缀/开区间）与 416、If-None-Match 304（优先于 Range）、HEAD 保留头且无 body、缺失 404/根 405 文案/文件夹 405/读取异常吞成 404；路径大小写与 NFC/NFD 等价定位（与 01 共享查询衔接）。
- 认证挑战路径：`new Hono() + registerWebdav + 内存 fake Services` 验证无凭据 OPTIONS 401 + `WWW-Authenticate`、坏凭据/非 Basic 头 401、合法凭据 OPTIONS 200 且更新 `lastUsedAt`、合法凭据经接入层 PROPFIND 207 / GET 200 / HEAD 200。

说明与偏差：

- 现有 `webdav-worker.test.ts`、`webdav-prefix.test.ts`、`shared-child-lookup.test.ts` 与 E2E 断言未改动；前三个已随验证命令通过。按本轮工作树约定未启动 dev 服务，`06-webdav` E2E 段落未在本工单执行，留待 lead 在集成验收阶段运行。
- `streamNodeContent` 在基线 `apps/server/src/data-plane.ts` 末尾已导出，本工单直接复用，未改数据面文件。
- 未修改 `.scratch/dev-environment-hardening/implementation-contract.md` 及其他工单文件。

### 最终验收（lead，`a66ab13`）

- 合入评审修复后，`bun run verify` 退出码 0（6/6 步、45 个测试文件全部通过）；`bun run verify:e2e -- 06-webdav` 退出码 0、Playwright 2 passed；覆盖工单 01–07。证据与日志见 `spec.md` 的「最终验收证据」。
