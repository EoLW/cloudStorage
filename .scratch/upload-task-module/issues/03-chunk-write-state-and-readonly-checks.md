# 03: 分片写入迁入模块，补状态、大小与只读校验

**What to build:** 分片写入改由模块执行，并在落盘之前判断任务状态、声明大小与只读窗口：暂停或失败的任务写了会被拒，写入量不能超过任务声明的大小，同步进行期间上传会被明确拒绝，而不是先写进去再补偿删除。

**Blocked by:** 01, 02

**Status:** resolved

- [x] 分片写入由模块完成，数据面只剩鉴权、读请求流、把模块错误映射成 HTTP 码。
- [x] 暂停、失败、排队中的任务写分片会得到状态类错误，任务状态不会被悄悄改回上传中。
- [x] 写入量超过声明大小被拒，不落盘。
- [x] 只读窗口在写入入口拦截；被拒时临时数据没有增长。
- [x] 偏移小于已写入字节仍返回 200 与当前进度（幂等语义不变）。
- [x] 偏移大于已写入字节返回偏移错位，客户端据此重新对齐。
- [x] 临时数据缺失返回数据缺失，提示需要重新开始。
- [x] 负面用例齐全：暂停写入、只读写入、超量写入、幂等重发、偏移跳跃、临时文件缺失。
- [x] 现有分片冒烟脚本仍通过（已在真实实例实跑，见 2026-12-10 工单 07 的 Comments）。

## Comments

- 2026-12-10：分片写入迁入模块。
  - 新增 `packages/api/src/uploads/part.ts`：`createPartAppender` 是分片写入的唯一入口，顺序为「模式 → 偏移合法 → 状态 → 只读窗口 → 幂等/偏移错位 → 声明大小 → 临时数据 → 流式落盘 → 条件更新 → 记账」。状态只接受 `uploading`，暂停、失败、排队、恢复中一律 `status_not_allowed`，且进度更新不再顺带把状态写成 `uploading`。
  - 声明大小的两道闸：`Content-Length` 在落盘前比对，缺失时由流内计数兜底；超量、长度不符、校验和不符都会 `truncate` 回本次写入之前的偏移，拒绝不留半截字节。临时数据缺失/变短返回 `temp_missing`，提示重新开始上传。
  - 进度推进改为条件更新（任务 + `uploading` + `uploaded_bytes = offset`），影响 0 行返回 `offset_conflict`；租约校验与单写者留给 04，此处不引入行锁。
  - `packages/api/src/uploads/state.ts` 增加 `WRITABLE_UPLOAD_STATUSES` 与 `assertWritableStatus`（带各状态可读文案）；模块接口新增 `appendPart`，入参为数据面转发的请求体。命名按 GLOSSARY.md 的「分片」条目（_避免_：分块、chunk）用 part，只有既有的 `/chunks` 路由、`chunkSize`、`x-chunk-checksum` 保留原名。
  - 数据面 `/data/uploads/:id/chunks` 退化为：鉴权 → 解析 offset → 读请求流 → 委托模块 → 把模块错误码映射成 HTTP（`status_not_allowed`/`offset_conflict`/`temp_missing` → 409，`read_only`/`lease_lost`/`forbidden` → 403，`invalid_part` → 400，`task_not_found` → 404）。错误体仍是 `{ error, message }`，但 `error` 从框架码换成 ADR-0015 的稳定码，客户端 02 步已能解析。
  - 分片账本的 `checksum` 改为服务端算出的 SHA-256（客户端上报值只用于比对），供 05 的逐片校验使用。
  - 用例：`apps/server/tests/upload-part.test.ts`（模块接缝 9 例：追加/状态/只读/超量/幂等/偏移跳跃/临时缺失/空分片/回滚）与 `apps/server/tests/upload-part-route.test.ts`（数据面 9 例：状态码与错误体、含校验和与未登录、任务不存在）。
  - 分片冒烟脚本（`tests/feature-smoke.ts`、`tests/live-smoke.ts`）在写分片前都会先 `uploads/lease acquire`，与新「只有 uploading 可写」的前置条件一致；但本环境没有可用的运行实例（`varlock/auto-load` 在此沙箱内启动即退出，live-smoke 还要求已知管理员口令），所以这两支脚本**未实跑**，收尾清单里保留未勾选。替代证据是数据面用例复刻了同样的请求形状（`offset=0` + `content-length` + `x-chunk-checksum`）。
- 2026-12-10（评审收尾）：
  - 命名按 GLOSSARY.md 从 chunk 改为 part（`part.ts`、`createPartAppender`、`appendPart`、`PartBody`），避免继续扩散术语表排除的词。
  - 数据面的 500 不再自造 `UPLOAD_FAILED` 码：非模块错误直接上抛，交给应用级 `onError` 统一返回 `{ error: "INTERNAL_SERVER_ERROR" }`，错误体里的 `error` 只用 `uploads/errors.ts` 的稳定码。
  - `adminContext` 改为在鉴权通过后收窄 `context.user` 的类型，分片端点不再重复判空。
  - 补充空分片用例（`invalid_part`，不推进进度）。
  - 状态从 `resolved` 改为 `ready-for-human`：分片逻辑已在应用实例（`createApp`）与真实数据库上验证，但冒烟脚本与浏览器端到端验收仍需要在有运行实例的环境里由人跑一次。
  - 按 Spec 评审再收一轮：数据面不再自己判断偏移，`?offset=abc` 直接进模块的 `invalid_part` 分支（HTTP 400）；缺请求体与超过 64MB 的传输层护栏也改用 `invalid_part` 码，端点上不再出现框架码。他人的任务映射为 `404 forbidden`，与改造前一样不泄露任务是否存在，并补了「别人的任务」与「偏移不合法」两条用例。
  - 两处超出 03 清单但有意保留：分片校验和改由服务端计算落库（05 的验收项，这里顺手完成，避免先写一版会采信客户端值的账本）；空分片返回 `invalid_part`（`written === 0` 的自然边界，否则会留下 size=0 的账本行）。
- 2026-12-10（工单 07 收尾）：最后一项冒烟验收关闭。
  - 真实实例（Web 3001 / API 3000 / Worker / Postgres / Redis）上先修了 05 引入的回归：`uploads/complete` 开始校验租约后，`apps/server/tests/live-smoke.ts` 与 `feature-smoke.ts` 未携带 `leaseId`，完成请求会 409 `lease_lost`；两支脚本已改为携带租约完成（提交 `640c641`）。
  - 实跑结果：`live-smoke.ts` 14 步通过（登录、会话、目录/文本文件、创建任务 → 分片 → 完成、Range 206、分享、WebDAV PROPFIND、健康检查）；`feature-smoke.ts` 14 步通过（收藏/搜索、回收站、分享密码与 ZIP、异步打包解压、PNG 缩略图、WebDAV 全方法、邀请、审计、存储状态、设置）。
  - 运行环境提示：需设置 `TMP/TEMP=D:\tmp`，否则 worker 的 `mkdtemp` 在本机沙箱下 EPERM。
