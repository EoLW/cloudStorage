# 附件：Vercel AI SDK 技术栈选型评估

- **评估日期**：2026-12-22
- **关联文档**：[AI Agent 扩展计划（Phase 3–4）](../roadmap-ai-agent.md)
- **关联架构决策**：[ADR-0012](../adr/0012-single-node-deployment-for-v1.md)、[ADR-0019](../adr/0019-ai-rag-in-postgres-and-isolated-queue.md)、[ADR-0020](../adr/0020-mcp-stateless-http-and-path-sandbox.md)、[ADR-0021](../adr/0021-private-chat-session-lifecycle.md)

---

## 一、核心结论

**现阶段（基于已落地的私有文档 RAG 问答 + 无状态 MCP Server 形态）不需要引入 Vercel AI SDK（`ai` / `@ai-sdk/*`）。**

在当前产品范围内引入 Vercel AI SDK 几乎没有不可替代的边际增益，反而会引入协议适配摩擦、前端双份状态源风险和持续的大版本依赖维护成本。

**演进决策**：将 Vercel AI SDK 列为 **Phase 3–4 的条件引入组件**——当项目进入「网盘内置多步 AI Agent」「多厂商原生能力/多模态」或「结构化 AI 流水线」阶段时，**仅在后端 `packages/api/src/ai/` 适配层局部引入 AI SDK Core + Provider**，前端仅在真正需要 Generative UI（思考链、工具轨迹、人工审批卡片）时再评估演进流式协议与 `@ai-sdk/react`。

---

## 二、调研基线

### 2.1 当前项目技术栈与 AI 实现盘点

- **基础版本基线**：`next@16.4.6`、`react@19.3.1`、`hono@4.13.18`、`zod@4.6.7`、`typescript@6.0.3`、`drizzle-orm@1.0.0-rc.6`、`@modelcontextprotocol/sdk@1.32.2`、`bullmq@6.7.11`、`bun@1.4.5`。
- **资源基线**：面向 2C / 2GB 单节点自托管部署；Phase 1 生产构建实测（10.23 MB / 60 页 PDF 解析向量化，以及 8 路并发流式问答）进程峰值 RSS 约 **350 MB**（见 [AI 私有文档问答部署与配置](../ai-rag.md)）。
- **现有 AI 自研实现体量与边界**：
  - `packages/api/src/ai/client.ts`（665 行）：零外部依赖，通过可注入 `fetch`/`sleep` 实现确定性单测；提供 `chatCompletion`、`chatCompletionStream`（含 `stream_options.include_usage`）、`createEmbeddings`（含 `sendDimensions` 开关与维度一致性校验），内置 429 `Retry-After` 退避与 `AbortSignal` 级联中止。
  - `packages/api/src/ai/chat.ts` 与 `apps/server/src/data-plane.ts`（`POST /data/ai/chat/stream`）：固定管线 RAG（上下文追问改写 → PostgreSQL 混合检索 → 拒答短路或流式生成 → 前 16 字符 `[REFUSED]` 无闪烁拦截 → 流尾引用编号正则核验 → 事务持久化），支持 15 秒 Nginx 保活注释与中止态非空内容落库。
  - `apps/web/src/lib/ai-chat-sse.ts`（203 行）与 `apps/web/src/components/ai/ai-chat-provider.tsx`（663 行）：严格实现 [ADR-0021](../adr/0021-private-chat-session-lifecycle.md) 的多管理员缓存隔离、跨页继续生成、右侧抽屉互斥、`selectionVersion` 竞态保护、绑定节点入回收站/清除后自动锁定只读、TanStack Query 历史同步以及点击引用直达 `PreviewDialog` 原文定位。
  - **测试覆盖**：已建立 9 个后端与前端 AI 单元/属性测试文件，核心边界均处于受保护状态。

### 2.2 Vercel AI SDK 能力核对（v6 线）

- **Core 与 Agent 编排**：提供 `streamText`、`generateText`、`ToolLoopAgent`（自动多步工具调用循环与停止条件控制）、`embed` / `embedMany`、Zod v3 & v4 原生兼容的结构化输出与工具参数 Schema 校验。
- **多厂商 Provider 生态**：除 `@ai-sdk/openai-compatible`（支持任意 OpenAI 兼容接口及 Ollama / vLLM / LM Studio / 中转站）外，还提供 `@ai-sdk/anthropic`、`@ai-sdk/google`、`@ai-sdk/openai` 等原生协议适配器，统一抽象 `reasoning` 思考链、Prompt Caching 与多模态输入。
- **UI 流式协议与前端 Hook**：通过 `toUIMessageStream()` / `createUIMessageStreamResponse()` 输出结构化 `UIMessageStream`（`x-vercel-ai-ui-message-stream: v1`），配合 `@ai-sdk/react` 的 `useChat` 消费 `message.parts`（文本、思考块、工具调用、人工审批等分片），原生适配 Hono 与 Next.js App Router。
- **MCP 客户端集成**：提供 `@ai-sdk/mcp` 连接外部 MCP Server（`stdio` / HTTP），但对本仓库而言，内部工具直接进程内复用共享模块优于 HTTP 自调。

---

## 三、六维逐项对比与边际增益判定

| 评估维度                              | 项目现状                                                                                                                                     | 引入 Vercel AI SDK 后的变化                                                                                                                                                                    | 边际增益判定                                          |
| :------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------- |
| **1. 模型接入与动态配置**             | 创始人在 `/admin/ai` 运行时动态填写 `baseUrl` / 密钥 / 模型（AES-256-GCM 落库），对话与向量模型彻底解耦，仅对接 OpenAI 兼容协议。            | `createOpenAICompatible` 可替代 `client.ts` 的 HTTP/SSE 封装，但仍需保留动态实例构造、`sendDimensions` 兼容开关、向量维度探活与 `AiError` 错误码翻译，对非标准兼容中转的排障控制力反而减弱。   | **极低（甚至轻微回退）**                              |
| **2. 流式 RAG 编排协议**              | 清晰直白的 6 事件自定义 SSE（`session` / `status` / `citations` / `delta` / `done` / `error`），内建 15s Nginx 保活与 `[REFUSED]` 前缀缓冲。 | `streamText` + `UIMessageStream` 仍需手写全部领域阶段事件、引用核验、拒答缓冲与中止落库逻辑，只是把极简 SSE 包装为更重的 SDK 协议格式。                                                        | **负收益**                                            |
| **3. 前端会话与状态管理**             | `AiChatProvider` 与 TanStack Query / oRPC 深度协同，单数据源保证多管理员隔离、跨页生成、作用域只读与空会话不落库。                           | `useChat` 聚焦客户端消息数组与 `parts` 渲染，不负责管理员隔离、跨路由保活、服务端持久化对齐与作用域只读联动；直接替换易产生双份状态源与同步竞态。                                              | **明显负收益**                                        |
| **4. 检索与索引管线**                 | PostgreSQL `pgvector(halfvec 1024)` + `pg_trgm` RRF 混合检索 + 内容指纹复用 + BullMQ `cloudstorage-ai` 独立队列。                            | Vercel AI SDK 不涵盖向量存储、混合检索、文档提取或异步任务队列。                                                                                                                               | **无变化**                                            |
| **5. 多步 Agent / 工具调用 / 多模态** | Web 端目前仅支持单轮只读问答；Agent 读写通过无状态 MCP Server 交给外部客户端执行。                                                           | `ToolLoopAgent`、`streamText({ tools })`、Zod v4 结构化输出、`reasoning` 思考链、HITL 审批与多厂商原生多模态是 AI SDK 的核心壁垒。                                                             | **当前用不到；进入 Phase 3–4 后为高价值不可替代增益** |
| **6. 工程与依赖维护成本**             | `packages/api` 保持极轻依赖，贴合 [ADR-0019](../adr/0019-ai-rag-in-postgres-and-isolated-queue.md) 不引入重型 LLM SDK 的决策。               | AI SDK 大版本及内部 `@ai-sdk/provider` 规范演进节奏快（v4→v5→v6→v7），需持续维护配套 provider 版本对齐，并关注与本仓前沿依赖（`zod@4.6`、`next@16.4`、`react@19.3`、`typescript@6.0`）的兼容。 | **明确成本项**                                        |

---

## 四、触发引入的演进拐点（决策门槛）

当产品规划正式进入以下任意核心场景时，引入 Vercel AI SDK 将由负收益转为明确的正收益：

1. **Web 端内置多步网盘 Agent（对应 Phase 3A / 3B）**：需要模型自主循环调用目录浏览、文件查找、分页深读、语义检索工具，并在写操作前挂起等待管理员审批（Human-in-the-loop）。
2. **多厂商原生协议与多模态能力（对应 Phase 4）**：需要原生接入 Anthropic / Google Gemini / OpenAI 的图片与扫描件 PDF 多模态理解、原生 Prompt Caching 降本或流式展示推理模型的 `reasoning` 思考过程。
3. **批量结构化 AI 流水线（对应 Phase 4）**：需要借助 Zod v4 Schema 稳定产出文档摘要、标签、分类或实体抽取等结构化结果，并统一做用量统计与校验修复。

---

## 五、未来引入时的推荐分层边界与避坑要点

1. **后端适配层局部封装**：将 `ai` 与具体 Provider 包严格限制在 `packages/api/src/ai/` 内部；对上暴露项目自有的领域事件与 `AiError`，避免 SDK 升级扩散至 `packages/db`、oRPC router 或前端业务层。
2. **工具内核进程内直连**：复用从 `packages/api/src/mcp/` 抽离的共享工具内核与 `createScopedFileSpace` 沙箱，不引入 `@ai-sdk/mcp` 去自调本机 `/mcp` 端点。
3. **存储与队列完全不动**：坚持 PostgreSQL `pgvector` + `pg_trgm` 与 BullMQ `cloudstorage-ai` 架构，守住 2GB 单节点常驻内存红线。
4. **前端按需渐进演进**：仅在出现多步工具轨迹、思考链折叠、人工审批等 Generative UI 场景时，再将流式数据面升级为结构化 `parts` / `UIMessageStream` 并评估 `@ai-sdk/react`；外层仍必须由 `AiChatProvider` 管住多管理员隔离、跨页保活与只读作用域边界。
5. **版本锁定与兼容验证**：引入前须在当前 `bun@1.4.5`、`zod@4.6`、`typescript@6.0` 环境下核对 `ai` 与对应 `@ai-sdk/*` 的 peer 依赖和类型检查，并通过 `bun run verify` 门禁。
