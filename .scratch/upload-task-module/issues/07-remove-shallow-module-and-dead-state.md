# 07: 删除临时路径工具与废弃状态，跑通真实链路

**What to build:** 迁移完成后，最后把只做路径拼接的浅模块删掉、把从未被写入的状态从服务端与前端一并移除，并用真实浏览器链路证明：创建、分片、完成、失败后恢复，四种行为都还在。

**Blocked by:** 04, 05, 06

**Status:** resolved

- [x] 临时路径工具被删除，全仓无残留引用，类型检查通过。
- [x] 从未被写入的状态从序列化、列表过滤、活跃判定与前端标签中消失，删除后无类型错误。
- [x] 真实浏览器链路跑通一次：创建 → 分片 → 完成，状态与字节数正确。
- [x] 失败恢复在真实链路中可复现：租约失效、偏移错位、配额超限三种情况都不再落到原始 JSON。
- [x] 全仓测试与类型检查通过。

## Comments

- 2026-12-10：在集成分支 `integration/upload-task-module` 完成（提交 `a8a83f4`、`75b5393`、`9179e4c`、`d8931b6`、`997b5c8` 及对应 merge）。
  - **浅模块删除**：`packages/api/src/lib/uploads.ts` 整文件删除；临时目录/路径/大小/删除 helper 收敛到模块内部单元 `packages/api/src/uploads/temp.ts`（保留路径越界防护），part/task/finalize/cleanup 改用 `./temp`；`sha256File` 迁到 `@cloudstorage/storage`（`packages/storage/src/hash-file.ts`），worker 与 finalize 改从存储包引用；`routers/uploads.ts` 末尾无用的 `sha256File/sha256Hex/tempUploadPath` re-export 删除。模块索引只导出测试接缝需要的 `ensureUploadsDir`/`tempUploadPath`。grep 证据：`lib/uploads` 0 处残留。
  - **废弃状态删除**：`processing` 从 `lib/serialize.ts` 状态联合、`uploads/list` 与 `storage.delete` 的过滤、客户端 `ACTIVE_STATUSES`/`pauseAll`、上传面板 `STATUS_LABEL` 与 active 判定中一并移除；数据库 `upload_tasks.status` 本就是 text，无迁移。grep 只剩 docx mimetype 里的无关词。
  - **失败提示可读**：`upload-protocol.ts` 新增 `parseUploadErrorBody`，同时取稳定码与服务端 message；`UploadRequestError` 携带可读文案，非 JSON/结构不符/未知码仍退回响应原文。单测先红后绿（`upload-protocol.test.ts`、`upload-controller.test.ts`）。
  - **真实链路发现并修复一个传输缺陷**：浏览器经 Next 同源代理上传满额 4MB 分片时，服务端在读完请求体之前回 403/409，代理侧连接被重置，页面只能看到 `Failed to fetch`（1KB 请求正常，4MB 复现）；租约失效、偏移错位等错误在真实链路不可读。修复：`apps/server/src/data-plane.ts` 在鉴权失败、超长与分片校验错误的响应前先 drain 未读完的请求体；修复后同一真实浏览器请求稳定拿到 `{"error":"lease_lost","message":"分片请求缺少上传租约，请先取得租约"}`。
  - **真实浏览器验收**：新增 `tests/e2e/10-upload-recovery.spec.ts` 六例（5MB 真实多分片完成、状态与字节数、无「处理中」；租约失效自动恢复；偏移错位自动对齐；两类恢复预算耗尽后展示可读原因；配额超限可读提示并恢复原值），全部用真实分片请求注入（不伪造响应体）。实跑：该 spec 6 passed、`03-upload.spec.ts` 3 passed、全量 `bun run test:e2e` 41 passed / 0 failed。
  - **冒烟脚本回归修复**：05 起 `uploads/complete` 校验租约，`live-smoke.ts`/`feature-smoke.ts` 未携带 `leaseId` 会 409；已补租约并实跑通过（live-smoke 14 步、feature-smoke 14 步，含创建→分片→完成、Range、分享、缩略图、WebDAV、ZIP、审计）。工单 03 的最后一项冒烟验收因此关闭。
  - **验证**：`bun run check-types` 7/7；`bun run test` 25 文件 232 例全绿；`bun run build` 全绿；`bun run test:e2e` 41 例全绿。
  - 运行提示：本机 Playwright 与 worker 需 `TMP/TEMP=D:\tmp`（沙箱不允许写用户 Temp），否则 transform cache 与 `mkdtemp` 会 EPERM；不影响产物。
