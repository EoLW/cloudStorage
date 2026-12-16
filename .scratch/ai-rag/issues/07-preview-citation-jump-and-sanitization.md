# 07: 预览弹窗四格式引用定位与安全清洗升级

**What to build:** 让**管理员**在问答抽屉中点击任意**引用溯源**角标后，不仅能打开目标文件预览，还能在弹窗顶部立刻看到命中摘录并自动定位到原文对应位置，同时严格守住浏览器端零脚本安全清洗底线（ADR-0004）并妥善处理超过在线全文预览上限的大文本文件。

Blocked by: 06

Status: resolved

- [x] 预览弹窗支持接收定位参数并在顶部展示可关闭的命中摘录条，不影响既有的普通文件预览与**分享链接**预览行为。
- [x] **PDF** 引用跳转通过页码锚点与强制重载键直接跳至命中页码，同时保留顶部摘录条兜底。
- [x] **Markdown** 引用跳转为标题节点生成确定性锚点并在安全清理白名单中显式放行，实现按标题路径平滑滚动定位。
- [x] **DOCX** 预览从无法滚动的 `sandbox=""` 内联文档升级为浏览器端严格白名单安全清洗后的受控容器渲染，支持在命中段落注入高亮标记并自动滚动到位，同时验证不执行任何嵌入脚本或事件处理器（严格遵守 ADR-0004）。
- [x] **TXT / 代码** 引用跳转支持按行范围高亮并滚动到位；对体积介于 2MB 至 20MB 之间已完成**文档索引**的大文件，优雅降级展示命中摘录卡片与下载按钮，不出现空白或报错。
- [x] 补充前端单元测试验证 DOCX/Markdown 零脚本清洗安全性、四格式定位渲染逻辑及超 2MB 大文本降级展示。

## Comments

- 2026-12-16：已完成四格式引用定位与安全清洗升级，交付文件：
  - 新增 `apps/web/src/lib/preview-citation.ts`（PDF `#page=N` + 强制重载键、Markdown 确定性标题锚点插件与 `rehype-sanitize` 白名单、DOCX 零外部依赖严格白名单 HTML 清洗器与段落高亮、TXT/代码按行高亮及 2MB–20MB 大文本引用降级判定）
  - 更新 `apps/web/src/components/preview/preview-dialog.tsx` 与 `apps/web/src/components/preview/preview-dialog.module.css`（顶部可关闭命中摘录条、PDF 页码跳转、Markdown 标题平滑滚动高亮、DOCX 受控 React 容器渲染（零 `dangerouslySetInnerHTML`）与段落高亮滚动、TXT/代码行号高亮滚动与超 2MB 大文件摘录卡片降级）
  - 新增 `apps/web/tests/preview-citation.test.ts`（8 组测试覆盖 DOCX/Markdown 零脚本清洗、四格式定位与超 2MB 大文本降级）
- 验证命令与结果：
  - `bun run lint`：exit 0（425 files checked，0 errors，0 warnings）
  - `bun run check-types`：exit 0（7/7 tasks successful）
  - `bunx vitest run apps/web/tests/`：exit 0（9 test files，80 tests passed，含新增 `preview-citation.test.ts` 8/8 passed）
  - `bun run build`：exit 0（6/6 tasks successful，含 `web` Next.js 生产构建通过）
  - `bun run tracker:check --dir ai-rag`：exit 0
