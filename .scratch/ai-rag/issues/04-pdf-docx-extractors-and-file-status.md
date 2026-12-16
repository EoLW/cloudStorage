# 04: PDF 与 DOCX 解析接入、打包运行验证与文件列表索引状态

**What to build:** 将**文档索引**流水线扩展覆盖 `.pdf` 与 `.docx` 两种核心办公文档，并在文件浏览器中向所有**管理员**展示单个文件的索引状态与手动索引/失败重试入口；同时在全仓生产构建后，于真实 Node.js 运行时验证打包后的后台 Worker 能正常提取 PDF 与 DOCX 正文，确保无打包路径问题或临时文件泄漏。

Blocked by: 03

Status: resolved

- [x] 正文提取器支持 `.pdf`（逐页提取并记录页码区间与摘录）与 `.docx`（按段提取并记录段落区间与摘录）；无文本层扫描版 PDF 标为 `skipped` 且不产出噪声**文档分块**；损坏或加密等业务解析失败记录简明原因并标为 `failed` 后正常返回，不触发队列无效重试风暴。
- [x] 严格执行单文件 20MB 上限，解析过程产生的任何临时文件在 `finally` 中必删。
- [x] 全仓生产构建后，在真实 Node.js 运行时直接运行编译后的 Worker 入口，实测验证能够正常解析样例 PDF 与 DOCX 并产出预期**文档分块**。
- [x] 文件浏览器对支持格式的文件展示**文档索引**状态（就绪、排队/索引中、失败及原因、跳过），所有**管理员**均可对单个文件触发索引或重试失败项。
- [x] 复用深模块测试接缝覆盖正常 PDF、扫描版无文本 PDF、损坏 PDF、正常 DOCX、超 20MB 跳过及临时文件必删断言。

## Comments

- 2026-12-16：已完成工单 04 全部实现与验证：
  - 提取器：`packages/api/src/ai/extractors.ts` 接入 `unpdf`（逐页提取 + `pageStart`/`pageEnd` + 摘录，扫描版无文本层标 `skipped`，损坏/加密标 `failed`）与 `mammoth`（按段提取 + `paragraphStart`/`paragraphEnd` + 摘录，空文档标 `skipped`，损坏标 `failed`），NUL 字节清洗、20MB 上限与 `finally` 临时文件必删；
  - 打包与运行时：`apps/server/tsdown.config.ts` 将 `unpdf` / `mammoth` 列入 `neverBundle`，并在 `apps/server/package.json` 显式声明运行时依赖（避免 Bun isolated linker 下生产 `dist/worker.mjs` 在 Node.js 运行时找不到包）；
  - 文件浏览器：`apps/web/src/lib/file-kinds.ts`、`ai-index-badge.tsx`、`file-list.tsx`、`file-browser.tsx`、`details-drawer.tsx` 接入单文件文档索引状态展示（就绪/旧模型/排队中/索引中/失败及原因/跳过/未索引）、行内快捷重试/索引按钮、右键菜单入口与详情抽屉操作，所有管理员均可触发单文件索引或重试失败项；
  - 验证命令与结果：
    - `bun run lint`（exit 0，409 files checked）
    - `bun run check-types`（exit 0，7/7 packages）
    - `bun run build`（exit 0，6/6 packages，含 `apps/server/dist/worker.mjs` 与 `apps/web` Next.js 生产构建）
    - `bun run test apps/server/tests/ai-pdf-docx-extractors.test.ts apps/server/tests/ai-document-indexing.test.ts apps/server/tests/ai-config-and-probe.test.ts apps/server/tests/ai-queue-and-worker.test.ts apps/server/tests/tsdown-config.test.ts`（exit 0，5 files / 42 tests passed，含真实 Node.js v26.13.1 加载 `apps/server/dist/worker.mjs` 解析样例 PDF 与 DOCX 并校验分块落库及无临时文件残留）
    - `bun run tracker:check --dir ai-rag`（exit 0）
