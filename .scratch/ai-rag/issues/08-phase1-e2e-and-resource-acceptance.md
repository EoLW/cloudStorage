# 08: Phase 1 端到端验收与 2GB 生产压测门禁

**What to build:** 以生产代码零测试分支的方式搭建本地 OpenAI 兼容 HTTP 桩服务（完全对标既有本地 SMTP 桩模式），完成 Phase 1 全栈 Playwright 浏览器端到端验收、E2E 范围映射接入与 2GB 生产节点资源回归门禁，确保全仓验证链绿灯收口。

Blocked by: 04, 07

Status: resolved

- [x] 在 E2E 测试夹具中新增本地 OpenAI 兼容 HTTP 桩服务（支持向量返回、流式回复、改写响应与 `[REFUSED]` 拒答脚本控制），无需真实外网密钥或生产代码测试分支即可驱动真实全栈运行。
- [x] 新增 Playwright 端到端套件（`11-ai-rag.spec.ts`），完整覆盖：**创始人管理员**配置与探活、上传文档自动索引、文件列表状态与单文件重试、多轮带作用域问答与停止生成、短路拒答与模型拒答、四格式引用跳转（含 DOCX 清洗后滚动与超 2MB 文本降级）、作用域目标进**回收站**后会话只读锁，以及**普通管理员**与**分享访问者**的权限隔离。
- [x] 将 AI 模块路径与新 E2E 段落纳入 `e2e:scope` 映射与测试文档，并补齐工具测试验证。
- [x] 完成并记录 2GB 单节点生产资源回归（10MB PDF 解析与并发流式问答内存峰值、无 OOM、临时文件零残留），全量跑通 `bun run verify` 与对应 E2E 段落验收。

## Comments

- 2026-12-16（验收与收口证据）：
  - **本地 OpenAI 兼容 HTTP 桩服务与夹具**：新增 `tests/e2e/helpers/openai-stub.ts`（监听 `127.0.0.1` 随机端口，零生产代码测试分支，提供 1536 维确定性语义向量、可控流式 SSE / 慢速流式中止 / 拆片 `[REFUSED]` 拒答 / 非流式查询改写及请求日志）与 `tests/e2e/helpers/doc-fixtures.ts`（动态生成多页 PDF、OOXML DOCX、多级标题 Markdown、多行 TXT 与 ~2.12MB 超大文本）；同步在 `tests/e2e/reset.ts` 补充 AI 表清理。
  - **全栈 Playwright E2E 验收**：`bun run verify:e2e -- 11-ai-rag` 退出码 `0`（7/7 用例全绿，总耗时 56.1s）。联调过程中发现并修复 2 处真实前端 Bug：
    1. `apps/web/src/components/ai/ai-chat-provider.tsx`：修复 SSE 流结束后与 `session` 事件早发 `getSession` 之间的 React Query 缓存竞态（改为 `cancelQueries` + `fetchQuery(..., staleTime: 0)`）。
    2. `apps/web/src/components/ai/ai-chat-drawer.tsx` 与 `ai-chat-drawer.module.css`：修复 `<Drawer.CloseTrigger />` 默认绝对定位遮挡抽屉顶栏「历史会话」按钮的问题（改为 `position: static`）。
  - **`e2e:scope` 映射与文档**：在 `scripts/lib/e2e-scope-map.ts`、`TESTING.md` 与 `tests/tools/e2e-scope.test.ts` 接入 `11-ai-rag` 段落与 `ai-rag` 规则；`bunx vitest run tests/tools/e2e-scope.test.ts` 退出码 `0`（33/33 通过）。
  - **2GB 生产单节点资源回归实测（Node.js `v26.13.1` + 生产构建产物 `apps/server/dist/worker.mjs` + PostgreSQL 16.16）**：
    - 10.23 MB（60 页）PDF 解析、分块（30 块）与向量化入库：状态 `ready`，耗时 `152 ms`；RSS 基线 `289.55 MB` → 峰值 `349.77 MB`（增量 `+60.22 MB`）；`heapUsed` 基线 `137.92 MB` → 峰值 `159.29 MB` → 结束回落 `133.85 MB`；临时目录残留文件 `0` 个。
    - 8 路并发 SSE 流式问答（混合检索 + 流式输出 + 引用校验 + 落库）：8/8 `completed`，总耗时 `128 ms`，平均延迟 `115 ms`；RSS 峰值 `349.79 MB`（结束回落 `347.57 MB`），`heapUsed` 峰值 `145.62 MB`。
    - 结论：峰值 RSS 约 `350 MB`（远低于 `2048 MB` 单节点内存红线）、无 OOM、临时文件零残留，可直接作为 Phase 2 MCP 制定大文件现场提取上限的实测基线。
  - **全量验证链**：`bun run verify` 6/6 步全绿（`tracker:check` → `lint` → `check-types` → `test` → `build` → `docs:links`）。
