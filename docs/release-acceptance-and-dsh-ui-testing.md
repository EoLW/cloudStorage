# 测试流程评估、dsh 探索性 UI 验收方案与个人预发布验收体系

本文记录对 `cloudstorage` 现有测试流程的全面评估、面向个人单节点场景（以数据库备份兜底、不额外搭建独立 Staging 环境）配合 `dsh` 自动电脑操作（CUA）做探索性 UI 验收的架构分析，以及正式落地的自动化测试与预发布验收标准流程。

相关文档：

- [测试与验证指南](../TESTING.md)
- [测试工程体系深度解析与面试讲解指南](./testing-architecture-and-interview-guide.md)
- [ADR-0016：验证链与 CI 门禁](./adr/0016-verification-chain-and-ci-gate.md)
- [生产环境部署指南](./deployment.md)
- [AI 私有文档问答部署指南](./ai-rag.md)
- [MCP 配置与使用](./mcp.md)

---

## 一、现有测试流程评估分析

### 1.1 已有工程优势

对照 [ADR-0016](./adr/0016-verification-chain-and-ci-gate.md) 与当前仓库实现，开发期与 PR 门禁的验证基础已经比较扎实：

1. **统一本地/CI 验证链（`bun run verify`）**：单命令串行执行只读轻预检与 7 步守卫（`tracker:check → lint → check-types → test → build → test:worker-dist → docs:links`），输出分步耗时与统一退出码（`0/1/2`）。
2. **高密度单测与契约守卫**：`apps/server/tests`、`apps/web/tests` 与 `tests/tools` 覆盖领域规则、`fast-check` 属性测试、进程边界测试，以及 `.github/workflows/*.yml` 与 `playwright.config.ts` 的机器契约测试。
3. **路径驱动的 E2E 证据硬门禁**：12 段全栈 Playwright E2E（`01-auth` 至 `12-mcp-server`）由 `scripts/lib/e2e-scope-map.ts` 精确映射，配合 PR `e2e-evidence` 必需检查与每日 `nightly-e2e` 全量回归（失败自动创建 `needs-triage` Issue）。
4. **供应链安全与跨平台守卫**：`security.yml` 集成依赖审计、锁文件校验、`gitleaks` 密钥扫描、`actionlint`、CodeQL 与 `knip`；`verify.yml` 独立验证 Windows 平台行尾与路径构建。
5. **可观测基础设施完善**：`bun run doctor` 提供逐项自检与修复指引；`scripts/lib/logs.ts` 与 `scripts/log-capture.ts` 实现带进程前缀的固定日志落盘。

### 1.2 实测基线与识别出的 7 项核心缺口

改造前的 `main` 分支实测基线（`bun run doctor` + `bun run verify`）：

- `bun run doctor`：通过 `8/9`、警告 `1`（`redis-dev` 的 `maxmemory-policy` 为 `allkeys-lru`）、失败 `0`（PostgreSQL 16.16、`vector 0.8.0`、`pg_trgm 1.6`、7 个迁移、API `:3000`、Web `:3001`、Playwright Chromium 均正常）。
- `bun run verify`（实测 70 个 Vitest 测试文件）：`tracker:check`（10 目录 91 文件）与 `docs:links`（31 文件 58 条相对链接）全通过；Vitest 通过 `68/70`，暴露出 2 个典型存量问题：
  1. `apps/server/tests/ai-document-indexing.test.ts` 在非空开发库上断言 `expected 9 to be 1`（部分集成单测隐式假设共享开发库业务表为空，存在状态耦合）；
  2. `apps/server/tests/ai-pdf-docx-extractors.test.ts` 直接加载 `apps/server/dist/worker.mjs`（在 `verify` 链中 `test` 排在 `build` 之前，且本机缺少 `sharp` 的 Windows 原生二进制包时报错）。

面向“个人自用私人网盘的发版前/发版后验收”视角，原有体系存在以下核心断层：

| 编号  | 缺口 / 存量隐患                         | 现状定位                                                                                                                                                                       | 影响                                                              |
| :-- | :-------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------- |
| G1  | **缺少非破坏性预发布浏览器验收闭环**              | `playwright.config.ts` 的 `globalSetup` 无条件运行 `tests/e2e/reset.ts`：清空全部业务表、`rmSync` 删除整个 `STORAGE_ROOT` 并强制重置创始人密码                                                          | 只能用于一次性测试库，**完全不能**直接对保留个人数据的实机或线上实例运行浏览器验收                     |
| G2  | **缺少版本化数据库备份与一键回滚工具**             | `apps/server/src/cli.ts` 仅有 `install` / `admin:password` / `doctor` / `migrate`；Windows 开发机无原生 `pg_dump`（仅 Docker `pg-dev` 容器内提供），Linux 生产机为原生 `pg_dump`                   | 验收前依赖手工命令备份，缺少统一归档校验（`pg_restore --list`）、SHA256 清单、自动轮转与一键回滚门禁 |
| G3  | **既有冒烟脚本存在数据残留与默认地址偏差**           | `apps/server/tests/feature-smoke.ts` 与 `live-smoke.ts` 默认 `BASE` 为 `3100`（与 `scripts/lib/smoke.ts` 的 `3000` 不一致），且未清理创建的根目录、归档/解压节点、永久分享与 WebDAV 凭据；`live-smoke.ts` 硬编码用户名 | 跑完冒烟会在网盘与凭据列表中残留测试垃圾数据，违背文档中的自清理说明                              |
| G4  | **缺少一键串联的预发布验收编排器**               | 开发期的 `verify`、数据库备份、在线健康检查、非破坏性浏览器验收、报告留档彼此割裂                                                                                                                              | 每次发版需人工拼接多条命令，容易漏做前置备份或漏测新模块（如 AI / MCP 入口）                     |
| G5  | **缺少与 `dsh` 自动电脑操作（CUA）的标准化协作协议** | 本机 `dsh 0.3.0-rc.4` Desktop 集成 `@deepseek-ai/dsh-cua-windows` 与 `chrome-devtools-mcp`，但无结构化任务单、沙箱目录约定与操作边界                                                                 | 直接用 CUA 裸测容易与 Playwright 重复劳动、污染已有目录或误触高危设置                     |
| G6  | **本地测试栈配置基线告警**                   | `bun run doctor` 实测本机 `redis-dev` 的 `maxmemory-policy` 为 `allkeys-lru`（非推荐的 `noeviction`）                                                                                  | 内存受限时 BullMQ 队列、上传/执行锁与 WebDAV 锁存在被淘汰风险                         |
| G7 | **已解决，开发库状态耦合与旧产物依赖** | 本地 Vitest 自动创建并迁移独立测试库，索引断言按节点限定范围，全空间重建在事务内回滚。缩略图按需加载 sharp。 | 普通单测不依赖已有构建产物。构建成功后单独实测 Worker 的 PDF 与 DOCX 索引。 |

本地默认使用同实例的 `<库名>_test`。`TEST_DATABASE_URL` 可指定已迁移的专用库，CI 复用其临时库。个人实例请勿设置 `CLOUDSTORAGE_TEST_USE_PRIMARY_DB=1`，该开关会让测试写入应用库。`bun run test:worker-dist` 会在真实 Node 子进程中阻止加载 sharp 并执行文档索引。详见 [Vitest 隔离库与构建产物验证](../TESTING.md#vitest-隔离库与构建产物验证)。

---

## 二、无独立 Staging 下的架构取舍与 dsh 探索性 UI 验收评估

### 2.1 为什么个人使用采用「单实例 + 强制数据库备份」替代独立 Staging

对于单人自用、原件均留存本地电脑且无私密文件的私人网盘，常驻维护一套独立 Staging（双 PostgreSQL + 双 Redis + 双存储目录 + 双反向代理与域名/端口）会带来持续的配置漂移与运维税。更优的个人工程方案是 **Backup-Protected Acceptance（备份兜底的非破坏性单实例验收）**：

1. **前置强制快照**：每次预发布验收开始前，自动调用 `bun run db:backup` 生成自定义格式 `.dump` + `.dump.json` 清单，并立即用 `pg_restore --list` 验证归档可读；
2. **前缀沙箱隔离**：自动化验收与 `dsh` 探索测试的所有写操作严格限定在专属目录（`__acceptance_<runId>` / `__dsh_ui_explore_<runId>`）与临时命名凭据内，绝不触碰原有文件夹与全局设置；
3. **精准自清理 + 随时可回滚**：自动化用例在 `finally` / `afterAll` 中按精确 ID 清理本次创建的数据与凭据（绝不调用“清空全部回收站”）；若探索测试出现异常状态，一条 `bun run db:restore -- --latest --yes` 即可回到验收前基线。

### 2.2 dsh 自动电脑操作（CUA）能力核查与最佳配合模式

结合本机 `dsh 0.3.0-rc.4` 的实际运行结构核查：

- `dsh` 的 Windows 自动电脑操作能力（`@deepseek-ai/dsh-cua-windows`）与 `chrome-devtools-mcp` 运行在 Electron 管理的 **`desktop` profile** 中（CLI 下 `dsh --profile desktop` 由桌面客户端独占，无法无头直接拉起 CUA；无头模式 `dsh --profile headless` 仅含终端工具链，不含桌面 CUA）。
- 因此，**不应**把 `dsh` CUA 当作 CI 确定性回归脚本替代 Playwright，而应作为**预发布验收的最后一公里（探索性 UI & 真实桌面交互验收）**，由 `bun run acceptance` 自动生成结构化探索任务单后交由 **dsh Desktop** 执行。

#### 确定性自动化 vs dsh 双引擎分工矩阵

| 验收层次                             | 执行工具                                                                          | 最佳负责范围                                                                                                                                                                                                                                                                                         | 特点                                                        |
| :----------------------------------- | :-------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------- |
| **L1：静态与领域门禁**               | `bun run verify` + CI `e2e-evidence`                                              | 类型、Biome 规范、领域单测、属性测试、12 段隔离库全栈回归、构建与供应链安全                                                                                                                                                                                                                          | 高频、确定性、合并前拦截逻辑缺陷                            |
| **L2：预发布实机确定性验收**         | `bun run acceptance`（强制 `db:backup` + 独立 `playwright.acceptance.config.ts`） | 针对真实运行实例（本地或生产地址）执行非破坏性全主链路闭环：健康、登录持久、建目录/上传/下载/预览、收藏搜索、回收站恢复、无痕分享访问与撤销、WebDAV `PROPFIND`、MCP 沙箱凭据签发与撤销、全部设置/管理路由无白屏与零控制台/5xx 报错                                                                   | 1–2 分钟内 100% 可复现，自动清理零残留，失败留 Trace 与截图 |
| **L3：dsh 探索性 UI 与桌面交互验收** | **dsh Desktop**：`chrome-devtools-mcp` + `@deepseek-ai/dsh-cua-windows`           | 专攻自动化脚本难测或覆盖不到的真实体验：① 从 Windows 资源管理器拖拽本地文件/文件夹到上传区；② 系统原生文件选择器与下载后本地校验；③ 暗黑/浅色主题、窄屏/宽屏缩放与布局溢出；④ 右键菜单滚动跟随、弹窗焦点与 Esc 行为；⑤ 长文件名省略、悬浮提示、快速连点防抖；⑥ AI 问答抽屉与 MCP/WebDAV 面板交互体感 | 人类视角 + 视觉判断 + 控制台/网络联动排查                   |

#### dsh 探索性验收 5 条安全红线

1. **先备份再探索**：必须基于 `bun run acceptance` 已落盘且校验通过的数据库备份启动；
2. **单沙箱目录写入**：所有新建、上传、拖拽、重命名、分享、删除均限定在任务单指定的 `__dsh_ui_explore_<runId>` 目录内；
3. **禁止全局高危操作**：禁止修改账号密码、禁止删除非沙箱目录、禁止点击“清空回收站”、禁止修改或删除存储连接/SMTP/管理员账号；
4. **凭据不落盘到仓库**：通过本地已登录浏览器会话或未被 Git 跟踪的 `.env.acceptance.local` 注入，绝不写入仓库文件或提交历史；
5. **结构化缺陷回报**：统一按 `P0–P3` 级别记录复现步骤、截图路径、DevTools 控制台/网络报错与期望行为，发现问题先修复并补充确定性回归测试，再放行发布。

---

## 三、正式自动化测试与预发布验收流程（SOP）

### 3.1 阶段总览

```text
[阶段 1：开发与 PR 门禁]
  bun run verify  +  GitHub PR `verify` / `e2e-evidence`（12 段隔离库 E2E）
        │
        ▼
[阶段 2：预发布一键自动化验收（个人单实例，无需独立 Staging）]
  1. 准备本地忽略凭据文件 `.env.acceptance.local`（参考 `.env.acceptance.example`）
  2. 执行 `bun run acceptance`（发版前可加 `--with-verify`）
     ├─ 环境与目标 `/api/health` 预检
     ├─ 自动 `bun run db:backup -- --label pre-acceptance`（自动识别原生 pg_dump 或 Docker pg-dev，并校验归档）
     ├─ 运行非破坏性 Playwright 预发布浏览器验收（专属 `__acceptance_<runId>` 沙箱 + 必定自清理）
     └─ 生成验收报告 `test-results/acceptance/<runId>/report.md` 与 `dsh-exploratory-brief.md`
        │
        ▼
[阶段 3：dsh Desktop 探索性 UI 验收（重大 UI / 新功能发版前）]
  将 `dsh-exploratory-brief.md` 粘贴至 dsh Desktop，结合 Chrome DevTools MCP 与 Windows 自动电脑操作完成 6 项桌面与视觉体感验收
        │
        ▼
[阶段 4：发布上线与异常回滚]
  ├─ 验收通过：按 docs/deployment.md 升级构建并重启 PM2；发布后可对目标地址再跑一次 `bun run acceptance -- --target <线上地址> --skip-backup`（或连库备份）确认线上主链路绿灯
  └─ 验收/上线异常：立即执行 `bun run db:restore -- --latest --yes` 恢复验收前数据库快照
```

### 3.2 常用命令速查

```bash
# 1. 数据库备份与一键回滚（自动识别原生 pg_dump 或本机 Docker pg-dev）
bun run db:backup -- --label pre-release
bun run db:restore -- --latest --yes

# 2. 预发布验收前置只读检查（不写库、不改数据）
bun run acceptance -- --check-only

# 3. 正式一键预发布验收（备份 + 非破坏性浏览器全主链路 + 自清理 + 生成报告与 dsh 任务单）
bun run acceptance

# 4. 发版前全量门禁（包含静态/单测/构建 + 备份 + 非破坏性浏览器验收）
bun run acceptance -- --with-verify

# 5. 针对远程/指定实例验收（如 SSH 转发或生产域名）
bun run acceptance -- --target http://127.0.0.1:13001 --skip-backup

# 6. 单独生成 dsh Desktop 探索性 UI 验收任务单
bun run acceptance:dsh-brief
```

### 3.3 凭据配置安全规范

- 在仓库根目录复制 `.env.acceptance.example` 为 `.env.acceptance.local`（已被 `.gitignore` 的 `.env*.local` 规则忽略，绝不会进入 Git 提交或触发 `gitleaks` 告警），填入 `ACCEPTANCE_WEB_URL`、`ACCEPTANCE_USERNAME`、`ACCEPTANCE_PASSWORD`。
- 如通过环境变量临时传入（PowerShell 示例）：

```powershell
$env:ACCEPTANCE_USERNAME = 'endmyworld'
$env:ACCEPTANCE_PASSWORD = '<你的密码>'
bun run acceptance
```

### 3.4 已知运维整改项（建议同步执行）

- 将本机测试栈 `redis-dev` 的淘汰策略调整为 `noeviction`（消除 `bun run doctor` 告警，详见 [部署指南 §Redis 内存策略](./deployment.md#redis-内存策略)）：

```bash
docker exec redis-dev redis-cli CONFIG SET maxmemory-policy noeviction
```

---

## 四、三方仲裁加固与验收收口记录

整套自动化测试与个人预发布验收体系落地后，经过了三轮独立交叉评审（初评 → `gpt-6.3-astra` 二审逐行核对 → `Gemini Neon (High)` 三方仲裁）并完成了全量加固：

1. **P1 高危数据与生产兼容问题已全部根治**：
   - **`acceptance --with-verify` 备份前写主库防护**：预检同时校验根 `.env` 与进程环境（任一存在 `CLOUDSTORAGE_TEST_USE_PRIMARY_DB=1` 或 `TEST_DATABASE_URL` 指向主库即阻断），向 `verify` 子进程显式注入 `CLOUDSTORAGE_TEST_USE_PRIMARY_DB=0` 与 `CI=false`，不影响普通 CI 契约。
   - **`db:restore --latest` 错库回滚防护**：按当前实例清单（`schemaVersion/database/host/port/basename`，不锁 `driver`）过滤归档；目录内存在更新的异库/无清单 `.dump` 歧义时拒绝自动选择并引导 `--file`；`checkArchive()` 回显来源库摘要。
   - **生产 Nginx 模式下 `--with-smoke` WebDAV 400 根治**：`feature-smoke.ts` / `live-smoke.ts` 支持 `WEBDAV_BASE_URL` 契约；编排器同源模式传 `${config.web}/webdav`，独立 API 模式传 `${config.api}/webdav`，覆盖全部 4 种部署形态且不放宽后端校验。
2. **P2 可观测性、真消费校验与架构解耦全部完成**：
   - 浏览器验收新增同源 `/api/data/nodes/:id/thumbnail` 有界轮询，验证后台 Worker 真实生成非空 `image/webp`；
   - `db:backup`/`db:restore` 补齐脱敏限长 `stderr` 透传、恢复超时与 `PGOPTIONS`（含原生与 Docker 双驱动）；
   - 浏览器同源断言补全全部异源后端路径拦截、按用例隔离错误数组、编排器透传统一 `ACCEPTANCE_RUN_ID` 并在失败时保留脱敏清理清单；
   - 冒烟脚本精确校验分享未解锁 HTTP `403`、修正临时管理员清理注册时机并增强 `rpc()` 脱敏错误摘要；
   - 解除 `scripts/` 对 `tests/acceptance/env.ts` 的反向依赖（抽离 `scripts/lib/acceptance-env.ts`），解耦 `scripts/lib/tool-options.ts` 并拆分 `scripts/lib/db-backup.ts` 内部子进程职责。
3. **最终验证基线**：全仓 `bun run verify` **7/7 全绿通过**（含 Biome 493 文件零报错、7 包类型检查、Vitest 独立 `_test` 隔离库全量单测、6 包生产构建、`test:worker-dist` 构建产物验证与 `docs:links` 全通）。
