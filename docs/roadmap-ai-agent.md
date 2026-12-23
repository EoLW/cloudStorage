# AI Agent 扩展计划（Phase 3–4）

本计划承接已落地的 Phase 1（[AI 私有文档问答](./ai-rag.md)、[ADR-0019](./adr/0019-ai-rag-in-postgres-and-isolated-queue.md)、[ADR-0021](./adr/0021-private-chat-session-lifecycle.md)）与 Phase 2（[MCP 配置与使用](./mcp.md)、[ADR-0020](./adr/0020-mcp-stateless-http-and-path-sandbox.md)），规划 `cloudstorage` 从「单轮只读文档问答」演进至「受控、可审计、可交互的网盘内嵌 AI Agent」的长期路线。

> 技术栈选型依据（为何现阶段暂不引入 Vercel AI SDK、何时触发引入以及引入时的分层边界）详见：[附件：Vercel AI SDK 技术栈选型评估](./appendices/vercel-ai-sdk-evaluation.md)。

---

## 一、总体定位与架构原则

目标是在不破坏私人云盘轻量自托管定位与数据安全边界的前提下，为**管理员**提供能够跨文件自主检索、深度阅读、结构化整理并在人工审批下执行文件操作的内置 AI Agent 能力。所有阶段严格遵循以下四条架构底线：

1. **一套工具内核，双端复用**
   - 不为内置 Agent 重写一套文件读写逻辑，也不让 API 进程通过 HTTP 绕回调用自身 `/mcp`。
   - 将现有 `packages/api/src/mcp/` 中的 **5 个只读工具 + 6 个受控写工具 + `createScopedFileSpace` 路径沙箱**抽离为协议无关的共享工具内核（如 `packages/api/src/agent-tools/`），对外继续挂载给无状态 MCP Server，对内以进程内函数直接注入 AI Agent。
2. **Vercel AI SDK 严格隔离在适配层，不污染领域核心**
   - 仅在 `packages/api/src/ai/` 内部引入 `ai` Core 与 Provider 包，承担多步工具循环、多厂商协议与结构化输出；`packages/db`、oRPC router 与 `FileSpace` 领域模型保持框架无关。
   - 前端升级到 Generative UI（`UIMessageStream` / `message.parts`）时，外层仍保留 `AiChatProvider` 守住 [ADR-0021](./adr/0021-private-chat-session-lifecycle.md) 既定不变量：多管理员隔离、跨页生成不中断、绑定作用域节点失效自动只读、与 TanStack Query 历史状态对齐。
3. **写操作零静默执行（安全红线）**
   - 只读工具可由 Agent 自动多步调用；**所有写操作强制经由 Human-in-the-loop（人工审批卡片）确认后方可执行**。
   - 审批提交时服务端必须重做二次校验（登录管理员身份、作用域节点存活与非回收站态、同步只读窗口、配额校验），全部经由 `FileSpace` 执行并记入审计日志；覆盖与删除沿用 [ADR-0010](./adr/0010-overwrite-uses-trash-instead-of-versions.md) 与 [ADR-0020](./adr/0020-mcp-stateless-http-and-path-sandbox.md)（旧文件进回收站、仅软删、禁止操作绑定根目录本身）。
   - **分享访问者**始终彻底隔离，无权触达任何问答、检索或 Agent 能力。
4. **守住 2C / 2GB 单节点资源红线（[ADR-0012](./adr/0012-single-node-deployment-for-v1.md)）**
   - 单次 Agent 请求强制配置步数上限、总超时与客户端断开级联 `AbortSignal`。
   - 未索引大文档沿用 API 进程本地提取上限（5 MB、每进程并发度 1），防止多步 Agent 连续读取大文件导致 OOM；向量存储与混合检索继续使用 PostgreSQL `pgvector` + `pg_trgm` 与 BullMQ 独立队列 `cloudstorage-ai`。

---

## 二、目标分层与模块边界

```mermaid
flowchart LR
    subgraph Web["apps/web (Next.js 16)"]
        Provider["AiChatProvider (ADR-0021 生命周期与隔离)"]
        GenUI["Generative UI 渲染层 (Thinking / Tool / Approval / Citation)"]
        Provider --> GenUI
    end

    subgraph DataPlane["apps/server (Hono 数据面与协议入口)"]
        StreamRoute["POST /data/ai/chat/stream (Parts 流 + 15s 保活)"]
        McpRoute["ALL /mcp (无状态 Streamable HTTP)"]
    end

    subgraph ApiPkg["packages/api (领域深模块)"]
        AiAdapter["ai/ (Vercel AI SDK Core 适配与编排)"]
        SharedTools["agent-tools/ (11 个共享工具内核 + ScopedFileSpace)"]
        FileSpace["FileSpace / ObjectModule / Audit / Quota"]
        Retriever["PostgreSQL 混合检索 (pgvector + pg_trgm)"]
        AiAdapter --> SharedTools
        AiAdapter --> Retriever
        SharedTools --> FileSpace
        SharedTools --> Retriever
    end

    Provider --> StreamRoute
    StreamRoute --> AiAdapter
    McpRoute --> SharedTools
```

---

## 三、分期演进路线

### Phase 3A：只读自主研究 Agent + Generative UI 基础卡片

**解决的核心痛点**：当前单轮 RAG 只能基于一次改写召回固定 `topK` 分块，无法完成「先浏览目录结构 → 定位相关文件 → 分页精读多个章节 → 综合对比并溯源作答」的深度研究任务。

- **共享只读工具内核抽离**
  - 将 `packages/api/src/mcp/` 中已验证的 5 个只读工具（`list_directory`、`find_files`、`get_file_info`、`read_file_text`、`semantic_search`）及路径沙箱抽离为共享深模块，MCP 与内置 Agent 共用同一套 Schema、分页约束与 5 MB 本地提取限流。
- **后端局部引入 Vercel AI SDK Core**
  - 在 `packages/api/src/ai/` 引入 `ai` + `@ai-sdk/openai-compatible`，使用 `ToolLoopAgent` / `streamText({ tools, stopWhen })` 驱动多步只读探索（默认设置步数上限，如 `maxSteps <= 8`）。
  - 继续复用 `/admin/ai` 动态加密配置与对话/向量模型解耦架构；保留轻量快速问答路径（或支持按场景自动触发工具调用）。
- **流式协议与消息持久化升级**
  - 流式接口演进为多类型 `parts` 协议（支持 `text`、`reasoning`、`tool-call`、`tool-result`、`citation`、`status`），完整保留现有 15 秒 Nginx 保活注释与中止态非空正文持久化。
  - `ai_chat_messages` 扩展结构化 `parts` 列，对 Phase 1 既有纯文本历史与 `citations` 保持 100% 向后兼容。
- **前端第一批 Generative UI 组件**
  - 折叠式思考过程（`reasoning` 思考链）；
  - 工具执行轨迹卡片（实时展示正在浏览的目录、读取的文件页码/段落及结果摘要）；
  - 交互式命中文件卡片与精准溯源引用卡片（点击直达 `PreviewDialog` 对应页码、段落或行号）。

---

### Phase 3B：受控写操作 Agent + Human-in-the-loop 审批流

**解决的核心痛点**：允许管理员在网盘抽屉内直接发出整理与内容生产指令（例如「按年份归类当前目录」「汇总三份会议纪要并生成 `周报.md`」「统一重命名草稿文件」），同时确保每次写入可控、可审查、可恢复。

- **接入共享 6 个受控写工具**
  - 复用 `create_folder`、`write_text_file`、`rename_node`、`move_node`、`copy_node`、`delete_node`，全部严格限定在当前会话绑定的检索作用域内执行。
- **人工审批状态机与 Generative UI 交互卡片**
  - Agent 发起写工具调用时不直接执行，而是挂起并向前端下发**操作确认卡片（Approval Part）**：明文展示目标绝对路径、变更前后对比（新文档内容预览、移动起止路径、重命名映射、移入回收站警告）与冲突策略（默认 `conflict: "fail"`）。
  - 支持单条确认/拒绝，以及多步骤整理计划的勾选确认；执行完成后渲染结果卡片（提供「打开文件」或「前往回收站恢复」快捷入口）。
- **幂等、二次校验与完整审计**
  - 审批提交绑定唯一 `toolCallId` 防止重复执行。
  - 真正落盘前由服务端重新校验：管理员权限、会话作用域节点未进回收站且未被清除、同步只读窗口未开启、存储配额未超限；所有变更写入审计日志并标注来源为 `ai-agent`。

---

### Phase 4：多厂商原生协议、多模态与后台结构化流水线

**解决的核心痛点**：突破仅限纯文本 OpenAI 兼容接口的限制，补齐扫描件 PDF / 图片无法理解、高上下文对话成本高以及文档缺乏自动归类元信息的短板。

- **多协议模型配置（`/admin/ai` 升级）**
  - 按需引入 `@ai-sdk/anthropic`、`@ai-sdk/google`、`@ai-sdk/openai`，模型配置新增协议类型（默认保持 `OpenAI 兼容`，存量配置零迁移成本），解锁原生 Prompt Caching 与供应商原生思考链参数。
- **多模态文档与图片理解**
  - 在明确外发提示与体积上限边界内，支持图片与无文本层扫描件 PDF 走多模态模型理解或按需解析，逐步补齐当前 `skip_reason = 'no_text_layer'` 只能跳过的缺口。
- **后台结构化 AI 流水线（复用 `cloudstorage-ai` 队列）**
  - 结合 AI SDK 基于 Zod v4 的结构化输出能力（`Output.object`）与现有 BullMQ 并发度 1 队列、SHA-256 内容指纹复用，按需提供文档摘要、智能标签与目录归类建议（默认生成建议，经管理员确认或显式开启策略后落库）。

---

## 四、启动前提与验收门槛

| 阶段         | 启动前提                                                        | 核心验收红线                                                                                                                                         |
| :----------- | :-------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 3A** | 完成现有 MCP 5 个只读工具内核与沙箱抽离                         | 2GB 单节点峰值内存无明显劣化（参考 Phase 1 约 350 MB 基线）；旧会话历史 100% 兼容；中止、切换管理员与跨页生成不破坏 ADR-0021；全套单测与属性测试通过 |
| **Phase 3B** | Phase 3A 稳定运行且审批状态机方案评审通过                       | 未经人工确认的写操作 0 次落地；绑定节点移入回收站或清除后所有挂起审批立即失效；全部写操作完整记入审计日志且可通过回收站恢复                          |
| **Phase 4**  | 明确存在非 OpenAI 原生协议、图片/扫描件理解或自动元信息整理需求 | 存量 OpenAI 兼容配置零破坏平滑升级；AI 总开关关闭时严格保持零外发                                                                                    |

---

## 五、计划改进方向

本计划目前定义了主干阶段与核心安全底线；在正式进入 Phase 3A/3B 规格化（`/grilling` → `/to-spec`）前，以下 **7 个工程与安全薄弱环节**应作为本计划的重点改进与深化方向：

1. **间接提示词注入（Indirect Prompt Injection）的纵深防御**
   - **风险**：进入 Phase 3B 后，攻击面从「误导问答文本」升级为「外部文档内嵌恶意指令，诱导 Agent 静默读取敏感文件后发起 `write_text_file`、`move_node` 或 `delete_node`」。
   - **改进方向**：除强制人工审批外，在工具层增加策略守卫——对审批卡片强制展示规范化后的真实路径、文件大小与破坏性等级（避免视觉欺骗）；对「读取不可信文档后触发的高危写操作」增加显著风险提示，并对批量删除/覆盖设置独立二次确认阈值。
2. **上下文窗口膨胀与工具输出预算治理**
   - **风险**：多步 Agent 连续调用 `list_directory` 与 `read_file_text` 极易快速撑爆上下文窗口，导致 2GB 节点内存抖动、推理延迟飙升或单次提问费用失控。
   - **改进方向**：为每个工具设定严格的单次输出字符上限与分页提示；引入步间上下文裁剪/摘要策略；在 `/admin/ai` 增加单次提问最大步数、Token 预算与日度用量统计/告警能力。
3. **模型能力分层与弱模型/兼容中转降级机制**
   - **风险**：自托管用户常接入 DeepSeek、本地 Ollama、vLLM 或第三方聚合中转，不同端点对 Tool Calling、流式工具参数拼接、结构化输出和 `reasoning` 字段的支持参差不齐。
   - **改进方向**：在 `/admin/ai` 探活流程中引入「能力探测矩阵」（基础对话 / Tool Calling / 结构化输出 / 思考链）；当所配模型不支持可靠的工具调用时，自动降级为 Phase 1 的确定性 RAG 管线并给予明确 UI 提示，确保基础问答始终可用。
4. **长耗时多步任务与刷新/断线恢复体验**
   - **风险**：[ADR-0021](./adr/0021-private-chat-session-lifecycle.md) 对单轮问答约定「刷新或关闭标签页后不保证恢复连接」，但在 Phase 3A 多步研究或 Phase 3B 等待管理员核对审批卡片时，切换标签页、网络闪断或刷新页面极易打断任务流。
   - **改进方向**：将挂起的审批提案持久化到数据库（如 `pending_approval` 状态），支持刷新后重新拉取并继续审批；评估在不引入重型内存会话表的前提下，利用数据库状态与轻量轮询/重连恢复长耗时步骤的进度展示。
5. **批量整理任务的原子性与一键回滚能力**
   - **风险**：面对「整理整个目录（涉及数十个文件移动/重命名）」类需求，逐条点击审批卡片体验繁琐，且中途部分失败会导致目录处于半整理态。
   - **改进方向**：在 Phase 3B 引入「整理计划草案（Plan Card）」形态，将多步变更汇总为可勾选清单一次性审批；执行层为同批写操作绑定统一的 `batchAuditId`，并研究提供按批次回滚重命名/移动与回收站恢复的快捷能力。
6. **Agent 行为自动化评测基准（Eval）与回归门禁**
   - **风险**：传统单元测试可覆盖权限、沙箱与状态机，但难以发现「换了提示词或模型后 Agent 陷入重复列目录死循环、漏读关键页、误触发写工具或引用漂移」等行为退化。
   - **改进方向**：构建确定性离线工具回放测试集（覆盖典型多步研究、越权试探、间接注入与拒答场景）纳入 `vitest` 回归链；同时补充面向真实模型的可选冒烟基准（类比 `bun run smoke:live`），用于模型切换前的质量验收。
7. **内置 Agent 与外部 MCP 生态的长期分工与同步演进**
   - **风险**：若后续为内置 Agent 新增专用工具（如批量归类计划、标签写入、多模态读图）而未同步审视 MCP 边界，容易造成两套工具能力漂移与维护成本倍增。
   - **改进方向**：建立「能力先下沉至 `agent-tools` 共享内核，再按安全策略决定是否暴露给 MCP 与内置 Agent」的统一评审规范；后续若评估允许内置 Agent 反过来挂载外部只读 MCP Server，必须单独设立 ADR 审查 SSRF 防护、凭据加密与外部数据外发边界。
