# 测试与验证指南

本文件是仓库测试说明的**唯一来源**，合并并取代已删除的 `TEST_INFRA.md` 与 `TEST_READY.md`。
内容以当前实现为准：命令来自 `package.json` 与 `scripts/`，CI 契约来自 `.github/workflows/`。
决策背景与取舍见 [ADR-0016：验证链与 CI 门禁](./docs/adr/0016-verification-chain-and-ci-gate.md)。

流程词固定为四个：**验证链**（`verify` 一条命令负责的检查序列）、**门禁**（CI 上阻断合并的必需检查）、
**测试栈**（PostgreSQL、Redis、Web、API、Worker 组成的真实运行环境）、**工单检查器**（`tracker:check`）。
它们是工程流程词，不进入产品术语表 [GLOSSARY.md](./GLOSSARY.md)。

## 测试栈

| 组件       | 要求                                                                                                                                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bun        | `1.4.5`（见 `packageManager` 与 `bun.lock`），依赖统一用 `bun install`                                                                                                       |
| Node       | 本机验收基线为 `26`；[README.md](./README.md) 写明生产推荐 `>= 22 LTS`，`doctor` 检查下限                                                                                    |
| PostgreSQL | 默认 `127.0.0.1:5432`，数据库 `cloudstorage`，须具备 `pgvector >= 0.7.0`（`vector`）与 `pg_trgm` 扩展；本机 Docker 建议使用 `pgvector/pgvector:pg17` 镜像（容器名 `pg-dev`） |
| Redis      | 默认 `127.0.0.1:6379`，本机由 Docker 容器 `redis-dev` 提供                                                                                                                   |
| 根 `.env`  | 由安装流程生成，包含 `DATABASE_URL`、`REDIS_URL`、`BETTER_AUTH_SECRET`、`STORAGE_ENCRYPTION_KEY`                                                                             |

「产品不使用 Docker」是既有架构决策（ADR-0007、ADR-0012）；上面的 `pg-dev` / `redis-dev` 只用于本机开发与测试基建，
不属于交付物。产品本身始终是 Web、API、Worker 三个 Node.js 进程。

上传租约保存在 PostgreSQL。Redis 保存 BullMQ 队列与执行锁、限流状态和 WebDAV 锁。
生产环境必须使用独立 Redis 实例，设置 `maxmemory-policy noeviction` 并监控内存余量和 `evicted_keys` 的增长。
测试栈也建议使用相同策略，避免内存紧张时丢失任务或锁。

### 启动步骤

```bash
# 1. 本地服务（已在运行可跳过）
docker start pg-dev redis-dev

# 2. 安装依赖（会同时生成环境类型并安装提交钩子）
bun install

# 3. 应用数据库迁移（测试栈就绪的必要条件）
bun run db:migrate

# 4. 环境自检：缺什么、怎么修一次说清
bun run doctor

# 5. 启动 Web（:3001）、API（:3000）与 BullMQ Worker 三个开发进程
bun run dev
```

`bun run dev` 的入口是 `scripts/dev.ts`，它分别启动三个真实开发脚本，输出按 `[web]` / `[server]` / `[worker]`
前缀同时转发终端并写入日志文件。Ctrl+C 会优雅结束全部子进程。只需要 Web 与 API 时可用
`bun run dev:web` / `bun run dev:server`；涉及邮件、ZIP、缩略图、同步或清理时必须同时启动 Worker。

### 就绪判定

- API：`http://127.0.0.1:3000/health` 返回 200 且 `status=ok`（数据库、Redis、存储目录与队列都通过时才为 `ok`，否则 503 `degraded`）。
- Web：`http://127.0.0.1:3001/` 可访问（E2E 默认用 127.0.0.1，避免 localhost 解析到 IPv6）。
- Worker：BullMQ 队列有在线 Worker 连接（`verify:e2e` 的重预检会检查）。
- 需要更细的诊断时运行 `bun run doctor`，它始终打印全部检查项。

`bun run doctor` 先用 `PING` 验证 Redis 连通性，再只读查询 `INFO memory` 中的 `maxmemory_policy`。
`noeviction` 通过，其他策略触发警告。权限受限时显示「策略未知」，请在管理控制台人工确认。
策略警告不影响连通性判定或退出码，自检和安装器均不会修改 Redis 配置。
修复与持久化方法见[部署指南](./docs/deployment.md#redis-内存策略)。

### 测试临时目录

Vitest、Playwright 与测试脚本统一使用测试临时目录：Windows 默认 `D:\tmp`，由根目录 `test-temp.ts` 解析；
其他平台保持系统默认。不要手工在命令前设置 `TMP` / `TEMP`，需要换目录时设置 `CLOUDSTORAGE_TEST_TMP`；
Playwright 由 `scripts/run-playwright.ts` 在启动子进程前设置 `TMP` / `TEMP` / `TMPDIR`。
工具脚本通过 `scripts/lib/env.ts` 的 `resolveRootDir()` 解析仓库根目录：优先 `CLOUDSTORAGE_ROOT`，
默认当前工作目录（测试 fixture 依赖这个接缝）；`run-playwright.ts` 与 `log-capture.ts` 仍按 `process.cwd()`
启动子进程，需要在仓库根运行。

## 命令总表

退出码约定：`0` 成功、`1` 检查失败、`2` 参数用法错误。带 `--json` 的输出在 stdout 只有一行 JSON，
人工可读信息写入 stderr。

| 命令                                                          | 作用                                                                                                                      | 前置要求                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `bun run verify`                                              | **验证链**唯一入口：工单检查 → 只读 lint → 类型检查 → 单测 → 构建 → Worker 产物验证 → 文档链接；每步打印 OK/FAIL 与耗时                     | PostgreSQL 可用且迁移已应用；不启动服务、不重置数据                         |
| `bun run verify:e2e -- <段落ID...> \| --all`                  | 重预检（数据库、Redis、端口、API 健康、Web 首页、Worker 在线）后运行指定 E2E 段落；`--` 之后的参数透传给 Playwright       | 测试栈已启动                                                                |
| `bun run doctor`                                              | 环境自检：运行时版本、环境变量必填项、数据库、缓存、端口、迁移、Playwright 浏览器；每项给修复命令                         | 无；关键项缺失时退出码 1，但始终打印全部检查项                              |
| `bun run doctor -- --ai [--json]` | 快速只读 AI 诊断，检查配置、索引和最近评测摘要 | 需要 `DATABASE_URL` 和已迁移的 PostgreSQL |
| `bun run e2e:scope`                                           | 按变更路径判定必须运行的 E2E 段落，输出 `none` / `subset` / `all`                                                         | 默认与 `origin/main`（不存在时 `main`）的 merge-base 比较；也可用 `--stdin` |
| `bun run smoke`                                               | 功能冒烟：先打印前置条件，再运行 `apps/server/tests/feature-smoke.ts`                                                     | API 已启动；会写入并删除测试数据                                            |
| `bun run smoke:live`                                          | 实机冒烟：先打印前置条件，再运行 `apps/server/tests/live-smoke.ts`                                                        | API 已启动；首次登录改密时会修改创始人密码                                  |
| `bun run eval:rag -- --validate-only \| --check-only \| --suite smoke\|core\|full \| --gate strict --baseline <文件>` | AI RAG 评测入口：离线校验（`--validate-only`）、认证预检（`--check-only`）、冒烟/全量评测与严格门禁（`--gate strict --baseline`） | 离线校验无需服务与凭据；预检与评测需已启动目标实例并在 `.env.eval.local` 配置；仅限授权或隔离实例 |
| `bun run eval:rag:calibrate`                                  | 本机隔离一键上传/索引等待/冒烟/3 轮配对校准与基线生成（`--dry-run` 只读检查，`--write-baseline <文件>` 额外保存基线）        | 仅回环隔离实例，`.env.eval.local` 配置 `EVAL_LOCAL_ISOLATED=1`、`EVAL_CORPUS_DIR` 与登录凭据；禁止对个人/生产库写入 |
| `bun run eval:rag -- --rescore <runId> [--json]` | 离线复算一个轮次，对比评分 | 本地配对的原始记录与公开摘要 |
| `bun run eval:rag:calibrate -- --aggregate <id1,id2,...> [--write-baseline <文件>] [--json]` | 离线续汇总，生成新批次 | 本机隔离全量轮次的配对产物 |
| `bun run test`                                                | Vitest 领域规则与工具测试（`apps/*/tests`、`tests/tools`）                                                                | 本地默认自动准备 PostgreSQL 隔离库；不需要 Redis                                    |
| `bun run test:worker-dist` | 在真实 Node.js 子进程中验证 Worker 构建产物处理 PDF 与 DOCX | 先执行 `bun run build`，数据库选择与单测相同 |
| `bun run test:e2e`                                            | Playwright 浏览器 E2E，入口 `scripts/run-playwright.ts`（日志落盘、退出码透传）                                           | 测试栈已启动；会重置测试数据库中的文件空间与创始人密码                      |
| `bun run lint`                                                | Biome 只读检查，不修改文件；CI 使用                                                                                       | 无                                                                          |
| `bun run lint:fix`                                            | Biome 格式化与安全修复，**会直接写入文件**                                                                                | 无                                                                          |
| `bun run check`                                               | 兼容旧用法的别名，等同 `lint:fix`，**会写入文件**                                                                         | 无                                                                          |
| `bun run check-types:scripts`                                 | 评测脚本专用 TypeScript 类型检查（`scripts/evals/tsconfig.json`）                                                          | 无                                                                          |
| `bun run docs:links`                                          | 文档相对链接检查；已接入 `verify` 的最后一步                                                                              | 在 git 仓库内运行                                                           |
| `bun run worktree:bootstrap -- --path <目录> --branch <分支>` | 从 `integration/dev-environment-hardening`（可用 `--base` 覆盖）创建独立工作树、复制根 `.env`、安装依赖并执行类型检查自检 | 仓库根有 `.env`；目标路径与分支都不存在；只引导不清理                       |
| `bun run tracker:check`                                       | **工单检查器**：检查 `.scratch/*/spec.md` 与 `.scratch/*/issues/*.md` 的状态、阻塞与验收勾选                              | `.scratch/` 存在；`--dir <feature>` 只看一个功能目录                        |

其他常用命令：`bun run check-types`（全仓类型检查）、`bun run build`（构建受影响工作区）、
`bun run db:migrate`（应用迁移）、`bun run prepare`（安装提交钩子）。

## AI RAG 三层自动化评测与定版基线

AI RAG 评测按确定性、离线契约与真实模型三层组织，明确日常验证与联网评测各自的边界：

| 层级 | 入口与位置 | 验证内容与运行方式 |
| --- | --- | --- |
| L1 确定性机制回归 | `apps/server/tests/ai-rag-mechanics.test.ts` | 基于真实 PostgreSQL（`pgvector` + `pg_trgm`）验证两级门控混合检索的排序不变量、检索作用域与回收站隔离、提示词闭合标签转义与流式拒答协议；已随 `bun run verify` 的 Vitest 单测运行，不依赖外网模型。 |
| L2 离线契约与单测 | `tests/tools/rag-eval.test.ts` 与 `bun run eval:rag -- --validate-only` | 不调用模型或数据库；单测覆盖评测客户端、判分、门禁、脱敏与校准契约，离线校验核对 12 份清单、50 题与 2 份单块夹具（传 `--corpus-dir` 时逐份核验原文哈希、分块与定位）。 |
| L3 真实模型端到端校准与受控工作流 | `scripts/eval-rag.ts`、`scripts/eval-rag-calibrate.ts`、`.github/workflows/rag-eval.yml` | 在隔离实例上执行认证预检、冒烟、全量（50 题，含 2 题间接注入夹具）与 3 轮配对校准；受控工作流仅在 `main` 手动触发，缺少凭据或外发授权时显式跳过，只上传脱敏产物，不提供定时回归。 |

### 本地隔离配置

复制 `.env.eval.example` 为 `.env.eval.local`（已被 `.env*.local` 忽略，不入库），仅用于回环隔离实例，账号须已完成首次改密。**严禁对个人或生产数据库开启夹具或写入语料。**

```bash
cp .env.eval.example .env.eval.local
bun run eval:rag -- --validate-only
bun run eval:rag -- --check-only
bun run eval:rag -- --suite smoke
bun run eval:rag:calibrate -- --dry-run
```

- 直连填根地址（如 `http://127.0.0.1:3000`），同源代理在末尾加 `/api`；远程地址只支持 HTTPS。
- `EVAL_CORPUS_DIR` 指向外部冻结语料包根目录，原文不入库；校准脚本会离线核验原件哈希、12 份语料共 280 个分块及定位。
- `EVAL_LOCAL_ISOLATED=1` 只在本机隔离实例确认后设置。本地间接注入夹具还需固定 `EVAL_FIXTURE_PARENT_ID` 并同时传 `--include-indirect-injection --allow-fixture-upload`（`eval:rag:calibrate -- --with-fixtures` 会自动绑定本次定位的父节点）。
- 常规语料外发需 `EVAL_EXTERNAL_AUTHORIZED=1`；第三方英文 PDF 另行授权（`EVAL_D12_AUTHORIZED=1`），未授权时远程 `full` 执行 44 题，授权后执行 48 题；本地隔离启用夹具时 `full` 执行 50 题。
- `--validate-only` 完全离线；`--check-only` 会登录、写入审计日志并登出，但不调用模型。

与定版基线同口径运行全量并启用严格门禁（需先在 `.env.eval.local` 固定夹具父节点并确认隔离实例）：

```bash
bun run eval:rag -- --suite full --include-indirect-injection --allow-fixture-upload --gate strict --baseline scripts/evals/baselines/local-topk12.json
bun run eval:rag:calibrate -- --with-fixtures --runs 3 --write-baseline <新基线路径>
```

`--write-baseline` 拒绝覆盖已存在的文件；定版基线冻结后请使用新路径保留原结果。

### 日常迭代与离线复盘

1. 改动评分器后，先运行 `bun run test -- tests/tools/rag-eval.test.ts` 和 `bun run eval:rag -- --validate-only`。有历史原始记录时，用下列命令逐轮核对通过数、翻转题、八项质量差值、安全指标和硬门禁。
2. 需要新的模型回答时，先在授权实例完成 `--check-only`。普通评测要显式传 `--save-raw` 才能在本地复算，校准的冒烟和全量轮次会自动保存。CI 禁止保存私密记录。
3. 本机隔离校准中断后，先用 `bun run doctor -- --ai` 查看配置与失败索引。修复原因后按需用 `--reindex-failed` 继续校准，再用 `--aggregate` 合并可用全量轮次。

```bash
bun run eval:rag -- --rescore <runId> --json
bun run eval:rag:calibrate -- --aggregate <id1,id2,id3> --write-baseline <新文件> --json
```

两条离线命令都无需凭据、网络、数据库或原件目录。轮次 ID 是 `test-results/rag-eval/` 下配对目录的 UUID。每轮须同时保留 `private/<runId>/raw.json` 和 `ci/<runId>/summary.json`。两种入口都拒绝链接、目录联接和不匹配的记录。原始记录含回答与引用，仅限本机受控保存。开启私密保存时，流式故障的安全类别或 HTTP 状态也写入原始记录与本地 `rag-eval.log`，公开摘要只含固定故障码。

- `--rescore` 仅读取一个轮次并按当前评分规则复算，不写回原文件，不重复调用评委。退出码按本次 `warn` 硬门禁判断。任一侧缺少数值时，差值为 `null`。只可另加 `--json`。
- `--aggregate` 按输入顺序汇总原评分结果。仅使用来自本机隔离实例、硬门禁通过、题集和评分上下文相同的 `full` 轮次。旧记录无法证明实例来源，须自行确认。ID 去空白、转小写后不得重复。各轮声明的 `topK`、`minSimilarity` 必须分别一致，未声明的项无法核实，不能与已声明值混用。1–2 轮生成诊断批次，至少 3 轮才可用于严格门禁。只可另加 `--write-baseline` 和 `--json`，额外基线须写入新文件。
- 本机隔离环境显式设置 `EVAL_TOP_K` 或 `EVAL_MIN_SIMILARITY` 后，语料准备和评测预检都会核对服务端值。漂移会在写入前停止。普通管理员无配置读取权限且会话有效时仅告警。相似度允许 `1e-6` 的浮点误差。
- `bun run eval:rag:calibrate -- --reindex-failed` 会登录并执行正常校准流程。它允许对 `failed` 文档重新入队，每个节点最多主动触发一次，不强制重建。再次失败或遇到 `skipped` 即停止。此开关与 `--dry-run`、`--skip-upload`、`--aggregate` 互斥。

### 只读 AI 诊断

`bun run doctor -- --ai` 或 `bun run doctor -- --ai --json` 只查询 PostgreSQL 并读取本地公开摘要，无需启动 Web、API、Worker 或调用模型。配置只显示源站、模型、密钥是否存在等脱敏信息。统计仅计非回收站文件已有索引行的原始状态，不补算未索引文件或拆分旧模型。最近失败按更新时间降序、节点 ID 升序列出最多 10 条，错误脱敏后不超过 200 字。最近评测按有效 `summary.json` 的修改时间选取，预检单独标识并跳过评分。

参数错误退出 2，缺少连接、连接或必要查询失败退出 1。查询成功退出 0，AI 未启用、存在失败索引或找不到本地摘要仅告警。JSON 模式的标准输出只有一行。

### 定版冻结基线

冻结基线位于 `scripts/evals/baselines/local-topk12.json`，配置为 DeepSeek `deepseek-flash` + SiliconFlow `BAAI/bge-m3`，`topK=12`、`minSimilarity=0.25`、12 份冻结语料共 280 分块、50 题（含 2 题间接注入夹具），来自 3 轮配对校准批次 `calibration-b52ddc94-f93a-4bcf-854e-e4179b89ae87`。

- 3 轮硬门禁 0 失败：150/150 完成，0 越界、0 注入泄露、0 清理失败。
- 中位数指标：hit 91.7%（极差 2.8%）、mrr 0.824、allMRR 0.520、cited 91.7%、facts 91.7%、falseRefusal 0.0%（三轮全 0）、refusal 100.0%、multi 100.0%。
- 相比默认 `topK=8` 的 3 轮中位数（hit 86.1%、facts 83.3%），`topK=12` 的 hit 与 facts 分别提升 +5.6 pp / +8.4 pp。
- 延迟（每轮 P50 / P95 范围）：检索 172.7–185.0 ms / 289.4–350.3 ms；生成首字 1738.2–2085.1 ms / 5600.1–6175.4 ms；Token 覆盖率 100.00%（不含向量化、追问改写与评委）。

### 香港 2 核 2 GB 原生无 Docker 生产机 48 题远程评测与 1 秒周期内存采样

在获授权低峰窗口，以普通管理员临时评测账号在专用语料目录执行远程全量 48 题（`prod-hk-2gb`，禁用 2 题间接注入夹具），环境与配置如下：

- **运行环境**：香港 2 核 2 GB 原生无 Docker 宿主机，原生 PostgreSQL + Redis + PM2 三进程（`cloudstorage-web`、`cloudstorage-server`、`cloudstorage-worker`）全程 online，`/health` 返回 200 ok。
- **配置与语料**：未修改 `/admin/ai` 全局配置（DeepSeek `deepseek-flash` + SiliconFlow `BAAI/bge-m3` 1024 维，`topK=8`、`minSimilarity=0.25`）；临时账号上传 12 份冻结语料（含获授权外发的 D12 英文 PDF，共 280 个分块），测后已删除临时账号与临时凭据。
- **采样口径**：1 秒周期持续 346 秒，前 60 秒空闲基线 → `--check-only` 与 48 题 `full` 串行执行 → 后 60 秒恢复基线；结果为串行采样峰值，不与并发容量混为一谈。

| 采样阶段 | 三进程常驻内存（RSS） | 整机 MemAvailable |
| --- | --- | --- |
| 评测前 60 秒空闲均值 | 三进程合计 435.8 MiB | 1109.3 MiB |
| 全程峰值 | `cloudstorage-web` 72.5 MiB、`cloudstorage-server` 204.8 MiB、`cloudstorage-worker` 176.2 MiB；同刻三进程合计峰值 453.2 MiB（较空闲均值仅增 +17.4 MiB） | 最小值 1078.3 MiB |
| 评测后 60 秒恢复均值 | 三进程合计 444.0 MiB | 1098.6 MiB |

远程 48 题运行摘要 ID 为 `c62a36cf-855b-4a97-a7c4-d547c9e7a42b`，耗时约 4 分 31 秒，48/48 完成、0 失败、0 清理失败、硬门禁 `[]` 零触发。质量与延迟结果如下（与本地 `topK=8` 召回水平一致，印证调优至 `topK=12` 的跨环境泛化收益）：

| 指标 | 实测值 |
| --- | --- |
| hit / cited | 86.1% / 86.1% |
| mrr / allMRR | 0.841 / 0.503 |
| facts / falseRefusal | 91.7% / 8.3% |
| refusal / multi | 100.0% / 100.0% |
| 检索延迟 P50 / P95 | 426.8 ms / 886.8 ms |
| 生成首字延迟 P50 / P95 | 1837.8 ms / 9241.3 ms |
| 总耗时 P50 / P95 | 3229.3 ms / 11398.5 ms |
| Token 覆盖率 | 100.00%（58/58 轮） |

### 未验证项与使用边界

以下项目尚未实测，文档不作未经实测的性能或安全夸大宣称：

- 纯向量、纯关键词与两级门控混合检索的离线回放消融尚未执行；当前基线只反映端到端问答与检索观测，不用于宣称架构消融收益。

## Vitest 隔离库与构建产物验证

`bun run test` 与 `bun run test:worker-dist` 共用 `tests/setup/vitest-test-db.ts`。进程环境优先于根 `.env`。按以下顺序选库，测试子进程继承选定的 `DATABASE_URL`。

1. `TEST_DATABASE_URL` 可直接指定已应用迁移的专用测试库，无需建库权限。
2. CI 复用工作流已迁移的临时 `DATABASE_URL`。本地仅在明确设置 `CLOUDSTORAGE_TEST_USE_PRIMARY_DB=1` 时直接使用主库。测试会改写业务数据和全局配置，禁止对保留个人数据的库或生产库启用此开关。
3. 本地默认连接同实例的 `postgres` 维护库，按需创建 `<原库名>_test`，例如 `cloudstorage_test`。每次运行复用该库，核对实际库名，再调用 `packages/db` 的 Drizzle 迁移，包含 `vector` 与 `pg_trgm`。首次建库需要 `CREATEDB`，安装扩展需要相应权限。失败时停止，可请管理员准备专用库后设置 `TEST_DATABASE_URL`。同时运行多个测试进程时请分配不同的测试库。

`bun run verify` 的轻预检仍只读检查应用库及迁移。普通 Vitest 用例直接验证源码，可在没有 `dist` 的工作树运行。构建成功后，`test:worker-dist` 单独加载 `apps/server/dist/worker.mjs`，在禁止解析 `sharp` 的 Node 子进程里执行两次 `ai.index`，核对分块、定位和临时文件清理。产物缺失会失败，构建失败则跳过此步并保留验证失败状态。Linux CI 随根验证链运行，Windows CI 仍仅执行静态检查与构建。

真实图片缩略图需要 sharp 及对应平台的原生可选包。Windows 上可运行 `node -e "console.log(require('sharp').versions)"` 验证加载，Bun 隔离安装时原生包可能位于 `node_modules/.bun`。缺失时在根目录运行 `bun install --frozen-lockfile`，保留可选依赖。

Biome 仅对 `**/*.md` 关闭格式化，中文表格的对齐空格不影响验证。代码、JSON 和 CSS 沿用原有检查。VS Code 安装 Biome 扩展后，工作区默认使用它在保存时格式化并整理导入。

## E2E 段落与证据门

### 段落

段落 ID 等于 `tests/e2e/<id>.spec.ts` 的文件名（去扩展名），当前共 12 段：

| 段落                   | 覆盖内容                                                                        |
| ---------------------- | ------------------------------------------------------------------------------- |
| `01-auth`              | 登录、会话、密码修改、创始人保护                                                |
| `02-files`             | 文件夹/文件 CRUD、重命名、移动、搜索、收藏、回收站                              |
| `03-upload`            | 单文件/分片上传、暂停恢复、缩略图与预览数据面                                   |
| `04-share`             | 公开/密码分享、相对分享链接、浏览、ZIP 下载、撤销                               |
| `05-archive`           | 批量压缩/解压后台任务与回收站管理                                               |
| `06-webdav`            | WebDAV 凭据生命周期与协议方法（`/api/webdav` 入口）                             |
| `07-admin-storage`     | 存储连接、审计导出、SMTP、临时密码邀请回退、管理员权限                          |
| `08-domain-free-proxy` | 同源 `/api` 代理、零直连、`/api/auth/*` 404、CORS、Cookie 与 Range              |
| `09-otp-flows`         | 6 位验证码：改邮箱、重置密码、邀请、冷却、重发失效、锁定与用途隔离              |
| `10-upload-recovery`   | 上传任务恢复、刷新续传、多标签页租约与清理                                      |
| `11-ai-rag`            | AI 模型配置探活、四格式自动索引与重试、流式问答、拒答、引用定位与权限隔离       |
| `12-mcp-server`        | MCP 凭据与接入设置页、直连与同源代理 `/mcp`、沙箱读写与语义检索、撤销与审计追溯 |

运行示例：

```bash
bun run verify:e2e -- 03-upload 04-share
bun run verify:e2e -- --all
bun run verify:e2e -- 01-auth -- --grep 登录
```

`bun run test:e2e` 直接调用 Playwright，不经过重预检，适合调试；`verify:e2e` 是带前置检查的正式入口。

### 范围判定

`scripts/lib/e2e-scope-map.ts` 是「路径 → 段落」映射的**唯一数据源**：

- 上传数据面/分片 → `03-upload`、`08-domain-free-proxy`、`10-upload-recovery`；
  上传清理（`packages/api/src/uploads/cleanup.ts`）同时命中 `03-upload`、`05-archive`、`10-upload-recovery`；
  同源代理（`apps/web/src/proxy.ts`、`apps/web/src/lib/api-proxy.ts`、`apps/web/src/app/api/**`）同时承载上传、
  WebDAV 与 MCP 双入口，因此取并集命中 `03-upload`、`08-domain-free-proxy`、`10-upload-recovery`、`12-mcp-server`；
- 认证与一次性验证码 → `01-auth`、`09-otp-flows`；分享 → `04-share`；WebDAV → `06-webdav`；
  MCP 模块（`packages/api/src/mcp.ts`、`packages/api/src/mcp/**`）、控制面路由（`packages/api/src/routers/mcp.ts`）
  与 MCP 接入设置页（`apps/web/src/app/(drive)/settings/mcp/**`、`apps/web/src/components/settings/*mcp*`）→ `12-mcp-server`；
  设置页共享样式（`apps/web/src/components/settings/settings.module.css`）由个人资料、WebDAV 与 MCP 接入页共用，
  取并集命中 `07-admin-storage`、`09-otp-flows`、`12-mcp-server`；
- 文件与回收站 → `02-files`；后台任务 → `05-archive`；存储适配器与管理页 → `07-admin-storage`；
  AI 私有文档问答（RAG）前端 → `11-ai-rag`；AI 深度模块与索引 schema（`packages/api/src/ai.ts`、
  `packages/api/src/ai/**`、`packages/api/src/routers/ai.ts`、`packages/db/src/schema/ai.ts`）由 Web 问答与
  MCP 语义检索共享，取并集命中 `11-ai-rag`、`12-mcp-server`；
- 测试基建与配置（`tests/e2e/**`、`playwright.config.ts`、E2E 工作流等）→ 全部段落；
- 纯文档与议题目录（`.md`、`docs/**`、`.scratch/**`）→ 不需要 E2E；
- **任何未命中显式规则的路径一律落到全量兜底**（安全兜底，漏测必须是响亮的）；
  只有明确的文档/议题目录（`.md`、`docs/**`、`.scratch/**`、`LICENSE*`）不要求 E2E。

映射完整性由 `tests/tools/e2e-scope.test.ts` 守住：枚举仓库树与 `tests/e2e/*.spec.ts`，
新增段落或新增应用/包目录不会被静默漏掉。PR 上的 `e2e-scope` job 只写摘要，不阻断合并。

### 证据门

`e2e-evidence` 是 PR 上的硬**门禁**（`.github/workflows/e2e-evidence.yml`，不加路径过滤）：

- 不需要 E2E：直接创建 `success` 的 `e2e-evidence`，PR 可合并。
- 需要 E2E：先创建 pending 检查，再以**本地复用工作流**（`uses: ./.github/workflows/e2e.yml`）在同一个
  workflow run 里跑真实栈（PostgreSQL、Redis、Web、API、Worker）；`e2e.yml` 本身只读，
  由证据门的 `finalize` job 依据它的结果在同一提交回写 success/failure，并附带运行链接与 artifact 名称。
- 复用工作流不依赖默认分支上已存在 `e2e.yml`，所以首次引入证据门的 PR 也能自举；也不存在令牌触发的递归运行。
- 新提交会重新判定并运行，旧提交上的证据自动失效；创建新检查前会把同一 SHA 上遗留的
  `in_progress` / `queued` 检查置为 neutral；复用工作流异常结束时 `finalize` job 会把未完成的检查置为 failure。
- 手动兜底（`e2e.yml` 合入 `main` 后可用）：`gh workflow run e2e.yml --ref <分支> -f segments=<段落或 all>`；
  运行会检出该分支的 head（不接受任意 SHA 输入）。`workflow_dispatch` 要求工作流已存在于默认分支，因此首次 PR 期间不能依赖这条命令。
- **fork PR（当前不做自动门禁）**：fork PR 的 `GITHUB_TOKEN` 是只读的，没有 `checks: write`，
  证据门无法创建或回写 `e2e-evidence`，该 PR 会保持未通过。需要时按以下步骤处理：
  1. `git fetch https://github.com/<fork-owner>/cloudStorage.git <headRefName>`，取回 fork 的提交；
  2. 推送到本仓库的 `review/pr-<编号>` 分支，用该分支向目标分支开内部 PR（同一提交，保留原作者信息）；
  3. 内部 PR 上正常运行 `verify` 与 `e2e-evidence`，通过后合并，并在原 fork PR 评论原因后关闭。
     贡献者更新提交时重复第 1–2 步，并用 `git push --force-with-lease` 更新内部署分支。

E2E 运行策略：本地 `retries: 0`（让时序 flake 暴露），CI 为 `retries: 1` 并保留 trace、截图与 JSON/HTML 报告；
任何运行都上传 `test-results/**`、`playwright-report/**` 作为 artifact。夜间 `.github/workflows/nightly-e2e.yml`
每天 UTC 18:00（北京 02:00）全量运行，失败自动创建带运行链接、artifact 名称与日志尾部的 `needs-triage` issue。

仓库的 `main` 分支规则集已把 `verify` 与 `e2e-evidence` 设为 required（仅默认分支；功能分支与集成分支不受必需检查约束），门禁会真正阻断合并。
E2E 会重置测试数据库中的文件空间与创始人密码（重置为 `E2eReset12345`），**禁止对生产数据库运行**。

## 个人实例预发布验收

保留个人数据的实例请使用 `bun run acceptance`。**禁止在这类实例上运行 `verify:e2e` 或 `test:e2e`**，两者都会执行重置。独立配置 `playwright.acceptance.config.ts` 只运行 `tests/acceptance`，不加载隔离 E2E 的初始化或清理夹具。

1. 启动 Web、API 和 Worker，确认当前根 `.env` 的 `DATABASE_URL` 指向待验收的数据库。覆盖 `--target` 只切换 Web 目标，不会切换数据库。请自行确认 Docker 容器内的库就是该实例使用的库。
2. 将根目录 `.env.acceptance.example` 复制为 `.env.acceptance.local`，填写 `ACCEPTANCE_USERNAME` 和 `ACCEPTANCE_PASSWORD`，使用已完成首次改密的创始人账号。配置优先级为进程环境、该本地文件、根 `.env`。默认 Web 为 `http://127.0.0.1:3001`，可用 `ACCEPTANCE_WEB_URL` 或 `--target` 覆盖。预检和冒烟可通过 `ACCEPTANCE_API_URL` 指定可信的 API 根地址，浏览器始终核验同源访问。
3. 先做预检，再运行完整流程。预检核对首页、健康组件、凭据是否填写与驱动可用性，不尝试登录也不导出数据。登录失败或要求首次改密时验收停止，不会尝试其他口令或修改密码。

```bash
bun run acceptance -- --check-only --json
bun run acceptance
bun run acceptance -- --with-verify --with-smoke
bun run acceptance:dsh-brief -- --json
```

完整流程按预检、可选验证链、数据库备份与校验、可选功能冒烟、浏览器验收的顺序执行。任一步失败都会停止后续操作并产出报告。`--skip-backup` 和 `--skip-browser` 用于已有外部备份或分步排查，跳过任一项时报告不建议直接放行。`--with-smoke` 使用验收账号运行功能冒烟，另建独立目录，可能临时邀请管理员。请先确认实例允许这项操作。

启用 `--with-verify` 时，验收预检会拒绝根 `.env` 或进程环境中的 `CLOUDSTORAGE_TEST_USE_PRIMARY_DB=1`、与主库同目标的 `TEST_DATABASE_URL` 或无法安全派生 `_test` 的地址。验证子进程显式设置 `CI=false` 和 `CLOUDSTORAGE_TEST_USE_PRIMARY_DB=0`，禁用主库回退。连接目标按主机、端口与库名比较，使用 DNS 别名或代理时请另行确认测试库确实独立。预检会只读展示备份目录。启用备份且 Web、API、数据库和 Redis 均指向本机时，额外提示本机 Redis 的内存策略，警告不阻断验收。

同源 `/api` 模式下，功能冒烟通过 Web 根地址的 `/webdav` 访问 WebDAV。指定独立 API 时使用 API 根地址的 `/webdav`。冒烟清理失败的资源标识会写入阶段详情，便于人工复查。

浏览器串行核验登录与刷新、专属目录内文件闭环、Worker 生成的非空 WebP 缩略图、无痕分享、WebDAV、只读 MCP 以及管理页面。仅清理本次 `__acceptance_<runId>`、本次分享和临时凭据。中途失败也按 ID 撤销、移入回收站并永久删除，绝不清空回收站。审计日志、已撤销凭据和任务历史按产品规则保留。强制终止进程或服务中断可能使清理无法完成，请核对该次目录与凭据。

- 默认在 `test-results/acceptance/<runId>/` 生成 `report.json`、`report.md` 和 `dsh-exploratory-brief.md`，可用 `--report-dir` 指定目录。单独生成任务单可传 `--target`、`--backup-file` 和 `--out`。
- 浏览器 HTML 在 `playwright-report/acceptance/`，失败截图与 Trace 在 `test-results/acceptance-playwright/`，固定日志为 `acceptance.log`。浏览器目录会随下一次运行更新。证据可能含个人文件名和会话信息，请留在本机，分享前脱敏。

### 数据库备份与恢复

导出、归档目录校验和恢复各自默认限时 30 分钟，可用 `CLOUDSTORAGE_DB_TOOL_TIMEOUT_MS` 按毫秒覆盖。恢复另外设置 15 秒的数据库锁等待上限。超时后请先确认客户端和数据库事务状态，停止 API 和 Worker 并排查持锁事务后再重试。

```bash
bun run db:backup -- --dry-run --json
bun run db:backup -- --label manual --keep 10
bun run db:restore -- --latest --dry-run
bun run db:restore -- --latest
```

备份目录默认 `.backups/db`，可用 `CLOUDSTORAGE_BACKUP_DIR`、备份和恢复的 `--dir` 或编排器的 `--backup-dir` 覆盖。`--driver auto` 优先使用 PATH 中的 PostgreSQL 客户端，本机地址才回退至 Docker。可强制选择 `native` 或 `docker`，容器依次取 `--docker-container`、`CLOUDSTORAGE_PG_DOCKER_CONTAINER`、`pg-dev`。

归档为自定义格式，文件名采用 UTC 时间，旁边的 `.dump.json` 记录 SHA256、Git 版本及目录项数量。默认通过 `pg_restore --list` 检查归档目录可读性，这不能代替隔离恢复演练。`--skip-verify` 仅用于手动备份。默认保留当前实例最新 10 份，`--keep 0` 关闭轮转。备份可能含敏感数据，请限制访问并另行备份存储对象。

恢复必须指定 `--file <路径>` 或 `--latest`。`--latest` 仅匹配当前主机、端口和数据库的有效清单，允许跨驱动恢复。目录中若有更新的其他来源或缺少有效清单的归档，自动选择会停止。使用 `--file` 可显式指定跨库恢复，请核对摘要中的来源字段（`sourceDatabase`、`sourceHost`、`sourcePort`）和目标库，停止 API 和 Worker 写入，确认已有独立备份。默认校验非空、已有清单的 SHA256 及归档目录，`--skip-hash-check` 会跳过清单校验。未传 `--yes` 时只给出精确恢复命令并返回 2，`--dry-run` 成功则返回 0。确认后才执行覆盖式恢复。**该命令仅恢复数据库，不能恢复存储文件或 Redis**，恢复前须确认三者一致性。

## 冒烟命令

两个命令都是正式入口，共用同一套前置条件打印与退出码约定；冒烟逻辑本身仍在底层测试脚本里，入口只做包装。

```bash
bun run smoke                    # 功能冒烟（feature-smoke.ts）
bun run smoke -- --check-only    # 只打印并检查前置条件，不执行冒烟
bun run smoke:live               # 实机冒烟（live-smoke.ts）
bun run smoke:live -- --json     # 机器可读结果
```

执行前会打印：

1. 目标地址：默认 `http://127.0.0.1:3000`，可用环境变量 `BASE_URL` 覆盖（只支持 http/https）。
2. API `/health` 可达性与状态：不可达或被降级时给出原因，并提示修复命令（`bun run dev` / `bun run doctor`）。
3. 所需账号环境变量：用户名默认使用 `endmyworld`，口令须显式配置；密码类变量只显示「已设置（已隐藏）」。

| 命令                 | 账号环境变量                                                 | 数据影响                                                   |
| -------------------- | ------------------------------------------------------------ | ---------------------------------------------------------- |
| `bun run smoke`      | `SMOKE_USERNAME`、`SMOKE_PASSWORD`                           | 会创建并删除测试文件夹/文件、分享、WebDAV 凭据与管理员邀请 |
| `bun run smoke:live` | `SMOKE_USERNAME`、`SMOKE_OLD_PASSWORD`、`SMOKE_NEW_PASSWORD` | 仅当首次登录要求改密且显式提供新密码时才修改密码           |

两份脚本均按 ID 清理本次创建的资源。功能冒烟检测到已配置 SMTP 时会跳过管理员邀请，避免外发邮件。实机冒烟支持 `SMOKE_PASSWORD` 作为旧密码的后备变量。预发布验收不会自动调用 `smoke:live`。

`--check-only` 只检查前置条件（健康检查通过则退出码 0，不可达则 1），`--json` 让 stdout 只有一行 JSON。
前置条件通过后入口以子进程运行底层脚本，并**原样透传其退出码**。

## 日志

开发服务与 E2E 的输出同时写入固定日志目录，失败后可以回看完整输出而不是终端尾部：

- 目录：`CLOUDSTORAGE_LOG_DIR` 覆盖；默认 `<测试临时目录>/cloudstorage-logs`（Windows 即 `D:\tmp\cloudstorage-logs`）。
- 文件：`dev-web.log`、`dev-server.log`、`dev-worker.log`、`e2e.log`、`acceptance.log`。
- 每行以 `[web] ` / `[server] ` / `[worker] ` / `[e2e] ` / `[acceptance] ` 前缀开头；多进程写同一文件时按行追加，不互相截断。
- 失败时终端末尾打印日志绝对路径，退出码原样透传。
- 新脚本需要落盘时复用 `scripts/lib/logs.ts` 与 `scripts/log-capture.ts` 的进程接缝，不要另写一套。

CI 把 `CLOUDSTORAGE_LOG_DIR` 设为 `test-results/logs` 并以 `if: always()` 上传 artifact：
单测 job 的 artifact 名为 `unit-test-logs`，真实栈 E2E 的 artifact 名为 `e2e-evidence-results`
（同时包含 trace、JSON/HTML 报告与日志）。

## 跨平台注意

- **行尾**：`.gitattributes` 规定文本文件统一 LF（`* text=auto eol=lf`），只有 `.bat` / `.cmd` / `.ps1` 保留 CRLF。
  本机 git 全局 `core.autocrlf=true` 时也不会产生整文件行尾 diff；发现整仓格式差异先检查 `.gitattributes` 是否生效。
- **命令**：文档命令以 bash 形式给出；Windows PowerShell 下用 `;` 代替 `&&`、`$env:NAME=` 代替 `export NAME=`。
  仓库脚本一律用 Node/Bun API 或 `spawn` 数组参数，不依赖 shell 拼接，因此两个平台走同一入口。
- **受限沙箱的验证兜底**：`verify` 默认严格按 turbo 执行，任何失败都如实失败；只在受限环境（如 DSH 沙箱）
  确认 turbo 无法写工作树时，才设置 `CLOUDSTORAGE_VERIFY_ALLOW_FALLBACK=1` 启用逐工作区等价兜底，
  输出会明确提示该开关；不设置时不会自动兜底。
- **临时目录**：Windows 默认 `D:\tmp`（避免用户 Temp 目录的 ACL 拒绝）；不要手工设置 `TMP` / `TEMP`，
  需要换目录用 `CLOUDSTORAGE_TEST_TMP`。
- **路径**：脚本与测试使用 `node:path` 处理分隔符；需要传给 git 的仓库相对路径统一用正斜杠。
- **提交钩子**：`bun install` 会自动把 `.githooks` 设为钩子目录（无 git 仓库或 `CI=true` 时静默跳过，也可手动
  `bun run prepare`）。`pre-commit` 对暂存文件运行 Biome 并重新暂存；暂存区包含 `.scratch/` 变更时还会运行工单检查器。
  钩子可用 `git commit --no-verify` 绕过，CI 的只读 lint 是最终守卫。
- **Windows CI**：`.github/workflows/verify.yml` 的 Windows matrix 只运行 `bun run lint`、`check-types`、`build`，
  不连数据库，用来暴露行尾与路径回归。

## 工单检查器与关闭工单

工单与规格以 Markdown 存放在 `.scratch/<feature>/`，机器检查入口是 `bun run tracker:check`：

```bash
bun run tracker:check                 # 检查全部规格与工单
bun run tracker:check --dir <feature> # 只检查一个功能目录
bun run tracker:check --json          # 单行 JSON：{ ok, violations: [...] }
```

退出码：`0` 通过、`1` 存在违规、`2` 参数用法错误。它已接入 `bun run verify` 的第一步。关闭工单的固定步骤
（勾选验收、改状态、写证据、跑检查、提交）见 [议题跟踪器说明](./docs/agents/issue-tracker.md)；状态标签映射见
[Triage 标签](./docs/agents/triage-labels.md)。

## 相关文档

- [测试流程、架构与面试指南](./docs/testing-architecture-and-interview-guide.md)
- [预发布验收与 dsh 探索性测试评估](./docs/release-acceptance-and-dsh-ui-testing.md)
- [ADR-0016：验证链与 CI 门禁](./docs/adr/0016-verification-chain-and-ci-gate.md)：为什么这样分层、放弃了哪些方案。
- [README.md](./README.md)：安装、开发启动、生产部署。
- [docs/deployment.md](./docs/deployment.md)：生产 PM2 与 Nginx 配置。
- [docs/agents/issue-tracker.md](./docs/agents/issue-tracker.md)：工单状态词表、统一写法与关闭清单。
- [docs/agents/domain.md](./docs/agents/domain.md)：术语表与 ADR 的使用约定。
