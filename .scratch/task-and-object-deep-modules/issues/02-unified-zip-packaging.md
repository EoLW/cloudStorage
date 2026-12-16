# 02: 统一 ZIP 打包

**What to build:** 对象深模块提供唯一的 ZIP 打包实现，入口接收根条目、每条目的继续判断、进度回调与跳过回调，输出 Node 可读流。文件数据面的 ZIP 下载改走它，保留调用方提供的根显示名与根文件夹条目；已删除或无活跃对象放置的条目跳过并回调报告，读取或流式传输失败则中止并报错。文件数据面不再保留本地打包与子树实现，适配器只把输出流与错误转成响应。

**Blocked by:** 01

Status: resolved

- [x] 对象模块是 ZIP 打包的唯一实现；文件数据面只适配输出流与错误，不再保留本地打包或子树遍历。
- [x] 打包入口接受根条目、每条目继续判断、进度与跳过回调；对象模块不读取任务表、不依赖任务模块。
- [x] 文件数据面 ZIP 下载保留调用方提供的根显示名与根文件夹条目，ZIP 条目命名与目录结构与现状一致。
- [x] 已删除或无活跃对象放置的条目跳过并进入跳过回调；读取或流式传输失败时中止打包并报错，不再静默跳过。
- [x] 模块级用例覆盖命名、根文件夹条目、跳过、读取失败与进度回调；文件数据面用例覆盖现有成功路径与新增失败行为。
- [x] 既有数据面 ZIP 成功路径断言与 WebDAV 下载相关测试保持通过；模块测试不启动 Web 框架、队列或 Redis。

## Comments

- 2026-12-15 实现子智能体 impl-02（ticket 分支 `ticket/02-unified-zip`，基于 `integration/task-and-object-deep-modules` tip `158549d`；已按负责人接口调整把 `PackZipRoot.name` 设为可选，归档任务 03 可直接传 `roots: nodeIds.map(id => ({ id }))`）。

### 交付

- 对象模块 ZIP 打包：新增 `packages/api/src/objects/zip.ts`，实现唯一 `packZip(db, storage, input)`，经 `createObjectModule(...).packZip(input)` 与 `@cloudstorage/api/objects`（含 `PackZipInput`/`PackZipRoot`/`PackZipSkipped`/`PackZipSkippedReason`/`PackZipProgress` 类型）导出。对象模块不导入任务表、`archives/` 或 `sync/`，不轮询任务状态。
  - 接口与命名：`roots[].name` 可省略，省略时用节点自身 `name` 生成根路径/目录条；显式 `name` 作为根显示名覆盖。`includeDirectoryEntry` 默认 false（归档形态：根文件夹无目录条、文件路径 `<rootName>/...`、根文件条目名为根显示名）；为 true 时（数据面形态）文件夹根先写 `<rootName>/` 空目录条、根文件不写目录条。所有根目录条按根顺序先于文件条；文件条按根顺序 + DFS；根文件/根文件夹的根显示名可不同于节点名；重复根与重复条目按出现次数保留（不跨根去重）。嵌套文件夹不额外写目录条，保持旧 data-plane 观察结果。
  - 跳过与失败：根缺失 → `node_missing`、根已删 → `deleted`、遍历中已删除子节点 → `deleted` 且不下钻、文件条目无活跃放置 → `placement_missing`；`onSkipped.path` 按 `root.name ?? 节点名 ?? id` 回退。跳过项计入 `total/processed`，跳过回调在收集阶段全部先于 `onProgress`。进入打包的条目先 `statObjectByKey` 预检，对象不存在或 stat 失败直接 reject `ObjectError("object_read_failed")`（不返回流、无 `onProgress`）。返回流后 `getObject` 调用失败或流中途失败、以及可读流提前关闭，均中止归档并让返回流以 `ObjectError("object_read_failed")` 报错；不再静默跳过。`shouldContinue` 在每个条目边界（含目录条）调用，返回 false 时中止并让流以 `ObjectError("pack_aborted")` 报错，不调用 `finalize`，不产出完整 ZIP。`onProgress` 每个入包文件条目处理完后调用一次（`processed` 含跳过项，`total` = 入包文件数 + 跳过项数）。
  - 子树走查：`packages/api/src/objects/subtree.ts` 的唯一走查改为读取全部直接子节点（默认仍只返回活跃、已删子节点不下钻），新增根显示名、`dedupeAcrossRoots`（默认 true 保持 01 跨根去重；packZip 传 false 保留重复根）与 `onSkip` 回调；`collectPathEntries`（含 20_000 条目上限）与 `collectNodeIds`（含 `includeDeleted`）语义与 01 用例保持通过。
- 文件数据面：`apps/server/src/data-plane.ts` 删除 `buildZipStream` 与本地 `archiver` 导入；`/data/folders/:id/zip`、`/data/download`、`/data/shares/:token/zip` 统一调用对象模块 `packZip({ includeDirectoryEntry: true })` 并转成 Web 响应流，响应头、文件名与目录结构保持不变。`/data/download` 补上 try/catch，发响应前的对象读取失败映射为 500 JSON；文件夹 ZIP 继续用 `getActiveNode` + 文件夹类型校验保留既有 404/410/400 文案；分享 ZIP 走既有 `shareErrorResponse`/`objectErrorResponse` 映射，不泄漏内部细节；`object_read_failed` 统一为 `{ error: "INTERNAL_SERVER_ERROR", message: "服务器处理请求失败" }`。`streamNodeContent` 导出与 Range/ETag 行为未改。
- 测试：`apps/server/tests/objects-module.test.ts` 新增 10 个 packZip 用例（归档形态命名/DFS/多根顺序、数据面形态目录条顺序与空文件夹、空根/空 roots/省略根名、`onSkipped.path` 回退、跳过理由与 total/processed、预检对象不存在与 stat 失败 reject、getObject 流中途失败与调用失败、`shouldContinue` 边界与 pack_aborted、重复根保留）；`apps/server/tests/error-status.test.ts` 新增 2 个数据面用例（文件夹 ZIP/下载/分享 ZIP 成功路径与缺放置跳过、三处 ZIP 读取失败 500 JSON 且不泄漏细节）。模块测试使用真实 PostgreSQL + 内存存储端口，不启动 Hono/队列/Redis。

### 证据

- `bunx tsc -b packages/api` → 退出码 0。
- `cd apps/server && bunx tsc --noEmit` → 退出码 0。
- `bunx biome check packages/api/src/objects/subtree.ts packages/api/src/objects/zip.ts packages/api/src/objects/index.ts apps/server/src/data-plane.ts apps/server/tests/objects-module.test.ts apps/server/tests/error-status.test.ts` → 退出码 0，`Checked 6 files ... No fixes applied`（本机 Biome 写文件被沙箱拒绝，用 `biome format --stdin-file-path` 对齐格式后只读复检通过）。
- `bun run test -- apps/server/tests/objects-module.test.ts apps/server/tests/error-status.test.ts apps/server/tests/file-space.test.ts apps/server/tests/webdav-worker.test.ts` → 退出码 0，4 文件 71 用例通过（objects-module 30，含新增 10；error-status 23，含新增 2；file-space 11；webdav-worker 7）。
- `bun run test -- apps/server/tests` → 退出码 0，29 文件 325 用例全部通过（真实 PostgreSQL + 内存端口；未启动 BullMQ 或真实 Redis）。
- `bun run tracker:check --dir task-and-object-deep-modules` → 退出码 0（提交前复核）。
- 按契约未在外部工作树运行 `turbo`/`bun run verify`/`build`、E2E 与冒烟；最终全链证据在集成工作区与 06 收齐。

### 偏离与已知限制

- `packZip` 走查不再套用旧 `collectPathEntries` 的 20_000 条目截断（保留 1000 层深度保护）；旧 data-plane 每根 20k、旧 worker 全量 20k 的行为不再由 packZip 继承。若 03 需要旧上限需在归档模块侧显式处理。
- 跳过项在收集阶段即计入 `processed`，因此存在跳过项时首个 `onProgress` 的 `processed` 可能大于 1（例：5 个跳过 + 1 个入包文件 → 首个进度即 6/6）；`onProgress` 只为入包文件条目调用一次，跳过项只走 `onSkipped`。
- 文件数据面在发响应后（stat 预检通过、`getObject` 流中途失败）无法再改为 500 JSON，只能让 ZIP 响应流报错中止；发响应前的 500 JSON 依赖 stat 预检。分享/下载/文件夹 ZIP 都保留根级既有预校验（`getActiveNode`、软删 410、缺 ids 等）以维持既有状态码与文案。
- `getObject` 失败统一包装为 `object_read_failed`；`shouldContinue`/回调自身抛出的非 ObjectError 原样作为流错误抛出。
- 按工单 02 范围未改 `apps/server/src/worker.ts`：`runZipTask`/`runExtractTask` 等旧执行函数保留至 03/04 重写；未改 `implementation-contract.md`、`biome.json`、`.gitignore` 与其他工单文件。
