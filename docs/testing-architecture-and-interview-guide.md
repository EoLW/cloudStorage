# cloudstorage 测试工程体系深度解析与面试讲解指南

本文面向**深度学习、工程复盘与技术面试表达**，系统拆解 `cloudstorage` 如何从零演进出一套覆盖「开发期 → PR 门禁 → 夜间巡检 → 备份兜底的预发布验收 → AI 探索性 UI 验收」的全链路质量保障体系，并提炼出标准术语、关键架构取舍、真实踩坑案例与面试应答框架。

配套工程文档：

- [测试与验证指南（命令唯一来源）](../TESTING.md)
- [ADR-0016：验证链与 CI 门禁](./adr/0016-verification-chain-and-ci-gate.md)
- [测试流程评估、dsh 探索性 UI 验收方案与个人预发布验收体系](./release-acceptance-and-dsh-ui-testing.md)
- [生产环境部署指南](./deployment.md)

---

## 一、全局蓝图：为什么这样分层？

很多项目在测试上容易走向两个极端：要么只有零散单测、上线靠手点；要么每个 PR 无脑跑全量慢速 E2E，导致流水线卡顿、开发绕过门禁。`cloudstorage` 按**反馈速度、确定性、隔离成本与缺陷拦截能力**四个维度，将测试体系收口为清晰的 **四层漏斗架构（L0–L3）**：

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ L0：提交前与静态守卫（秒级，零数据副作用）                                   │
│   .githooks/pre-commit + Biome 只读 lint + TypeScript check-types            │
│   + tracker:check（工单规范） + docs:links（文档链接） + security.yml 供应链 │
├──────────────────────────────────────────────────────────────────────────────┤
│ L1：快速自动化单测与契约测试（1–3 分钟，CI 必需门禁 `verify`）                │
│   Vitest 领域规则测试 + fast-check 属性测试 + 工具进程边界测试                │
│   + CI 工作流 YAML / 映射表完整性「元测试（Meta-Testing）」 + 全仓 build      │
├──────────────────────────────────────────────────────────────────────────────┤
│ L2：路径驱动的隔离全栈 E2E 证据门（按需 2–6 分钟 / 夜间全量巡检）             │
│   scripts/e2e-scope.ts（TIA 变更范围判定） + e2e-evidence PR 硬门禁           │
│   + 12 段 Playwright 真实三进程栈（PG + Redis + Web/API/Worker）              │
│   + nightly-e2e 每日全量回归（失败自动建 needs-triage Issue）                 │
├──────────────────────────────────────────────────────────────────────────────┤
│ L3：个人实机预发布验收 & AI 探索性 UI 验收（发布前/后最后一公里）             │
│   bun run acceptance：前置强制 pg_dump 备份校验 → 非破坏性 Playwright 主链路  │
│   （专属前缀沙箱 + 精准 ID 自清理 + 零密码明文）→ 自动生成验收报告            │
│   + dsh Desktop（Chrome DevTools MCP + Windows CUA）探索性桌面/视觉体验验收   │
│   + 异常一键 db:restore 回滚                                                 │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 一句话核心设计哲学

> **把确定性规则尽量下沉到低成本的 L0/L1，用「路径映射 + 证据门」精准控制 L2 的 E2E 成本，再用「数据库备份 + 非破坏性沙箱 + AI 探索性补位」打通 L3 发布前后的真实体验闭环。**

---

## 二、测试工程标准术语词典（学习与面试对照）

在团队协作和技术面试中，把工程动作准确映射到行业术语，能显著提升专业度：

| 英文术语                               | 中文译名                      | 在 `cloudstorage` 中的具体落地                                                                                                                                          |
| :------------------------------------- | :---------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Test Pyramid / Testing Trophy**      | 测试金字塔 / 测试奖杯         | 大量 Vitest 领域/集成/属性测试打底，中层覆盖 API/数据面集成，顶层以 12 段核心 E2E + 轻量实机验收封口                                                                    |
| **Property-Based Testing (PBT)**       | 基于属性的测试                | 使用 `fast-check`（如 `task-invariants.property.test.ts`、`objects-stream.property.test.ts`），随机生成大量输入组合校验状态机不变量，弥补手工枚举样例的盲区             |
| **Contract Testing / Meta-Testing**    | 契约测试 / 元测试             | `tests/tools/workflows.test.ts`、`e2e-workflows.test.ts`、`e2e-scope.test.ts` 解析真实 YAML、Playwright 配置与 `git ls-files`，用测试代码守护 CI 门禁与测试基建不被误改 |
| **Test Impact Analysis (TIA)**         | 测试影响分析 / 增量选测       | `scripts/e2e-scope.ts` + `scripts/lib/e2e-scope-map.ts`，根据 Git `merge-base` 变更路径自动计算必须运行的最小 E2E 段落集合，未命中显式规则一律 **Fail-Safe** 兜底全量   |
| **Required Check / Evidence Gate**     | 必需检查 / 证据硬门禁         | GitHub PR 上的 `verify` 与 `e2e-evidence`：检查结论与具体 commit SHA 绑定，推送新提交自动重置，无法绕过                                                                 |
| **Flaky Test Governance**              | 不稳定测试治理                | 本地 `retries: 0` 暴露时序缺陷、CI `retries: 1` 保留 Trace/截图/日志 Artifact、夜间全量定时巡检并自动创建 `needs-triage` Issue                                          |
| **Testing in Production (TiP)**        | 生产环境测试                  | 在受控隔离条件下验证线上行为；若无隔离直接动真实数据则属反模式（**Unsafe TiP / Test Data Pollution**）                                                                  |
| **Post-Deployment Verification (PDV)** | 发布后验证 / 冒烟验证         | `bun run acceptance` / `bun run smoke`：发布后验证健康端点与核心业务主链路是否存活                                                                                      |
| **Synthetic Monitoring**               | 合成监控 / 线上拨测           | 模拟真实用户周期性走完核心登录/读写/预览/分享链路，持续观察可用性与延迟                                                                                                 |
| **Backup-Protected Acceptance**        | 备份兜底验收                  | 个人单节点无独立 Staging 时，通过「强制 `pg_dump` + 归档校验 + 沙箱前缀操作 + 精准自清理 + 一键 `pg_restore`」换取等价可逆安全网                                        |
| **GUI Agent / Computer Use (CUA)**     | 图形界面智能体 / 自动电脑操作 | 基于视觉大模型直接操控键鼠与桌面界面，定位为 **Autonomous Exploratory Testing（自主探索性测试）**，与确定性 DOM E2E 互补而非替代                                        |
| **Supply-Chain Security Gate**         | 供应链安全门禁                | `security.yml` 中的 `bun audit`、锁文件漂移检查、`gitleaks` 密钥扫描、`actionlint`、CodeQL 与最小权限工作流隔离                                                         |

---

## 三、六大工程亮点深度拆解（面试核心素材）

### 亮点 1：变更路径驱动的 E2E 证据硬门禁（TIA + 权限隔离）

- **解决什么痛点**：全量 12 段真实栈 E2E 在 CI 上需 8–12 分钟，每个 PR 必跑会拖垮节奏并诱发绕过；但如果靠人肉判断“改了这里要不要跑 E2E”，又一定会漏测。
- **方案设计**：
  1. **单一数据源映射**：`scripts/lib/e2e-scope-map.ts` 维护「文件路径 glob → E2E 段落」规则，并严格遵守 **Fail-Safe（宁可多跑，绝不静默漏跑）**——除了显式声明的纯文档/议题目录返回 `none`，任何新增或未命中的代码/配置/脚本文件一律兜底为 `all`。
  2. **跨模块并集**：像同源代理（`apps/web/src/proxy.ts`）同时承载上传数据面、WebDAV 和 MCP，映射表自动取并集触发对应 4 段；AI 底层模块由 Web 问答和 MCP 语义检索共享，自动同时触发 `11-ai-rag` 与 `12-mcp-server`。
  3. **CI 最小权限安全架构（面试高分点）**：`e2e-evidence.yml` 将“判定与执行不可信 PR 代码”和“回写 GitHub Check Run 状态”拆分为不同 job：运行代码的复用工作流 `e2e.yml` **仅持有 `contents: read`**，不碰写权限、不缓存不可信构建产物；只有不检出代码的 `prepare` / `finalize` job 持有 `checks: write`，从根本上杜绝 PR 恶意脚本篡改自身门禁结果。
  4. **优雅处理陈旧状态**：同一 SHA 重新触发时，自动将遗留的 `in_progress` / `queued` Check Run 置为 `neutral`，避免 GitHub 必需检查永久挂起。

### 亮点 2：用“元测试（Meta-Testing）”守住测试基建本身

- **设计思路**：很多团队的 CI YAML、校验脚本、CLI 工具链年久失修，改一行路径就把门禁悄悄改失效了。
- **本项目做法**：
  - `tests/tools/` 下的测试一律**不 import 脚本内部实现**，而是以真实子进程（`spawn`）在隔离临时目录运行脚本文本，从黑盒进程边界断言退出码（`0` 成功 / `1` 失败 / `2` 用法错误）和 `--json` 单行输出契约；
  - `tests/tools/e2e-scope.test.ts` 调用 `git ls-files` 遍历全仓所有已跟踪文件，断言每个非文档文件要么命中显式规则、要么落进全量兜底，且映射表段落与 `tests/e2e/*.spec.ts` 100% 同步；
  - `tests/tools/workflows.test.ts` 与 `e2e-workflows.test.ts` 直接解析 `.github/workflows/*.yml`，把“无 `paths` 过滤”“不引用 `secrets.`”“权限最小化”“失败上传 Artifact”等安全与工程不变量钉死成自动化断言。

### 亮点 3：基于属性的测试（Property-Based Testing）守护复杂不变量

- **为什么单靠 Example-Based 测试不够**：网盘里有大量复杂边界——多阶段任务状态机（上传租约、ZIP 归档、存储同步）、字节流 Range 切片、AI 检索/引用的边界组合。手写 3–5 个例子很难覆盖极端状态转换顺序。
- **本项目做法**：引入 `fast-check` 编写属性测试（如 `task-invariants.property.test.ts`、`objects-stream.property.test.ts`、`ai-bugfixes.property.test.ts`、`archive-task-observation.property.test.ts`），定义领域不变量（例如“任意合法状态迁移序列不会破坏终态一致性”“任意 Range 请求返回字节与原切片严格相等”），自动生成海量随机用例并自动最小化反例（shrinking）。

### 亮点 4：可观测性与 Flaky Test（不稳定测试）治理

- **日志不丢不串行**：`scripts/lib/logs.ts` 与 `scripts/log-capture.ts` 将 Web、API、Worker、E2E、验收输出统一按 `[web]` / `[server]` / `[worker]` / `[e2e]` / `[acceptance]` 行首前缀实时落盘到固定日志目录，每次写入按行 `appendFileSync`（底层 `O_APPEND`），避免多进程并发截断；失败时直接打印日志绝对路径。
- **不掩盖 Flake**：本地运行 E2E 故意设为 `retries: 0`，迫使开发者第一时间看到时序竞态；CI 设为 `retries: 1`，同时开启 `trace: "retain-on-failure"`、`screenshot: "only-on-failure"` 和 HTML/JSON 报告，所有日志与追踪包用 `if: always()` 上传 Artifact 供离线时间轴回放。
- **夜间防回归哨兵**：`nightly-e2e.yml` 每天定时跑 12 段全量，失败时自动下载日志尾部并创建带 `needs-triage` 标签的 GitHub Issue，把“被动发现故障”变成“主动告警闭环”。

### 亮点 5：个人单节点下的“备份兜底非破坏性预发布验收”

- **工程权衡（Trade-off）**：
  - 传统企业做法是维护 `Dev → Staging → Prod` 三套独立环境；
  - 本项目为单人自用的单节点私人网盘（原件本机均有保留、无多租户敏感数据），维护第二套常驻 Staging 数据库 + Redis + 存储卷 + 反向代理的边际收益极低、维护税过高。
- **最优替代架构**：
  1. **跨平台双驱动备份/回滚（`db:backup` / `db:restore`）**：自动识别原生 `pg_dump`/`pg_restore`（Linux 生产机）与本机 Docker `pg-dev` 容器流式管道（Windows 开发机）；生成 `.dump` + `.dump.json`（含 Git Commit、SHA256、TOC 条目数），备份后立即 `pg_restore --list` 验证归档可读，恢复前要求校验 SHA256 且必须显式 `--yes` 防误操作；
  2. **彻底隔离的验收配置（`playwright.acceptance.config.ts`）**：独立于 `tests/e2e/`（不破坏 12 段 CI 契约、绝不触发 `reset.ts` 清库/改密）；
  3. **前缀沙箱 + 精确 ID 自清理**：所有写入限定在 `__acceptance_<runId>` 目录与临时命名凭据，`afterAll` / `finally` 按精确 ID 撤销分享/凭据并永久删除沙箱节点（绝不点击“清空全部回收站”）；
  4. **零硬编码密钥设计**：凭据仅通过进程环境变量或已被 `.gitignore` 忽略的 `.env.acceptance.local` 注入，控制台与报告全脱敏，天然通过 CI `gitleaks` 密钥扫描。

### 亮点 6：AI 时代的新分工——确定性 Playwright + GUI Agent（dsh CUA）

- **核心认知**：直接拿“自动电脑操作（GUI Agent / Computer Use）”做常规回归测试是反模式——基于视觉截图和坐标点击具有概率性、慢、难复现、权限面过大且有间接提示词注入风险。
- **正确定位**：把 **Playwright（DOM/协议层确定性自动化）** 与 **dsh Desktop（`chrome-devtools-mcp` + `@deepseek-ai/dsh-cua-windows` 自动电脑操作）** 精准分工：
  - **Playwright** 负责 100% 可复现的核心业务闭环、API/Cookie/Range/WebDAV/MCP 协议校验和零控制台/5xx 报错门禁；
  - **dsh CUA** 由 `bun run acceptance` 自动生成结构化探索任务单（自动注入当前备份路径、一键回滚命令、专属目录 `__dsh_ui_explore_<runId>` 与 5 条禁止红线），专门攻克脚本难模拟的 **真实桌面拖拽上传、系统原生文件选择/下载校验、暗黑/浅色与响应式布局体感、右键菜单滚动跟随、弹窗键盘焦点与 Esc 行为**。

---

## 四、真实故障与踩坑复盘（可直接用于面试讲述）

| 实战案例                                      | 暴露的现象                                                                                          | 根因分析                                                                                                  | 解决与沉淀                                                                                                                                                         |
| :-------------------------------------------- | :-------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 4MB 分片连接重置**                       | 单测与类型检查全绿，但真实大文件分片上传偶发连接重置                                                | 跨层 HTTP 数据面、代理与分片租约交互只有真实入口才会触发                                                  | 推动建立 [ADR-0016](./adr/0016-verification-chain-and-ci-gate.md) 三层验证体系，将真实栈 E2E 固化为 PR 证据硬门禁                                                  |
| **2. 登录表单 hydration 竞态**                | CI 冷启动跑登录 E2E 时，密码竟然出现在 URL 查询参数里                                               | Next.js SSR 渲染出 `<form>` 后、客户端 JS hydration 完成前被 Playwright 抢点提交，走了浏览器原生 GET 提交 | 根布局写入 `data-hydrated="true"`，E2E 封装 `waitForHydration()` 等待水合完成后再交互                                                                              |
| **3. Windows / Node 26 `localhost` 连接被拒** | 服务已在 `3000/3001` 监听，但测试脚本访问 `http://localhost:3001` 报错                              | 生产模式服务监听 IPv4，而 Node 26 将 `localhost` 优先解析为 IPv6 `::1`                                    | `playwright.config.ts`、健康检查与全部工具脚本统一使用 `127.0.0.1`                                                                                                 |
| **4. 冒烟残留与非空开发库单测耦合**           | 既有冒烟脚本跑完遗留测试文件夹与永久分享；部分 AI 集成单测在有历史数据的库上报 `expected 9 to be 1` | 冒烟脚本缺少 `finally` 精准清理；部分集成测试隐式假设共享开发库业务表为空                                 | 为 `feature-smoke.ts` / `live-smoke.ts` 补齐专属目录与 `finally` 精准清理（`trash/deleteForever` + 撤销分享/凭据）；已根治单测依赖空库状态——Vitest 通过 `tests/setup/vitest-test-db.ts` 派生独立 `_test` 隔离测试库、`tests/setup/test-database-url.ts` 禁止回读根 `.env`，冒烟侧同时支持 `WEBDAV_BASE_URL` 契约并精确校验拒访 HTTP 403，另以 `bun run test:worker-dist` 在独立构建产物上完成冒烟回归 |
| **5. CI `gitleaks` 误报测试令牌**             | PR 首轮安全扫描被测试文件里的假 MCP 令牌字面量阻断                                                  | 高熵测试字符串命中 `gitleaks` 的 `generic-api-key` 规则                                                   | 测试夹具改用低熵占位格式；预发布实机验收凭据彻底外置到 `.env.acceptance.local`（`.gitignore` 忽略）且全日志脱敏                                                    |

---

## 五、面试应答框架与高频追问准备

### 5.1 一分钟精简版（自我介绍 / 项目概览）

> 我在私人云盘项目 `cloudstorage` 里搭了一套四层自动化测试与发布验收体系：
> 第一层用 `bun run verify` 统一本地和 CI 的静态检查、Biome 规范、Vitest 领域单测、属性测试与构建；
> 第二层针对全量 E2E 耗时太长的问题，做了基于 Git 变更路径的测试影响分析（`e2e:scope`）和 GitHub 证据硬门禁（`e2e-evidence`），只跑受影响的 E2E 段落，未命中规则默认全量兜底，并把执行代码与回写检查权限彻底隔离；
> 第三层做夜间全量 E2E 巡检，失败自动附带 Trace 和日志开 Issue；
> 第四层针对个人单节点没有独立 Staging 的场景，做了「强制前置 `pg_dump` 备份校验 + 非破坏性 Playwright 预发布沙箱验收 + `dsh` 自动电脑操作探索性 UI 验收 + 异常一键 `pg_restore` 回滚」闭环，既控制了成本，又保证每次发版可验证、可回滚、零残留。

### 5.2 三分钟深度版（STAR 法则结构）

1. **Situation（背景）**：项目包含 Next.js Web、Hono API、BullMQ Worker 三进程，涉及分片续传租约、WebDAV Class 2、分享权限、PostgreSQL `pgvector` AI RAG 与 MCP Server，跨层链路复杂；早期验证全靠手工拼命令，出现过 4MB 分片上传线上缺陷、冒烟残留测试数据、个人线上无法跑清库 E2E 等问题。
2. **Task（目标）**：在保持单人高频迭代效率（PR 反馈 2–3 分钟）的前提下，建立防漏测的 CI 硬门禁，并低成本解决无独立 Staging 下的发版前/后实机验收与视觉体验验收难题。
3. **Action（行动）**：按 L0–L3 四层落地——① 收口 `verify` 验证链并补充 `tests/tools` 元测试守护 CI YAML 与脚本契约；② 实现 `e2e-scope` 增量选测 + 最小权限 `e2e-evidence` PR 证据门；③ 引入 `fast-check` 属性测试守护状态机与流式数据面；④ 落地跨平台原生/Docker 双驱动 `db:backup` / `db:restore`；⑤ 设计独立于清库 E2E 的非破坏性 `playwright.acceptance.config.ts` 与一键编排器 `bun run acceptance`，自动生成带安全红线的 `dsh` CUA 探索任务单。
4. **Result（结果）**：PR 常规门禁收敛到 2–3 分钟，核心回归有 70 个 Vitest 测试文件 + 12 段全栈 E2E + 夜间巡检兜底；预发布验收实现“一键备份 → 浏览器主链路验证 → 0 残留清理 → 产出验收报告与 dsh 探索单 → 失败秒级回滚”，全链路零明文密钥泄露。

### 5.3 面试官高频追问与回答要点

1. **追问：E2E 这么慢，怎么平衡 PR 合并速度与质量？**
   - 答：用 **TIA（测试影响分析）** 做分层，不做“全跑”或“全不跑”的二选一。本项目按变更路径映射到 12 个 E2E 段落，纯文档跳过、单模块跑子集、共享核心/代理/未映射文件 **Fail-Safe 兜底全量**；同时配合每天凌晨的 **Nightly 全量 E2E** 兜底跨模块长尾回归。
2. **追问：E2E 经常 Flaky（偶发失败），你们怎么治的？**
   - 答：四步组合拳——① 区分本地与 CI 策略：本地 `retries: 0` 拒绝隐藏竞态，CI `retries: 1` 减少偶发抖动阻断；② 从根因消抖：如给前端加 `data-hydrated` 解决 SSR 水合前点击竞态、CI 跑生产构建栈避免 `next dev` 冷编译抖动、租约过期场景精准控制状态；③ 强可观测：固定日志按行落盘 + 失败自动留存 Playwright Trace/截图/HTML 报告；④ 夜间巡检自动建 `needs-triage` Issue 追踪根治。
3. **追问：你们没有独立 Staging 环境，直接在个人环境验收不怕把数据弄坏吗？**
   - 答：这是基于业务风险与 ROI 做的**显式工程权衡**，而不是偷懒裸测。我们用四道防线替代独立 Staging：① 验收编排器默认强制先执行 `db:backup` 并用 `pg_restore --list` + SHA256 验证归档可读；② 验收套件与开发 E2E 物理隔离，绝不执行 `reset.ts` 清库；③ 所有写操作严格收敛在唯一时间戳沙箱目录和临时凭据，`finally` 按精确 ID 清理，绝不清空原有回收站；④ 任何异常可一条 `db:restore --latest --yes` 回滚。若是多租户商业生产系统，则会在此基础上再补独立 Staging 与灰度发布。
4. **追问：AI 自动电脑操作（Computer Use / GUI Agent）能不能直接取代 Playwright？**
   - 答：不能，两者是**互补关系**。Playwright 操作 DOM 与协议，快、便宜、100% 确定、适合放进 CI 做每次提交的回归门禁；GUI Agent 基于视觉与坐标，具有概率性且权限面大，不适合做确定性回归，但极其擅长**探索性 UI/UX 验收**（比如真实桌面拖拽文件进浏览器、系统弹窗交互、暗黑模式与多分辨率视觉错位、弹窗焦点与菜单跟随）。所以我们的流程是先跑完确定性验收并备份，再自动生成带安全边界的任务单交给 `dsh` Desktop 做探索性补位。
5. **追问：为什么还要给 CI 工作流和脚本写测试（`tests/tools/`）？**
   - 答：CI 工作流 YAML 和选测映射表是质量体系的“总闸门”，但 TypeScript 编译器检查不到 YAML 语义或 glob 漏配。如果某天有人误加了 `paths-ignore` 或者新增了目录却忘了加映射，整个门禁就会静默失效。通过进程边界测试与 `git ls-files` 全仓枚举，把门禁规则本身自动化守住，投入小但防退化收益极高。
6. **追问：自动化测试脚本和 CI 里怎么管测试账号密码，防止密钥泄露？**
   - 答：三条原则——① CI 隔离测试栈全部使用固定低熵占位符，不引入任何真实 Secrets；② 实机验收凭据只允许来自进程环境变量或被 `.gitignore` 忽略的 `.env.acceptance.local`，仓库只提交空密码模板 `.env.acceptance.example`；③ 脚本日志、JSON 输出、验收报告与 dsh 任务单全部脱敏，只打印「已设置（已隐藏）」，并由 `security.yml` 的 `gitleaks` 持续兜底扫描。

---

## 六、个人学习与进阶演练路线

如果你想把这套体系彻底吃透，建议按以下顺序动手实践一遍：

1. **看懂验证链入口**：精读 `scripts/verify.ts`、`scripts/lib/preflight.ts` 与 `scripts/lib/e2e-scope-map.ts`，理解“只读预检 → 分层检查 → 统一退出码与 `--json` 契约”的脚手架设计。
2. **理解 CI 安全边界**：对照 `.github/workflows/e2e-evidence.yml`、`e2e.yml` 与 `tests/tools/e2e-workflows.test.ts`，体会“只读运行不可信代码 + 独立 job 回写 Check Run”的权限模型。
3. **亲手跑通一次完整预发布验收**：
   - 复制 `.env.acceptance.example` 为 `.env.acceptance.local` 并填入个人账号凭据；
   - 运行 `bun run acceptance -- --check-only` 检查目标健康与备份驱动；
   - 运行 `bun run acceptance` 观察自动备份、浏览器沙箱操作、精准自清理与生成的 `report.md` / `dsh-exploratory-brief.md`；
   - 将生成的 `dsh-exploratory-brief.md` 交给 **dsh Desktop** 实际体验一次探索性桌面 UI 验收；
   - 用 `bun run db:restore -- --latest --dry-run` 预演一次回滚流程，熟悉紧急恢复手感。
