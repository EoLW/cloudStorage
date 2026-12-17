# 06: 云盘全局 AI 问答抽屉与多轮会话交互

**What to build:** 在「全部文件」页提供面向**管理员**的非模态右侧 AI 问答抽屉，让**管理员**在浏览云盘任意目录时都能随时发起多轮流式问答、管理个人历史**问答会话**并点击**引用溯源**角标打开原文件预览。

Blocked by: 05

Status: resolved

- [x] 「全部文件」页顶部栏提供问答入口，切换至其他管理页时收起抽屉并仅在生成中提供停止按钮，文件与文件夹操作菜单提供“在此范围提问”直接带对应**检索作用域**打开抽屉；全局问答抽屉与文件详情抽屉互斥，切换目录不打断正在进行的流式生成。
- [x] 抽屉完整支持：新建会话并选择**检索作用域**、分页查看、切换及确认删除本人历史**问答会话**、展示当前阶段提示（改写中、检索中、生成中）、流式渲染回答正文、随时点击停止生成中断流式请求并保留已中止内容。
- [x] 当某历史**问答会话**绑定的**检索作用域**目标进入**回收站**或被清除时，抽屉明确展示只读提示并禁用继续提问输入框，历史消息与引用仍可浏览。
- [x] 回答正文中的合法**引用溯源**编号渲染为可点击角标（支持展示引用来源摘要），模型生成的越界幻觉编号自动降级为普通文本不渲染坏链；点击合法角标打开目标文件的预览弹窗并传入对应定位元数据。
- [x] 未启用 AI 时给出清晰引导状态（**创始人管理员**可直达配置页，**普通管理员**仅展示未启用提示），**分享访问者**页面不出现任何 AI 问答入口。

## Comments

- 2026-12-16：已完成工单 06 全部实现并验证通过：
  - 新增纯逻辑模块与单测：`apps/web/src/lib/ai-chat-sse.ts`（增量 SSE 解析与预检错误解析）、`apps/web/src/lib/ai-chat-citations.ts`（引用角标区间校验、越界幻觉降级与四格式定位标签格式化）、`apps/web/src/lib/ai-drawer-state.ts`（右侧抽屉互斥协调与作用域状态）及 `apps/web/tests/ai-chat-ui.test.ts`（12 项单测全通过）。
  - 新增布局级 `AiChatProvider`、`AiChatDrawer` 与 `ScopePickerDialog` 并挂载于 `apps/web/src/app/(drive)/layout.tsx`（`/s/[token]` 分享访问者页面完全隔离），支持顶部栏常驻唤起、文件/文件夹菜单及详情抽屉“在此范围提问”、与文件详情抽屉互斥、切换目录不中断流式生成、停止生成保留已中止内容、只读会话锁定、未启用角色分流引导。
  - `PreviewDialog` 扩展 `citation` / `locator` 透传契约，为工单 07 四格式精确跳转与摘录条做好接口准备。
  - 验证命令与结果：
    - `bun run lint`：exit 0（423 files checked）
    - `bun run check-types`：exit 0（7/7 packages）
    - `bunx vitest run apps/web/tests/`：exit 0（8 files, 72 tests passed）
    - `bun run build`：exit 0（6/6 packages，Next.js 16.5.0 23 routes built）
    - `bun run tracker:check --dir ai-rag`：exit 0
