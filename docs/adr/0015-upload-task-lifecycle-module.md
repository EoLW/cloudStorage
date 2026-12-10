# 上传任务全生命周期收口为单一模块

上传的创建与状态迁移在 `packages/api/src/routers/uploads.ts`，分片落盘在 `apps/server/src/data-plane.ts`，过期清理在 `apps/server/src/worker.ts`，临时路径在 `packages/api/src/lib/uploads.ts`。四处各自校验、各自删除，结果是数据面绕过租约与只读窗口。决定把状态机、租约、分片账本、完成与清理收进 `packages/api/src/uploads/` 一个模块，对适配器暴露一组意图方法（创建、取租约/续期/释放、暂停/恢复/取消、追加分片、完成、清理）；router、data-plane 与 worker 退化为各自的协议适配器，成功路径的线缆契约保持不动。

## Considered Options

- **四处分立、抽公共 helper**：`removeTempUpload` 与 `abortMultipart` 已各自重复三次，helper 只能消除代码重复，消除不了校验漂移。已放弃。
- **模块放进 `apps/server`**：会让 `packages/api` 反向依赖 `apps/server`，而当前依赖方向是单向的。已放弃。

## Consequences

- 分片写入开始执行租约、只读窗口与状态校验，这是行为变更，不是纯重构。
- `upload_parts` 从只写残留升级为账本：完成时校验序号连续、总长与逐片校验和。
- 云端与本地两条路径在模块内以策略分支表达，`presign` 与 `completeCloud` 仅作为线缆适配器别名保留。
- 前端需约 40 行改动：分片请求携带租约标识，并按错误码区分租约失效、偏移错位与临时数据缺失。
- 完成流程在真正写对象之前重读任务行、重新校验状态与租约，缩小「入口校验后租约被接管/过期」的窗口；但「已提交对象」与「任务行标记完成」仍是两段写，极端并发下由条件更新兜底，不引入分布式锁。
- 云端完成失败后重建分段会话；若重建本身失败，任务会以空 `storageUploadId` 停在 `uploading`，重新续传需要后续工单补云端会话懒重建（本次未实现）。
- 数据面在错误响应前先读完未读完的请求体（有界到 `CHUNK_LIMIT`）：同源代理在请求体未读完时会重置连接，浏览器只能看到 `Failed to fetch`，可读错误体送不到客户端。

## 线缆词汇

- 分片请求以 `x-upload-lease` 头携带租约标识，值为客户端取得的 `leaseId`；服务端在 CORS `allowHeaders` 中放行该头，否则跨源部署的预检会拒掉分片请求。
- 数据面错误体沿用既有形状 `{ error, message }`，`error` 取 `packages/api/src/uploads/errors.ts` 的稳定码（当前为 `task_not_found`、`forbidden`、`status_not_allowed`、`lease_lost`、`offset_conflict`、`temp_missing`、`read_only`、`quota_exceeded`、`invalid_part`；规格里的「八种错误」不含 `forbidden`，它用于数据面对他人任务的归属拒绝并固定映射 404，保留既有不泄露语义）。该文件是唯一权威，客户端保留一份副本并手工同步。
- 客户端解析错误体 `{ error, message }`：稳定码用于分支（重取租约、对齐游标、归零重传、配额刷新），非空 `message` 作为可读提示展示；非 JSON、结构不符或码未知时退回响应原文。
- 云端直传的分片走对象存储的预签名地址，不经过数据面，租约校验落在 `presign` 与 `completeCloud` 适配器上。
