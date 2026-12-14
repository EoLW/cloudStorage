# 03: 锁存储端口与 Redis 原子实现，统一锁键规范化

**What to build:** 锁的读写改由一个窄端口承担：读取令牌、不存在时写入、比对令牌后续期、比对令牌后删除；后续两个动作必须原子完成。Redis 实现留在服务接入层，协议模块只认端口。锁键改用与节点匹配相同的规范化，用不同大小写或等价 Unicode 写法拼出的路径会命中同一把锁；比对失败的续期与解锁不会动到别人的锁。

Blocked by: 02

Status: resolved

- [x] 锁端口四个方法齐备，续期与删除是「比对令牌后原子执行」。
- [x] Redis 实现位于服务接入层，协议模块不依赖 Redis 客户端。
- [x] 锁键与节点匹配使用同一套规范化；大小写与 Unicode 等价路径命中同一锁。
- [x] 现有写路径的锁检查改走该端口，不再直接操作 Redis。
- [x] 新增用例：令牌匹配才续期、令牌不符不得续期或删除、过期后可重新取得。
- [x] 现有 WebDAV 集成测试与端到端断言不改且通过。

## Comments

### 2026-12-15 实现与验证（impl-03）

实现：

- 协议模块新增窄锁端口：`packages/api/src/webdav/ports.ts` 定义 `LockStore` 四方法 `get(key)`、`setIfAbsent(key, token, ttlMs)`、`compareAndRenew(key, expectedToken, ttlMs)`、`compareAndDelete(key, expectedToken)`；`WebdavProtocolDeps` 增加 `lockStore?: LockStore | null`，供 04 把 LOCK/UNLOCK 迁入模块后直接使用。协议模块只依赖该端口，未导入 ioredis 或 Redis 客户端。
- 新增 `packages/api/src/webdav/lock.ts` 并从 `@cloudstorage/api/webdav` 导出：`lockKey(segments)` = `"webdav:lock:" + segments.map(normalizeNameKey).join("/")`（与节点匹配同源：NFC + 小写；根为 `webdav:lock:`；旧键不做双键兼容，靠既有 TTL 过期）；`checkLock(lockStore, segments, { ifHeader, lockToken })` 沿祖先链检查并返回 `unlocked / locked / unavailable`，保留既有子串匹配（完整 token 或裸 UUID）与「锁存储缺失/读取异常 → unavailable」语义，供 04 直接复用。
- 服务接入层新增 `apps/server/src/webdav-lock-store.ts`：`createRedisLockStore(client)` 用 ioredis 的 `GET`、`SET ... PX ... NX` 与两段 Lua（`GET == ARGV[1]` 才 `PEXPIRE` 续期 / 才 `DEL` 删除）实现四方法；`createRedisPortLockStore(redis)` 在无 ioredis 客户端时以 `get/setNx/set/del` 回退（兼容 `webdav-worker.test.ts` 的 `redis: 内存 RedisPort、redisClient: null`）；`createWebdavLockStore({ redisClient, redis })` 优先 redisClient、其次 redis、均无返回 null。
- `apps/server/src/webdav.ts`：`registerWebdav` 用 `createWebdavLockStore(deps)` 构造并传入锁端口；删除本地 `lockKey`/`redisAvailable`/`checkLock`，LOCK、UNLOCK 与写方法公共门全部改走 `lockStore`，不再直接调用 `context.redis` 做锁读写：
  - LOCK：`!lockStore` → 500 `Redis 不可用，无法提供 WebDAV 锁`；`checkLock` → 423；同路径已有锁且 `If` 含完整 token → `compareAndRenew` 原子续期（令牌不变、TTL 重置；边界处 `compareAndRenew` 失败按 423，不复活旧令牌）；否则 `setIfAbsent` 抢锁。超时解析与 60–3600/缺省 1800 未变。
  - UNLOCK：`!lockStore` → 500 `Redis 不可用，无法释放 WebDAV 锁`；缺令牌 400；`compareAndDelete` 原子删除，未命中（错令牌/锁不存在）409；成功 204。
  - 写门顺序不变：`isWritable` 403 → `!lockStore` 500 `Redis 不可用，无法安全执行 WebDAV 写操作` → `checkLock`：unavailable 500 `Redis 不可用，无法校验 WebDAV 锁` / locked 423 → 各方法业务校验；`checkLock` 改为传入 `{ ifHeader, lockToken }`。
  - 锁存储存在但读写抛错时统一落 500 既有文案（不再落到 `app.onError`），不静默放行。

TDD 红绿记录：

- 先写端口契约与锁键用例 `bun run test -- apps/server/tests/webdav-lock-store.test.ts` → 退出码 1（`lockKey is not a function`）；实现端口与 `lockKey` 后 8 passed。
- 再补 Redis 适配器（假 ioredis 客户端）与适配器选择用例：同命令 → 退出码 1（`Cannot find module '../src/webdav-lock-store'`）；实现适配器后 13 passed。
- 再写接入层集成用例 `bun run test -- apps/server/tests/webdav-lock-integration.test.ts` → 退出码 1（2 failed：NFD 路径的锁键仍为 NFD、失败锁存储的写操作落到旧 ping 文案分支）；接入端口后 8 passed。

验证（工作树根 `D:\tmp\webdav-worktrees\ticket-03`）：

- `bun run test -- apps/server/tests/webdav-lock-store.test.ts apps/server/tests/webdav-lock-integration.test.ts apps/server/tests/webdav-protocol.test.ts apps/server/tests/webdav-worker.test.ts apps/server/tests/shared-child-lookup.test.ts` → 退出码 0；`Test Files 5 passed (5)`、`Tests 54 passed (54)`（锁端口契约/适配器 13、锁接入 8、协议 18、worker 7、共享查询 8）。
- `bun run check-types` → 退出码 0（7 successful, 7 total）。
- `bun run lint` → 退出码 0（`Checked 525 files`，无待修复项）。
- `bun run tracker:check --dir webdav-protocol-module` → 退出码 0（关单后执行）。

新增用例：

- `apps/server/tests/webdav-lock-store.test.ts`（纯内存、不连 DB/Redis）：LockStore 契约（令牌匹配才续期且值不变/TTL 重置；令牌不符不得续期且 TTL/值不变；令牌不符不得删除；匹配才删除；`setIfAbsent` 存活期不覆盖；过期后可重新取得且旧令牌续期/删除不命中）；`lockKey` 规范化（前缀、NFC + 小写、大小写与 NFC/NFD 同一键）；ioredis 适配器用假客户端验证 `SET PX NX`、`compareAndRenew`/`compareAndDelete` 只走 `eval`（不落 `set`/`del`）、Lua 语义与 TTL 行为；`createWebdavLockStore` 的 redisClient 优先/RedisPort 回退/均缺为 null 及回退实现比较语义。
- `apps/server/tests/helpers/memory-lock-store.ts`：可注入时钟的内存 `LockStore`（含 `remainingTtl/keys/clear` 测试观察接口），供 04 起协议直调测试复用；`helpers/memory-redis.ts`：内存 `RedisPort`（TTL/keys），供接入层测试注入。
- `apps/server/tests/webdav-lock-integration.test.ts`（Hono + 真实 `registerWebdav` + 内存 Services + 真实 PostgreSQL，不启服务、不依赖真实 Redis）：LOCK 200 + `Lock-Token` + 锁 XML 与超时 60/600/1800/3600；续期令牌不变且 TTL 重置、错令牌 423 且值/TTL 不变；NFC/NFD 等价路径 LOCK 后规范键 `webdav:lock:<root>/café.txt`、等价大写写入无令牌 423/带 `If` 201、等价 NFD 解锁 204、解锁后覆盖 204；锁 423 优先于 404 且 `If`/`Lock-Token` 放行；UNLOCK 缺令牌 400/错令牌 409 不释放/匹配 204 后可写；只读 403 先于 Redis 不可用 500；`redis` 与 `redisClient` 均空时 LOCK/UNLOCK/PUT/MKCOL/DELETE/COPY/MOVE 全部 500 且不落库；锁存储存在但操作抛错时 500 既有文案且不落库。

说明与偏差：

- 现有 `webdav-protocol.test.ts`、`webdav-worker.test.ts`、`shared-child-lookup.test.ts` 与 E2E `06-webdav` 断言均未修改；前三个已随验证命令通过。按本轮约定未启动 dev 服务、未跑 E2E，`06-webdav` 由 lead 在集成验收阶段运行。
- 无 ioredis 客户端时的 `RedisPort` 回退实现（`get` 后 `set`/`del`）非原子，仅用于既有测试/降级场景；生产路径（`redisClient` 非空）始终走 Lua，真实 Redis 原子性由 E2E/冒烟守住。
- 锁存储存在但 Redis 操作抛错时，写方法统一返回 500 `Redis 不可用，无法校验 WebDAV 锁`（旧实现在 ping 失败分支返回 `无法安全执行 WebDAV 写操作`，且 `set`/`del` 异常会落到 `app.onError`）；两处均 500、不静默放行，文案仍属既有文案集合。
- 未修改 `.scratch/dev-environment-hardening/implementation-contract.md` 及其他工单文件；未 push。

### 最终验收（lead，`a66ab13`）

- 合入评审修复后，`bun run verify` 退出码 0（6/6 步、45 个测试文件全部通过）；`bun run verify:e2e -- 06-webdav` 退出码 0、Playwright 2 passed；覆盖工单 01–07。证据与日志见 `spec.md` 的「最终验收证据」。
