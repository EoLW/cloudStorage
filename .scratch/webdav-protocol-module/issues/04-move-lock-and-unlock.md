# 04: 上锁与解锁迁入协议模块

**What to build:** 上锁与解锁的处理改由协议模块执行：锁冲突返回 423、令牌格式不变、超时按请求的整秒数生效（限定在 60 到 3600 秒、缺省 1800 秒）、续期不换令牌、错误令牌解锁失败。响应里的锁 XML 与现有客户端预期一致。

Blocked by: 03

Status: resolved

- [x] 上锁与解锁由模块执行；模块只通过锁端口访问锁存储。
- [x] 锁冲突返回 423；令牌格式、超时取值与续期行为与现在一致。
- [x] 错误令牌解锁失败且不释放原锁；锁存储不可用时返回 500，不静默放行。
- [x] 写方法的锁检查继续通过模块完成。
- [x] 新增进程内用例：取得、冲突、超时、续期、错误令牌、解锁。
- [x] 现有 WebDAV 集成测试与端到端断言不改且通过。

## Comments

### 2026-12-15 实现与验证（impl-04）

实现：

- `packages/api/src/webdav/handler.ts`：新增 LOCK、UNLOCK 协议处理，只通过 `deps.lockStore` 端口（`get/setIfAbsent/compareAndRenew/compareAndDelete`）与模块内 `lockKey`/`checkLock` 访问锁，不导入 Redis 或服务层；`WebdavProtocolDeps.lockStore` 缺失/null 时按既有文案返回纯文本 500。
  - LOCK：Timeout 解析沿用 `/Second-(\d+)/`（大小写敏感、取第一处匹配），夹在 60–3600 秒、缺省 1800；先 `checkLock`（只传 `If`，沿自身到根的祖先链，完整 token 或裸 UUID 子串匹配）→ 423；同路径已有锁时 `If` 含完整 token 才 `compareAndRenew`（令牌不变、TTL 重置；比较失败按 423，不复活/不覆盖）；无锁时生成 `opaquelocktoken:<uuid>` 并 `setIfAbsent`，未抢到 423；成功 200 + `application/xml; charset=utf-8` + `Lock-Token: <token>` + `buildLockResponse`（忽略 Depth 与请求体，恒独占写、depth infinity；lockroot 对非根不补尾斜杠、根为 `/webdav/` 且尊重 `X-Forwarded-Prefix`）。锁操作抛错兜成 500 `Redis 不可用，无法提供 WebDAV 锁`。
  - UNLOCK：缺锁存储先 500 `Redis 不可用，无法释放 WebDAV 锁`；`Lock-Token` 去尖括号后为空 400 `缺少 Lock-Token`；`compareAndDelete` 未命中（无锁/错令牌/已过期）409 `锁令牌不匹配`；成功 204 空体；抛错兜成 500 既有文案。
- `packages/api/src/webdav/lock.ts`：新增并导出 `checkWriteLock(lockStore, segments, { ifHeader, lockToken })` 与 `WriteLockGateResult`，把写门结果分为 `ok / locked / unavailable(store-missing | store-error)`，供接入层与 05 写方法复用；`checkLock` 与 `lockKey` 语义未改。
- `apps/server/src/webdav.ts`：LOCK/UNLOCK 与其他只读方法一样在认证后转发给协议处理器；删除服务层 LOCK/UNLOCK 闭包实现；写方法公共门改调 `checkWriteLock`，顺序与文案保持：只读 403 → 锁存储缺失 500 `Redis 不可用，无法安全执行 WebDAV 写操作` → 锁读取异常 500 `Redis 不可用，无法校验 WebDAV 锁` → 锁 423 `资源已被锁定` → 业务校验；服务层不再直接操作锁端口。
- 读方法、认证、`registerWebdav(app, deps)` 签名与 11 方法注册方式未改动。

TDD 红绿记录（均在工作树根 `D:\tmp\webdav-worktrees\ticket-04`，`bun run test -- apps/server/tests/webdav-lock-protocol.test.ts`）：

- 先写 LOCK 取得/超时/根与目录路径用例 → 退出码 1（4 failed，均 405 不支持的 WebDAV 方法）；在处理器实现 LOCK 取得后 → 退出码 0（4 passed）。
- 补冲突/祖先锁/忽略 Depth 与请求体用例 → 退出码 1（祖先与根锁未拦截返回 200；另有一处断言把路径中的 `shared` 误判为响应体字段，已修正）；实现 `checkLock` 祖先检查后 → 退出码 0（8 passed）。
- 补续期、比较失败、Unicode NFC/NFD 等价路径用例 → 退出码 1（2 failed：续期仍返回 423）；实现同路径已有锁的 `compareAndRenew` 分支后 → 退出码 0（11 passed）。
- 补 UNLOCK 用例 → 退出码 1（3 failed，均 405）；实现 UNLOCK 后 → 退出码 0（14 passed）。
- 补锁存储缺失/抛错用例 → 退出码 1（1 failed：`compareAndDelete` 抛错未兜住，`redis down` 未捕获）；为 LOCK/UNLOCK 加错误兜底后 → 退出码 0（16 passed）。
- 补非法编码/NUL 路径顺序用例：初版 `%2e%2e` 越界用例被 URL 规范化为合法路径（非实现问题），改为非法编码与 NUL 后通过；最终直调用例 17 条。追加 Hono + 内存 RedisPort 写锁门用例 2 条（首次运行因过度断言覆盖后对象数为 1，实际旧对象保留为 2，已改为只断言状态/空体），迁移前后均绿。
- 写锁门 Hono 用例在迁移前即通过（复用 03 的 `checkLock` 行为，作为回归基线）；随后抽出 `checkWriteLock` 并重构服务层后仍通过。

验证（工作树根）：

- `bun run test -- apps/server/tests/webdav-lock-protocol.test.ts apps/server/tests/webdav-lock-store.test.ts apps/server/tests/webdav-lock-integration.test.ts apps/server/tests/webdav-protocol.test.ts apps/server/tests/webdav-worker.test.ts apps/server/tests/shared-child-lookup.test.ts` → 退出码 0；`Test Files 6 passed (6)`、`Tests 73 passed (73)`（新增锁协议/写锁门 19、锁端口契约 13、锁接入 8、协议 18、worker 7、共享查询 8）。
- `bun run check-types` → 退出码 0（`Tasks: 7 successful, 7 total`）。
- `bun run lint` → 退出码 0（`Checked 526 files in 1902ms. No fixes applied.`）。
- `bun run test -- apps/server/tests/webdav-prefix.test.ts` → 退出码 0；`Test Files 1 passed (1)`、`Tests 2 passed (2)`（`resolveForwardedPrefix` 再导出契约）。
- `bun run tracker:check --dir webdav-protocol-module` → 退出码 0（`✓ 工单检查通过：扫描 1 个功能目录、8 个文件`，关单后执行）。

新增用例 `apps/server/tests/webdav-lock-protocol.test.ts`：

- 直调协议处理器 + 内存 `LockStore`（不连 DB/Redis、不启服务；LOCK/UNLOCK 不读取 DB/存储/队列，使用最小已认证上下文）：取得（200、`Lock-Token` 格式、完整锁 XML、锁键/TTL；文件、根、目录；`X-Forwarded-Prefix`）；Timeout 13 组（缺省 1800、60/3600 夹取、`second-600`/`Second-abc`/`Infinite` 回退、`Second-12.5`→60、取第一个匹配）；同路径冲突（无令牌/错令牌 423 且原锁值与 TTL 不变）；目录/根祖先锁阻止子路径，完整 token 与裸 UUID 放行；忽略 `Depth` 与请求体（含坏 XML、shared/owner 请求）；续期（完整 token 200 令牌不变 TTL 重置、裸 UUID 不续期、`compareAndRenew` 失败 423 且不覆盖）；NFC/NFD 与大小写等价路径的冲突/续期/解锁；UNLOCK 无锁/错令牌/已过期 409、缺令牌与 `<>` 400、正确令牌（含不带尖括号）204、过期后可重新取得；`lockStore` null/未注入与各操作抛错的 500 文案及不落锁；非法编码/NUL 路径在锁逻辑前 400。
- Hono + `registerWebdav` + 内存 `RedisPort` + 真实 PostgreSQL（按现有范式清理）：LOCK 后无令牌 PUT 423、带 `If` 令牌 PUT 201、UNLOCK 后 PUT 204；目录锁阻止子路径 PUT，带 `Lock-Token` 放行。

说明与偏差：

- 现有测试与断言未改：`webdav-lock-store.test.ts`、`webdav-lock-integration.test.ts`、`webdav-protocol.test.ts`、`webdav-worker.test.ts`、`webdav-prefix.test.ts`、`shared-child-lookup.test.ts` 与 E2E `06-webdav` 断言均未修改；除 `webdav-prefix.test.ts` 额外单跑通过外，其余已随验证命令通过。按本轮约定未启动 dev 服务、未跑 E2E，`06-webdav` 由 lead 在集成验收阶段运行。
- 新增 `checkWriteLock` 为写门 helper（服务层当前写方法与 05 可复用）；未提前迁移五个写方法。
- 模块仍只依赖 `LockStore` 端口；`lockKey` 规范化、祖先检查语义、错误文案与响应体形状未变。
- 未修改 `.scratch/dev-environment-hardening/implementation-contract.md` 及其他工单文件；未 push。

### 最终验收（lead，`a66ab13`）

- 合入评审修复后，`bun run verify` 退出码 0（6/6 步、45 个测试文件全部通过）；`bun run verify:e2e -- 06-webdav` 退出码 0、Playwright 2 passed；覆盖工单 01–07。证据与日志见 `spec.md` 的「最终验收证据」。
