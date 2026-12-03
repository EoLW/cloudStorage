# 议题跟踪器：本地 Markdown

本仓库的议题和规格以 Markdown 文件存放在 `.scratch/` 中。

## 约定

- 每个功能使用一个独立目录：`.scratch/<feature-slug>/`
- 规格文件为 `.scratch/<feature-slug>/spec.md`
- 每个实现议题单独放在 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`，编号从 `01` 开始；不要创建包含所有议题的合并文件
- 议题状态记录在文件靠上位置的 `Status:` 行，使用 `triage-labels.md` 中定义的标签字符串
- 评论和对话历史追加到文件底部的 `## Comments` 标题下

## 当技能要求“发布到议题跟踪器”时

在 `.scratch/<feature-slug>/` 下创建新文件；目录不存在时一并创建。

## 当技能要求“获取相关议题”时

直接读取指定路径的文件。用户通常会把文件路径或议题编号直接传入。

## Wayfinding 操作

这部分供 `wayfinder` 技能使用。地图是一个主文件，每个议题对应一个子文件。

- **地图**：`.scratch/<effort>/map.md`，包含 Notes、Decisions-so-far 和 Fog 正文。
- **子议题**：`.scratch/<effort>/issues/NN-<slug>.md`，编号从 `01` 开始，议题问题写入正文。使用 `Type:` 行记录议题类型，值为 `research`、`prototype`、`grilling` 或 `task`；使用 `Status:` 行记录状态，值为 `claimed` 或 `resolved`。
- **阻塞关系**：在文件靠上位置使用 `Blocked by: NN, NN`；只有当列出的文件全部为 `resolved` 时，当前议题才解除阻塞。
- **待处理前沿**：扫描 `.scratch/<effort>/issues/`，找出未关闭、未阻塞且未被认领的议题；编号最小者优先。
- **认领**：开始工作前，将 `Status:` 设置为 `claimed` 并保存。
- **解决**：在 `## Answer` 标题下追加答案，将 `Status:` 设置为 `resolved`，再把摘要和链接追加到 `map.md` 的 Decisions-so-far 中。
