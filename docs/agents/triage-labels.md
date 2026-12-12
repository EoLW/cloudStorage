# Triage 标签

工程技能使用五个标准 triage 角色。本文件把角色映射到当前仓库实际使用的标签字符串。

| `mattpocock/skills` 中的标签 | 本仓库使用的标签  | 含义                                       |
| ---------------------------- | ----------------- | ------------------------------------------ |
| `needs-triage`               | `needs-triage`    | 需要维护者评估该议题                       |
| `needs-info`                 | `needs-info`      | 等待报告者补充信息                         |
| `ready-for-agent`            | `ready-for-agent` | 已完整定义，可交给 Agent 异步处理          |
| `ready-for-human`            | `ready-for-human` | 需要人工实现                               |
| `wontfix`                    | `wontfix`         | 不会处理                                   |
| —（本仓库扩展）              | `resolved`        | 已实现并验证，议题关闭（终态，即「完成」） |

当技能提到某个 triage 角色时，使用表中对应的标签字符串。

## 终态

- `resolved` 与 `wontfix` 都是终态：`resolved` 表示已完成并验证，`wontfix` 表示决定不处理。
- 只有 `resolved` 算「完成」：`resolved` 议题不得保留未勾选的验收项，其 `Blocked by` 引用的议题必须全部为 `resolved`。
- 规格（`spec.md`）与议题共用同一套状态词表；功能内全部议题进入终态后，规格状态也必须是终态。
- 机器检查由 `bun run tracker:check` 执行，规则与「关闭工单」清单见 [`issue-tracker.md`](./issue-tracker.md)。

如需调整标签，编辑“本仓库使用的标签”一列即可。
