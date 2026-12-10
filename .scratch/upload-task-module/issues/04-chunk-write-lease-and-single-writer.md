# 04: 分片写入校验租约，保证同一时刻只有一个写入者

**What to build:** 写入时校验租约持有者与有效期，并以条件更新一次完成校验与进度推进：两个标签页同时向同一文件追加时，只有一个能成功，另一个收到明确的「租约失效」或「偏移错位」，客户端据此重取租约或对齐游标，而不是互相覆盖。

**Blocked by:** 03

**Status:** resolved

- [x] 租约标识不匹配或已过期时写入被拒，返回租约失效（映射为 403）。
- [x] 进度推进采用条件更新（任务 + 租约 + 已写入字节），影响 0 行视为冲突，不使用行锁。
- [x] 同偏移的两个并发请求只有一个成功，另一个得到可区分的冲突错误，不会双写。
- [x] 客户端分支完整：租约失效后重取再发、偏移错位后拉任务对齐、临时数据缺失则归零重传。
- [x] 租约失效后另一个标签页能接管并继续，旧标签页不再写入。
- [x] 负面用例：并发同偏移、租约过期、跨标签页接管。
- [x] 客户端对应三条恢复路径各有单测。

## Comments

- 2026-12-10：分片写入开始校验租约，单写者由「进程内串行 + 条件更新」两层保证。
  - 新增 `packages/api/src/uploads/lease.ts` 的 `hasValidUploadLease` / `assertUploadLease`：标识相符且未过期才算持有租约；写入、云端签名与后续的完成都过这一关，释放不校验（保持「释放永远放行」）。租约相关判定只此一处。
  - `packages/api/src/uploads/part.ts` 的 `append` 在落盘前依次判：模式 → 偏移合法 → 状态 → 租约（缺失/不符/过期一律 `lease_lost`）→ 幂等/偏移错位 → 只读 → 声明大小。之后进入按任务标识的进程内串行区：回读一次任务行，状态、租约与 `uploaded_bytes` 再判一遍，进度被别的请求推进就返回 `offset_conflict` 且一个字节都不写。
  - 进度推进是一条条件更新：`WHERE id = ? AND status = 'uploading' AND lease_id = ? AND lease_expires_at > ? AND uploaded_bytes = ?`，影响 0 行时回读一次区分「租约失效 / 状态变化 / 偏移错位」；租约时刻取落盘之后的时间，避免大分片跨过有效期仍能提交。没有使用行锁。
  - 为什么还要进程内串行：条件更新只能保证进度与账本不双写，挡不住两个请求同时改同一个临时文件（数据面每个请求都会新建一次模块，所以锁挂在模块作用域）。单节点部署下这一层足够；跨进程仍由条件更新兜底，没有引入分布式锁。
  - 临时数据缺失的语义补齐：`uploaded_bytes > 0` 但临时分片不在或变短时，条件更新把进度归零、清掉该任务的分片账本，再抛 `temp_missing`。否则客户端「归零重传」会一直撞在旧进度上，永远无法继续——这是 03 遗留的缺口，本步一并修掉。条件不成立（已被接管）时不动别人的账本，改抛冲突错误。
  - 释放租约只清自己名下的：`releaseLease` 缺少租约标识时不再无条件清空 `lease_id`。旧标签页卸载/心跳发现被接管后 `leaseId` 已被清空，若无条件释放会把接管者的租约一起清掉，直接破坏「另一个标签页能接管并继续」。
  - 数据面 `/data/uploads/:id/chunks` 读取 `x-upload-lease` 并原样转发给模块；端点仍不判断任何东西。`lease_lost` 映射为 403（`apps/server/src/data-plane.ts` 原有映射表）。`completeCloud` 的租约校验按 ADR-0015 留给 05（完成流程重做），本步只把云端写入路径的 `presign` 纳入校验：没有有效租约不签发上传地址。
  - 客户端（`apps/web/src/lib/upload-controller.ts`）按错误码分支，恢复预算每任务 3 次：
    - `lease_lost` → 重新 `acquire`，接管后拉一次任务对齐进度再重发；抢不到有效租约（另一个标签页还活着）则整条任务转 `waiting`，不再发分片。
    - `offset_conflict` → `uploads/get` 拉任务，把游标对齐到服务端 `uploadedBytes` 再继续。
    - `temp_missing` → 游标与界面进度归零，从 0 重传。
    - 心跳返回 `held: false`（被接管）时立刻停手：清本地租约、中止请求、任务转 `waiting`，并标记 `leaseHeld=false` 让释放不会误清接管者的租约。
    - 新增 `UploadApiPort.uploads.get`（对应既有 `uploads/get` procedure）；`presign` 入参新增 `leaseId`。
  - 跨标签页接管用例同时验证「旧标签页不再写入」：旧租约过期后新租约接管，旧标签页写入返回 `lease_lost`，临时文件与进度保持新写入者的状态。
  - 用例：模块接缝 `apps/server/tests/upload-part.test.ts` 新增 6 例（缺租约、租约不符、租约过期、同偏移并发、跨标签页接管、临时缺失归零后重传），并改造既有 9 例为带租约调用；数据面 `upload-part-route.test.ts` 新增 2 例（缺头/租约不符均 403 `lease_lost`）并让分片请求带 `x-upload-lease`；模块层补「释放租约缺少标识时不动别人的租约」；客户端 `apps/web/tests/upload-controller.test.ts` 新增 4 例（三条恢复路径各一例、心跳发现被接管后停止写入）。
  - 两条冒烟脚本（`feature-smoke.ts`、`live-smoke.ts`）改为把 `uploads/lease` 返回的租约标识放进 `x-upload-lease` 头，否则会被新的租约校验拒绝。本环境仍无法起真实实例，两支脚本未实跑。
  - 验证：`bun run check-types` 通过；`bun run build` 通过；`bun run test` 全仓 202 例通过（含本次新增 12 例）。
- 2026-12-10（评审收尾）：
  - 取消也校验租约（规格「写入、完成、取消都校验租约持有者与有效期」）：任务正被有效租约持有时，别的页面取消会被拒（`lease_lost`）；没有有效租约（暂停、排队、已过期）时取消照旧放行，所有者总能收尾。控制面 `uploads/cancel` 因此多一个可选 `leaseId`，客户端改成「先带租约取消、再释放」，避免旧标签页把正在写入的上传停掉。
  - `presign` 的 `leaseId` 改为可选：缺字段与租约不符一律按租约失效拒绝，成功路径的其它字段与形状不变，符合「允许新增拒绝语义、不改成功路径」。
  - 释放租约缺标识时只清理已失效的租约（空或已过期），不碰接管者正在用的那把；「释放永远放行」体现在请求不报错上，而不是无条件清空。
  - `temp_missing` 归零后把旧临时分片 `rm` 掉（原先是吞掉错误的 `truncate`），从 0 重传不会留下旧尾巴。
  - 按评审收敛代码：模块索引不再导出无人使用的 `hasValidUploadLease`/`UploadLeaseState`/`notWritableError`（ADR-0015 的「只暴露六个意图方法」）；租约失效文案收敛到 `leaseLostError()`；`withTaskLock` 去掉恒为同一实例的形参；客户端三条恢复路径共用 `PartRecoveryContext`，「被接管 → 清租约 + 置 waiting」收敛为 `markWaiting`。
  - 完成（`complete` / `completeCloud`）的租约校验仍留给 05：那一步会把两条完成流程合到同一入口，校验放在入口处才不会两处各写一遍。
  - 复验：`check-types`、`build` 通过，`bun run test` 全仓 204 例通过（新增 14 例）。
