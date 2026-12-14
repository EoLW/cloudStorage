Status: resolved

# WebDAV 协议与锁编排收口

## Problem Statement

管理员用 Finder、Windows 资源管理器或同步工具挂载 WebDAV 时，能列目录、能上传、也能上锁，但这些行为背后的实现散在一个 Hono 处理闭包里：路径逐段查库、Class 2 锁编排、XML 拼装、覆盖与失败补偿、错误映射彼此缠在一起，还与认证和 Redis 直连。

后果是管理员能遇到的：同一个文件被锁后，**把复制或移动的目标指向它就能绕开锁**；用大小写等价或 Unicode 等价写法拼出的路径也能绕开同一把锁；未解锁状态下某些保护只对源路径生效。运维侧同样难受：协议逻辑只能在拼好 Hono、数据库、凭据与内存 Redis 之后才能测，锁本身没有单元测试，只剩需要三进程的端到端用例；同一个错误在 WebDAV、文件数据面与上传数据面各有一套映射，同一个错误码会得到不同状态码和不同响应体。

系统维护者想改一条锁规则，得在一个 400 行的闭包里翻找，还要面对三份互相矛盾的错误映射表。

## Solution

把 WebDAV 的协议语义交给 API 包内一个不依赖框架的模块：路径解析、锁编排、XML 响应、写后的补偿与错误判定都在模块里；模块以标准 Fetch 请求为入口、以标准响应为出口，Hono 只负责注册路由并转发；认证留在接入层，锁继续存 Redis，但通过一个可替换的端口访问。

管理员感受到的是：挂载方式、列目录字段、锁行为与大部分状态码完全不变；复制或移动不能再越过目标上的锁，等价 Unicode 路径命中同一把锁，越界的复制目标被拒绝。系统维护者感受到的是：一条锁规则只在一处改，协议逻辑可以脱离服务进程与 Redis 直接测。

## User Stories

1. 作为管理员，我希望 WebDAV 挂载方式与列目录结果跟现在一样，这样重构不需要我换客户端。
2. 作为管理员，我希望被锁保护的文件在别人解锁前拒绝写入，这样不会被静默覆盖。
3. 作为管理员，我希望复制或移动到一个被锁的目标时被拒绝，这样目标上的锁不会被绕开。
4. 作为管理员，我希望用不同大小写或等价 Unicode 写法拼出的路径命中同一把锁，这样换个拼法也绕不过去。
5. 作为管理员，我希望锁在超时后自动失效，这样崩溃的客户端不会永久锁死文件。
6. 作为管理员，我希望锁可以续期且令牌不变，这样长操作不会中途掉锁。
7. 作为管理员，我希望解锁后另一个客户端能立刻写入。
8. 作为管理员，我希望锁的时长按我请求的秒数生效，并被限制在合理区间。
9. 作为管理员，我希望锁冲突时得到明确的状态码，而不是服务错误。
10. 作为管理员，我希望用错误的锁令牌解锁失败，这样不会误删别人的锁。
11. 作为管理员，我希望续期与解锁是原子的，这样恰好在过期边界时不会释放别人刚取得的锁。
12. 作为管理员，我希望 OPTIONS 仍声明 Class 2 能力，这样客户端知道可以上锁。
13. 作为管理员，我希望 PROPFIND 仍返回同样的属性集合，这样 Finder 能正常显示目录。
14. 作为管理员，我希望目录地址仍带尾斜杠，根地址仍符合我部署的反向代理前缀。
15. 作为管理员，我希望中文与特殊字符的文件名经过 URL 编码后仍能定位到同一节点。
16. 作为管理员，我希望 ETag 与修改时间保持原样，这样同步工具不会把未变的文件重传。
17. 作为管理员，我希望断点续传与缓存校验的下载行为不变。
18. 作为管理员，我希望上传覆盖时旧文件仍进回收站，而不是直接消失。
19. 作为管理员，我希望上传失败时旧文件不受影响，也不留下坏对象。
20. 作为管理员，我希望上传仍按声明长度查配额，超限时明确拒绝。
21. 作为管理员，我希望同步进行时写操作仍被只读窗口拒绝。
22. 作为管理员，我希望凭据未提供或已撤销时仍得到认证挑战，客户端会重新询问密码。
23. 作为管理员，我希望 WebDAV 凭据仍与管理中心登录密码无关。
24. 作为管理员，我希望复制或移动到本机之外或越界的路径被拒绝，而不是被当成内部路径处理。
25. 作为管理员，我希望锁存储不可用时写操作明确失败，而不是静默退化成无锁写入。
26. 作为管理员，我希望把文件移动或复制到自身或其子树仍被拒绝，与现在的状态码一致。
27. 作为管理员，我希望禁止覆盖时目标已存在仍报前置条件失败。
28. 作为管理员，我希望我的写入仍被记进审计日志。
29. 作为管理员，我希望凭据最后一次使用时间仍持续更新，方便判断哪些凭据还在用。
30. 作为系统维护者，我希望协议逻辑能脱离 Web 框架与服务进程直接测，这样改锁规则不用起整套环境。
31. 作为系统维护者，我希望锁存储是可替换端口，测试用内存实现，真实 Redis 实现留在接入层。
32. 作为系统维护者，我希望路径查找与文件空间的同名查询只有一份实现，这样不会改了一处漏了另一处。
33. 作为系统维护者，我希望错误状态码只有一张共享表，这样同一个错误在不同数据面得到一致的状态码。
34. 作为系统维护者，我希望现有的 WebDAV 集成测试与端到端断言不改也能通过，作为每一步迁移的基线。
35. 作为系统维护者，我希望迁移分三步、每步可独立合并，出错能停在中途而不烂尾。
36. 作为系统维护者，我希望锁的冲突、超时、续期、令牌不符与目标路径锁都有进程内测试，不再只靠端到端验证。

## Implementation Decisions

**模块与边界。** 新增 WebDAV 协议模块，放在 API 包内、与上传任务模块并列；对外导出「创建协议处理器」的工厂，入口收标准 Fetch 请求、出口返回标准响应。依赖全部以端口注入：文件空间工厂、锁存储、审计、时钟与已认证的上下文。服务层只保留路由注册与转发。

**认证边界。** WebDAV 凭据的 Basic 解析、管理员加载与「最后使用时间」更新留在服务接入层；模块只接收已认证上下文，但只读窗口、配额、锁与路径权限判断都归模块。

**锁存储。** 锁继续存 Redis（ADR-0005），不迁数据库。模块依赖四个方法的锁端口：读取令牌、不存在时写入、比对令牌后续期、比对令牌后删除；后两个要求「比较与写入」原子完成，由 Redis 实现内部保证。锁记录只存令牌与有效期，不引入 owner 与 Depth。超时头由模块解析为毫秒后传给端口；TTL 仍限定在 60 到 3600 秒、默认 1800 秒。锁键沿用既有的 Redis 前缀，但路径段改用与节点匹配相同的规范化；旧键上的在途锁不做双键兼容，靠既有 TTL 自然过期。

**路径查询。** 与文件空间内部私有的「按父 + 规范化名查活跃子节点」合流为一个共享只读查询；WebDAV 路径解析逐段调用它（每次按名查一行，不再拉取整层再线性扫描）；取父路径时不再重复解析。只动查询，不碰文件空间的事务与写语义。

**三条修复。** 复制与移动在写前检查目标路径的锁；锁键与节点匹配统一使用同一套规范化；复制与移动的目标地址校验来源主机、拒绝路径越界与 NUL。

**错误映射。** 在 API 包内建立一张「领域错误到 HTTP 状态」的共享表，WebDAV 与文件数据面都查它；响应体各自保留（WebDAV 为纯文本、文件数据面为 JSON 错误体）。未知错误统一 500，已删除资源统一 410。WebDAV 只消费领域标准错误码，不引入上传任务专属的稳定码（如租约失效、偏移错位）。

**兼容契约冻结。** 11 个方法（无 PROPPATCH）；OPTIONS 也需认证；PROPFIND 固定属性集合且忽略请求属性集；Depth 只区分 0 与非 0；LOCK 恒为独占写锁、深度无限，忽略 Depth 与请求体；超时头只认整秒格式；条件请求头仍按现有方式判定（不在本次改为完整语法解析）；锁冲突返回 423；锁存储不可用时写操作返回 500；认证挑战带相应响应头；覆盖进入回收站；上传按声明长度查配额；写审计沿用既有动作名。

**注册签名不变。** 服务层注册函数的签名与 11 个方法的注册方式保持原样；现有集成测试与端到端断言不改，作为每一步的基线。

**三步迁移。** 第一步抽处理器与只读方法（能力探测、列目录、下载），行为不变；第二步迁入写方法与锁编排，含三条修复与路径查询合流；第三步启用共享错误状态表（含文件数据面两处口径修正）、删除旧闭包、跑端到端验收。每步都能独立合并。

## Testing Decisions

**好测试。** 只断言外部可见行为：方法返回的状态码与响应头、响应 XML 的关键字段、锁的取得与失效、文件与回收站的真实结果。不断言内部函数调用，不 mock 协议模块自身，每条用例自带数据。

**主接缝：协议处理器。** 直接构造标准 Fetch 请求调用协议模块，返回标准响应；数据库用真实实例，锁用内存端口，身份上下文直接构造。锁的冲突、超时、续期、令牌不符、目标路径锁与 Unicode 等价路径都落在这一接缝。这是本次唯一新增的接缝。

**次接缝：既有的服务层 HTTP 集成测试。** 通过进程内应用实例验证路由注册与转发，以及写路径与文件空间的集成（覆盖进回收站、只读窗口、条件请求）。这一类既有测试继续保留、断言不改，只在新行为上追加。

**真实 Redis。** 锁在真实 Redis 上的行为由既有端到端用例与冒烟脚本守住（上锁、无令牌写入被拒、带令牌成功、解锁），不为本次新建 Redis 集成测试。

**测试位置。** 新增协议测试随既有服务层测试目录，沿用上传任务模块「模块在 API 包、测试在服务包」的先例；不修改测试扫描范围。

**迁移基线。** 每一步的验收都是：既有 WebDAV 集成测试与端到端断言不变且全绿，再加该步新增的进程内用例。

## Out of Scope

- 共享锁、锁深度、锁请求体解析、锁持有者与锁发现属性。
- 条件请求头的完整语法解析（本次保留现有判定方式）。
- PROPPATCH、按请求属性集裁剪响应、把手写 XML 换成 XML 库。
- 查询的批量化（N+1 层数不变，只把整层拉取换成按名查一行）。
- WebDAV 写入改走上传任务模块（ADR-0015 已定不做）。
- WebDAV 凭据管理界面与凭据路由。
- 数据库中的锁表；锁继续留在 Redis。
- 上传时按实际长度复核配额（WebDAV 只保留声明长度预检）。

## Further Notes

- 术语表新增「WebDAV 锁」，并让「租约」条目引用它；ADR-0005 的「租约超时」改为「锁超时」；ADR-0014 删去对 ADR-0012 已不成立的引用。
- 相关架构决策：ADR-0005（Class 2 与 Redis 锁）、ADR-0009（同步只读窗口）、ADR-0010（覆盖进回收站）、ADR-0014（锁留在 Redis 的理由）、ADR-0017（协议模块与锁端口）。
- 锁键规范化方式变化后，旧键上的在途锁不会匹配，最长一小时内自然过期；这是已知且可接受的代价。
- 第三步会让文件数据面的「未知错误」从 404 变 500、WebDAV 的「已删除」从 500 变 410，两处都是修正，需在验收里注明。
- 协议行为在本轮之外保持冻结：验证时除进程内测试外，仍需按 TESTING.md 跑一次 WebDAV 端到端段落（需要 Web、API、Worker 与 Redis 同时在线）。
- 实现议题已拆分为七个：01 共享按名查子节点 → 02 协议处理器与只读方法 → 03 锁端口与原子 Redis 实现 → 04 上锁与解锁迁入 → 05 写方法迁入并删除旧闭包 → 06 复制移动目标锁与目标地址校验 → 07 共享错误状态表。

## Comments

### 2026-12-15 收口（impl-07 / 工单 07）

- 七个实现工单 01–07 均已 resolved；本工单 07 启用共享错误状态表（`packages/api/src/lib/errors.ts` 的 `DOMAIN_ERROR_STATUS` / `httpStatusForDomainError` / `gone()`），WebDAV 入口（`packages/api/src/webdav/errors.ts`）与文件数据面（`apps/server/src/data-plane.ts`）都查它，响应体各自保留纯文本 / JSON。未知错误统一 500、已删除资源统一 410：文件数据面按 ID 的读取/下载/文件夹 ZIP/`ids` 下载对「存在但已软删」返回 410 GONE；WebDAV 按路径仍 404（命名空间语义），GONE→410 由共享表映射并以注入 `gone()` 端口的用例验证（详见 `issues/07-shared-error-status-table.md` 的 R1 决策）。既有 `webdav-protocol-write.test.ts` 中 GONE 旧期望 500 已按新行为改为 410（lead 确认），其余既有断言未改。
- 收口验证（工作树 `ticket-07`）：指定 16 个测试文件 185 条用例全绿（退出码 0）；`bun run check-types` 退出码 0；`bun run lint` 退出码 0；`bun run tracker:check --dir webdav-protocol-module` 退出码 0。
- 最终验收安排：`06-webdav` E2E 段落由 lead 在合入集成分支后按 TESTING.md 运行（`bun run verify:e2e -- 06-webdav`，需要 Web、API、Worker 与 Redis 同时在线），并补 E2E 证据；本轮实现者按约定未启动 dev 服务、未跑 E2E、未改 E2E 断言、未 push。
- 已知限制：当前生产路径无代码主动抛 `gone()`，WebDAV 的 410 仅在收到 `GONE` 领域错误时触发；WebDAV 按路径的软删节点仍为 404。其余见工单 07 Comments。

### 2026-12-15 评审修复（impl-review-fixes）

按 Spec/Standards 评审（`D:\tmp\webdav-protocol-notes\review-spec.md`、`review-standards.md`）完成 A–F 批修复；行为修复均先写失败用例再实现（红→绿记录见下）。分支 `ticket/webdav-review-fixes`。工单 05/06/07 的 Status 与勾选保持不变。

**A. 空白末段绕过锁/规范化不一致（评审 #1，高）**

- `packages/api/src/lib/names.ts`：`normalizeNameKey` 改为 `normalizeNfc(name.trim()).toLowerCase()`，与 `validateNodeName` 的 trim 语义同源；更新 `names.ts`、`nodes.ts`、`webdav/lock.ts` 注释。文件空间同名查找、WebDAV 路径解析、锁键、目标锁与 COPY/MOVE samePrefix 都走同一规范化。
- 用例：`webdav-lock-protocol.test.ts` 新增「空白等价路径与规范化」——LOCK `space.txt` 后 `space.txt%20` 无令牌 PUT、COPY/MOVE 目标为空格写法均 423；`space.txt%20`/`%20space.txt` 带有效 If/Lock-Token 正常覆盖/复制/移动；UNLOCK 后空格写法写入成功；GET/PROPFIND 空格路径命中既有节点。`webdav-lock-store.test.ts` 补锁键 trim 等价；`shared-child-lookup.test.ts` 补查询与 GET 的 trim 命中；`core-rules.test.ts` 补 `normalizeNameKey` trim 断言。

**B. X-Forwarded-Prefix 兼容分支放行 protocol-relative（评审 #3）**

- `packages/api/src/webdav/destination.ts`：新增 `isAbsoluteHttpDestination`（按 WHATWG 规则清理制表符/换行并 trim 后只认 `http://`/`https://`）；无 `x-forwarded-host` 且前缀非空时的放行分支只对显式 http(s) 绝对 URL 生效。`//evil.example.com/...`、`/\t/evil...` 等 protocol-relative 与非 http(s) 目标仍按允许主机集合校验，不匹配 400。
- 用例：`webdav-destination-validation.test.ts` 新增 prefix + `//evil`、prefix + 制表符版 protocol-relative、prefix + `ftp://` 均 400 且不落节点/审计；既有 `https://drive.example.com/api/webdav/...` + prefix 201 保持。
- 已知限制：仅凭 `X-Forwarded-Prefix` 无法证明外部主机合法（兼容分支本身限制）；部署方须由反向代理设置/覆盖 `X-Forwarded-Host`，详见工单 06 Comments。

**C. 目标锁与 Overwrite:F 顺序（评审 #4；用户故事 27）**

- `packages/api/src/webdav/write.ts`：`handleCopyOrMove` 顺序调整为 公共写门（只读 403→锁存储 500→源锁 423）→ Destination 缺失/校验 400 → 源解析 404 → 目标父/名 409/400 → Overwrite F 且目标已存在 412 → 目标锁检查（500/423）→ MOVE 自身 403/子树 409 → fileSpace.copy/move → 审计/状态。
- 语义：目标被锁且默认 Overwrite（T）→ 423（含目标不存在、祖先/根锁）；目标已存在 + Overwrite F → 412（即使被锁也不写）；Overwrite F 且目标不存在但祖先被锁 → 423；有效 If/Lock-Token 放行。
- 用例（`webdav-destination-validation.test.ts`，有意按新顺序调整）：原「目标锁先于源 404/目标父 409/Overwrite 412」改为「源 404、目标父 409、Overwrite F 412 先于目标锁」；源缺失 + 目标被锁 → 404；目标已存在 + 被锁 + Overwrite F → 412（带令牌仍 412）；目标被锁 + 默认 Overwrite T → 423；目标父缺失 + 祖先被锁 → 409（带令牌仍 409）；新增 Overwrite F + 目标不存在 + 祖先被锁 → 423/令牌放行 201。锁存储失败用例先建目标父目录以走到目标锁读取分支。

**D. 文件数据面 410/500 收尾（评审 #2）**

- `apps/server/src/data-plane.ts`：抽 `goneJson(c)` 统一 410 GONE JSON。`/data/nodes/:id/thumbnail` 先 `getNodeById`：存在且软删 → 410；缩略图缺失（ENOENT）→ 404 `缩略图不存在`；其它意外错误 → 500 `{error:"INTERNAL_SERVER_ERROR",message:"服务器处理请求失败"}`；活跃节点行为不变。`/data/download` 改为只要请求 ids 中存在已软删节点 → 410（即使同时含活跃项），仅活跃项正常 200 打包，均不存在/无活跃 → 404。
- 用例（`error-status.test.ts`，有意调整）：混合 `ids`（已删 + 活跃）由旧 200 改为 410 GONE；新增仅活跃项 200 打包断言；新增缩略图软删 410（含缩略图文件仍在）、缺失 404、不存在 404、活跃 200、意外错误 500 不泄漏。
- 已知限制（R1）：share-access 对软删/撤销/过期目标仍抛 NOT_FOUND→404，既有 `share-access.test.ts` 断言不改；WebDAV 按路径软删仍 404，410 仅由 `gone()` 经共享表触发。

**E. 代码清理（Standards #5/#6/#8 与判断项）**

- `packages/api/src/webdav/index.ts` 收窄为外部实际使用面：`createWebdavProtocolHandler`、`WebdavProtocolHandler`、`lockKey`、`resolveForwardedPrefix`、`unauthorizedResponse`、类型 `LockStore`/`WebdavRequestContext`/`WebdavProtocolDeps`；删除 `mapOrpcErrorToResponse`、`checkLock`、`checkWriteLock`、`LOCK_KEY_PREFIX`、paths/resolve/xml 等导出（内部相对导入）。
- `apps/server/src/webdav.ts` 删除本地 `unauthorized()`，改用 `unauthorizedResponse()`（401 + WWW-Authenticate + `需要 WebDAV 认证`，Content-Type 仍为小写 `utf-8`，认证失败响应逐字节不变）。
- `write.ts` 抽 `lockGateResponse(gate)` 统一公共写门与目标锁门的 500/423 文案与映射；`LOCKED_MESSAGE` 收口到 `lock.ts`，`handler.ts` 共用（删除两处 `LOCKED` 重复）；`recordWebdavWrite()` 收口 5 处审计调用。
- 术语：`webdav-lock-protocol.test.ts` 用例标题「取得文件锁」→「取得 WebDAV 锁」；工单 05 Comments「预置文件锁」→「预置 WebDAV 锁」；新代码/新测试中无 WebDAV 锁的「文件锁/上传锁/租约」误用（上传任务 `租约` 为术语表正词）。
- 未做项：不抽测试脚手架（`resolveDatabaseUrl`/`collectSubtreeIds`/`buildServices` 等，沿用仓库既有「每条用例自带数据」模式）；不移除 `createRedisPortLockStore` 回退（既有 `webdav-worker.test.ts` 依赖，已记兼容限制）；不引入 `WEBDAV_METHODS` 共享常量（方法清单改动面小，本轮未动路由注册）。

**F. WebDAV 配额预检用例（评审 #6）**

- `webdav-protocol-write.test.ts` 新增：`saveQuotaSettings` 临时设 `maxFileSizeBytes=5`（try/finally 恢复原值），声明 Content-Length 6 的 PUT → 400「文件大小超过系统限制」且无节点/对象/审计；边界 5 字节 PUT 201 且可读。该行为实现已存在，用例补齐验收缺口（实现前后均为绿）。
- 未跑 E2E（按本轮约定）；真实 Redis 上的 Lua 原子行为仍由 E2E/冒烟与 `webdav-lock-store.test.ts` 的 fake eval 覆盖（已知限制）。
- 已知限制汇总：1) share 软删/撤销/过期仍 404（R1）；2) `createRedisPortLockStore` 为非原子回退（仅在无 ioredis 客户端时构造，既有测试依赖）；3) Destination 主机校验的 prefix 兼容分支仍只在无 `x-forwarded-host` 且目标为 http(s) 绝对 URL 时放行（见工单 06）；4) 字面 `..` 在 Destination 中按 WHATWG URL 折叠，折叠后仍留在 WebDAV 根内时沿用既有语义放行（编码点段仍 400）；5) 方法清单仍分散在服务层路由注册、handler 与 write 分派处（本轮未收敛）；6) 纯空白路径段（如 `%20`）经 trim 后归一为空串，锁键会等同根键；节点名不允许纯空白（`validateNodeName` 400），不存在可被覆盖的同名节点。

验证（工作树 `D:\tmp\webdav-worktrees\ticket-review-fixes`）：

- 指定 16 个测试文件 → 退出码 0，`Test Files 16 passed (16)`、`Tests 202 passed (202)`。
- 额外回归 `apps/server/tests/uploads-overwrite.test.ts`（normalizeNameKey 影响面）→ 退出码 0，`Test Files 1 passed (1)`、`Tests 6 passed (6)`。
- `bun run check-types` → 退出码 0（`Tasks: 7 successful, 7 total`）。
- `bun run lint` → 退出码 0。
- `bun run tracker:check --dir webdav-protocol-module` → 退出码 0。
- 未启动 dev 服务、未跑 E2E、未 push。

### 2026-12-15 最终验收证据（lead / verifier-final-2）

- 集成分支 `integration/webdav-protocol-module` 最终提交：`a66ab13`（`merge: 评审修复（锁规范化、目标锁顺序与错误映射收尾）`；含工单 01–07 与评审修复）。
- `bun run verify`：退出码 0，6/6 步通过，总耗时 208.6s（工单检查 3.5s、只读 lint 6.9s、类型检查 3.6s、单元测试 171.4s（45 个测试文件全部通过）、构建 16.1s、文档链接 7.1s（25 文件 21 链接））。日志：`D:\tmp\cloudstorage-logs\verify-final2.out.log` / `.err.log`。
- `bun run verify:e2e -- 06-webdav`：退出码 0，耗时 15.7s；重预检通过（PostgreSQL 16.16 + 2 个迁移、Redis PING、API `/health`、Web 首页、BullMQ Worker 在线）；Playwright `2 passed (8.1s)`（凭据挂载/读写/复制移动/锁/撤销 6.6s；错误凭据 401 14ms）。日志：`D:\tmp\cloudstorage-logs\e2e-final2.out.log` / `.err.log`。
- 此前阶段验收：工单 02 合并后（`ff9679e`）与工单 06 合并后（`d322374`）各运行过 `06-webdav` E2E，均退出码 0、2 passed。
- 本证据覆盖工单 01–07 的最终集成验收；`webdav-worker.test.ts`、`webdav-prefix.test.ts`、`shared-child-lookup.test.ts`、`tests/e2e/06-webdav.spec.ts` 等既有断言未改，E2E 断言文件未改。
