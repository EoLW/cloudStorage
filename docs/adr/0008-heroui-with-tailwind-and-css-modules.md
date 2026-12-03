# HeroUI 作为唯一交互组件系统

Web 应用移除 shadcn/Base UI 交互组件，使用 HeroUI 作为唯一组件系统；Tailwind 负责通用布局与状态样式，CSS Modules 负责文件管理器和复杂页面结构。`packages/ui` 只提供共享主题、设计令牌和必要的 HeroUI 包装。这样避免两套组件风格和交互语义并存，代价是需要重做现有 UI 基线并统一主题入口。

## Consequences

- HeroUI Provider 和主题必须位于应用根部，客户端组件边界需要明确。
- 页面特有样式写入 CSS Modules，不通过全局覆盖 HeroUI 内部结构。
- 图标统一使用 `lucide-react`，不混用其他图标体系。
