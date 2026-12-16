# 05: 两级混合检索、多轮改写与 SSE 流式问答后端

**What to build:** 打通从混合检索、多轮条件改写、抗注入提示词组装到 SSE 流式输出与私有**问答会话**持久化的完整后端问答能力。**管理员**可按全**文件空间**、指定文件夹子树或单文件**检索作用域**（严格排除**回收站**）发起多轮流式问答，检索不到依据时零成本短路拒答，流式输出支持 15 秒心跳、客户端中止级联取消与非空半截回答落库，并实时拦截已失效作用域会话的继续提问。

Blocked by: 03

Status: resolved

- [x] 落地私有**问答会话**表与问答消息表（含**引用溯源**快照与 Token 用量）数据库迁移，每个**问答会话**严格归属单个**管理员**并在创建时锁定**检索作用域**。
- [x] 实现两级门控混合检索：强制关联就绪态当前向量模型与维度、排除**回收站**并按**检索作用域**过滤（文件夹走递归子树）；第一级向量路按余弦阈值过滤，关键词路采用 Node.js 内置 `Intl.Segmenter("zh")` 拆词并叠加**展示名**高权重与正文匹配过滤；第二级两路均空时零成本短路拒答，否则仅对达标候选执行 RRF 融合排序（绝不将余弦阈值套用于 RRF 分数）。
- [x] 实现多轮编排：取同会话最近 4 轮且不超过 4,000 字的已完成纯文本历史（不重塞旧**文档分块**），首轮直检，第 2 轮起自动执行带 4 秒超时回退原问题的轻量查询改写；System Prompt 使用上下文标签隔离不可信文档防注入；流式生成前 16 字符缓冲检测并剥离 `[REFUSED]` 前缀防止前端闪烁；流结束正则核验引用编号区间并回写已使用引用标记。
- [x] 数据面挂载 `POST /data/ai/chat/stream`（仅已登录**管理员**可用，拒绝**分享访问者**），响应头强制关闭代理缓冲、每 15 秒发送保活注释帧，按 `session` → `status` → `citations` → `delta` → `done` / `error` 顺序输出；透传中止信号级联取消上游模型请求，中止时非空文本以 `aborted` 落库、零字中止不写空消息。
- [x] 控制面提供本人**问答会话**的列表、详情（含消息与引用快照）与删除接口；当会话绑定的文件夹或文件**节点**进入**回收站**或外键已置空时，服务端将该会话标记为只读并拒绝继续追问，绝不回退全**文件空间**。
- [x] 复用真实 PostgreSQL + 注入 `fetch` + 既有路由/数据面测试接缝，端到端覆盖混合检索门控、作用域与回收站隔离、换模型防混检、多轮改写与超时回退、短路拒答与模型 `[REFUSED]` 去闪烁、越界引用过滤、心跳与中止落库、会话私有隔离及失效作用域只读锁。

## Comments

- 2026-12-16：已完成工单 05 全部实现与验证（分支 `ticket/ai-rag-05`）：
  - 数据库 Schema 与迁移：`packages/db/src/schema/ai.ts` 新增 `ai_chat_sessions`（`user_id` 级联删除、锁定 `scope_type` 与 `scope_node_id` 且目标永久删除时 `ON DELETE SET NULL`）与 `ai_chat_messages`（`session_id` 级联删除、含 `citations` 与 `usage` JSONB 快照）；生成并应用迁移 `packages/db/src/migrations/20261216075639_skinny_talos/migration.sql`。
  - 核心深模块与端点：新增 `packages/api/src/ai/retriever.ts`（两级门控混合检索、`WITH RECURSIVE` 文件夹子树、Node.js `Intl.Segmenter("zh")` 拆词与展示名加权、RRF 融合与两路均空短路）、`packages/api/src/ai/chat.ts`（4 轮 / 4,000 字纯文本历史、第 2 轮起 4 秒超时改写回退、`<untrusted_documents>` 防注入隔离、16 字符 `[REFUSED]` 去闪烁缓冲、`[1]..[N]` 引用核验与 `used` 回写）、`apps/server/src/data-plane.ts`（`POST /data/ai/chat/stream` 含反缓冲响应头、15 秒 `: ping\n\n` 保活心跳、`AbortSignal` 级联取消与 `aborted` 落库 / 零字不落空消息）与 `packages/api/src/routers/ai.ts`（`getChatAvailability`、`listSessions`、`getSession`、`deleteSession` 及失效作用域只读锁）。
  - `bun run db:migrate`：退出码 `0`（migrations applied successfully）；`bun run db:generate`：退出码 `0`（No schema changes）。
  - `bun run lint`：退出码 `0`（Checked 413 files, No fixes applied）。
  - `bun run check-types`：退出码 `0`（7/7 packages successful）。
  - `bun run build`：退出码 `0`（6/6 packages successful，含 `server` tsdown 与 `web` Next.js 生产构建）。
  - `bun x vitest run apps/server/tests/ai-config-and-probe.test.ts apps/server/tests/ai-document-indexing.test.ts apps/server/tests/ai-queue-and-worker.test.ts apps/server/tests/ai-hybrid-retrieval.test.ts apps/server/tests/ai-chat-orchestration.test.ts apps/server/tests/ai-chat-routes.test.ts`：退出码 `0`（6 files / 44 tests 全部通过）。
  - `bun run test`：退出码 `0`（61 files / 707 tests 全部通过）。
  - `bun run tracker:check --dir ai-rag`：退出码 `0`。
