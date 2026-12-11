# 议题跟踪器：本地 Markdown

本仓库的议题和规格以 Markdown 文件存放在 `.scratch/` 中，并由 `bun run tracker:check` 做机器检查。

## 文件布局

- 每个功能使用一个独立目录：`.scratch/<feature-slug>/`
- 规格文件为 `.scratch/<feature-slug>/spec.md`
- 每个实现议题单独放在 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`，编号从 `01` 开始；不要创建包含所有议题的合并文件
- 议题状态记录在文件靠上位置的 `Status:` 行
- 评论和对话历史追加到文件底部的 `## Comments` 标题下

## 状态词表

议题与规格共用同一套状态取值；标签与 triage 角色的对应见 [`triage-labels.md`](./triage-labels.md)。

| 取值              | 含义                              | 终态           |
| ----------------- | --------------------------------- | -------------- |
| `needs-triage`    | 需要维护者评估该议题              | 否             |
| `needs-info`      | 等待报告者补充信息                | 否             |
| `ready-for-agent` | 已完整定义，可交给 Agent 异步处理 | 否             |
| `ready-for-human` | 需要人工实现                      | 否             |
| `wontfix`         | 决定不处理                        | 是             |
| `resolved`        | 已实现并验证，议题关闭            | 是（「完成」） |

- 终态是 `resolved` 与 `wontfix`：二者都会结束议题，但只有 `resolved` 算「完成」。
- 规格状态使用同一词表：功能进行中可以是任一非终态；**功能内所有议题都进入终态后，`spec.md` 的状态必须也是终态**，否则检查器会拒绝。
- `resolved` 的议题不得存在未勾选的验收项（`- [ ]`）；`wontfix` 不要求勾选。
- 唯一基线豁免：`.scratch/private-cloud-drive/` 是已完结的历史功能，其未勾选验收项被检查器显式放行；豁免只此一处，其他目录与其他规则一律不豁免。

## 统一写法

- 状态行顶格书写，不缩进、不加粗、不放进列表：`Status: ready-for-agent`。检查器不接受 `**Status:**` 或缩进写法。
- 状态行放在 `## Comments` 之前；修改状态时直接改写该行，历史状态写进 `## Comments`。
- 阻塞行顶格书写：`Blocked by: 01, 02`。引用同目录 `issues/NN-*.md`，被引用的文件必须存在；已 `resolved` 的议题不得保留未 `resolved` 的阻塞项。历史文件里的 `**Blocked by:**` 加粗写法仍会被读取，但新文件统一写不加粗的形式。
- 规格与议题使用同样的状态行格式。

## 工单检查器

```sh
bun run tracker:check                 # 检查全部 .scratch/*/spec.md 与 .scratch/*/issues/*.md
bun run tracker:check --dir <feature> # 只检查一个功能目录
bun run tracker:check --json          # 单行 JSON：{ ok, violations: [{ file, line, code, message, fix }] }
```

退出码：`0` 通过、`1` 存在违规、`2` 参数用法错误。它已接入 `bun run verify` 的第一步；`.githooks/pre-commit` 在暂存区包含 `.scratch/` 变更时也会运行它，失败即拒绝提交。违规输出带文件路径、行号与可照做的修复提示。

## 关闭工单（固定步骤）

1. 勾选全部验收项：把 `- [ ]` 改为 `- [x]`；确实无法完成的验收项不要勾选，把原因写进 `## Comments` 并另开工单。
2. 把状态行改为 `Status: resolved`；决定不处理时改为 `Status: wontfix`。
3. 在 `## Comments` 写证据：执行的命令、退出码与关键输出（或产物链接）；有偏离与已知限制时写明原因。
4. 运行 `bun run tracker:check --dir <feature>`（或 `bun run verify`）确认退出码为 `0`。
5. 提交该议题文件与实现改动；提交说明写清工单编号。

## 当技能要求“发布到议题跟踪器”时

在 `.scratch/<feature-slug>/` 下创建新文件；目录不存在时一并创建。

## 当技能要求“获取相关议题”时

直接读取指定路径的文件。用户通常会把文件路径或议题编号直接传入。

## Wayfinding 操作

这部分供 `wayfinder` 技能使用。地图是一个主文件，每个议题对应一个子文件。

- **地图**：`.scratch/<effort>/map.md`，包含 Notes、Decisions-so-far 和 Fog 正文。
- **子议题**：`.scratch/<effort>/issues/NN-<slug>.md`，编号从 `01` 开始，议题问题写入正文。使用 `Type:` 行记录议题类型，值为 `research`、`prototype`、`grilling` 或 `task`；`Status:` 行使用上面的状态词表。
- **阻塞关系**：在文件靠上位置使用 `Blocked by: NN, NN`；只有当列出的文件全部为 `resolved` 时，当前议题才解除阻塞。
- **待处理前沿**：扫描 `.scratch/<effort>/issues/`，找出未关闭、未阻塞且未被认领的议题；编号最小者优先。
- **认领**：开始工作前在 `## Comments` 记录认领者；认领不改变状态取值。
- **解决**：在 `## Answer` 标题下追加答案，将 `Status:` 设置为 `resolved`，再把摘要和链接追加到 `map.md` 的 Decisions-so-far 中。
