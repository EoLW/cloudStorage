# 05: E2E 范围判定

**What to build:** 给出一组变更路径，就能得到确定结论「本次必须跑哪几段 E2E」或「不需要」；映射覆盖上传与数据面、认证与一次性验证码、分享、WebDAV、文件与回收站、后台任务、存储管理与测试基建；未匹配的应用/包源路径兜底全量；新增 E2E 段落会被完整性检查发现；结论出现在 PR 上供作者与评审者执行。

**Blocked by:** 02, 03

Status: resolved

- [x] 给出变更路径清单时，输出确定的「必须跑的 E2E 段落列表」或「不需要」。
- [x] 上传与数据面、认证、分享、WebDAV、文件、后台任务、存储管理、测试基建各自映射到正确段落。
- [x] 未匹配的应用/包源路径落入全量兜底；纯文档与议题变更不要求 E2E。
- [x] 每个 E2E 段落都在映射中有入口，新增段落遗漏会被测试发现。
- [x] PR 上出现该结论（摘要或检查结果），可直接据此安排执行。

## Comments

- 2026-12-11 实现子智能体 impl-05（ticket 分支 `ticket/05-e2e-scope`，基于集成分支 `fdc4bf8`；实现提交 `5b5f5a5`）。

### 交付

- `scripts/lib/e2e-scope-map.ts`：路径 → E2E 段落的唯一数据源。`E2E_SEGMENTS` 固定为 tests/e2e 的 10 个段落；13 条有序规则覆盖上传数据面与同源代理、上传核心与清理、认证与 OTP、分享与公开链接、WebDAV、管理员治理页、全局设置、存储适配器与审计、后台任务、文件/回收站/搜索/收藏、测试基建与配置、纯文档/议题；兜底为未命中规则时 `apps/**`、`packages/**` → 全部段落，其余 → 不需要。匹配用简单 glob（`**` 跨层、`*` 单层、`?` 单字符），路径统一规范化为 POSIX 仓库相对路径。
- `scripts/e2e-scope.ts`：`--base <ref>`（默认 `origin/main`，不存在回退 `main`；先 `git rev-parse --verify <ref>^{commit}` 校验，再 `git merge-base`，最后 `git diff --name-only --diff-filter=ACMR <merge-base>..HEAD`）、`--stdin`（逐行读路径）、`--json`（stdout 单行 `{ok,mode,segments,files,assignments}`）、`--github-output`（写 `needs_e2e`、`mode`、`segments`）、`--list`（映射表 JSON）；人工模式只输出一行结论。它是报告型命令：判定成功退出码 0，参数错误 2，基准引用/git 失败 1。
- `package.json` 新增 `e2e:scope`；`AGENTS.md`、`README.md` 各加一行用法（完整测试文档留给工单 09）。
- PR 可见性：`.github/workflows/verify.yml` 新增 PR 专属 job `e2e-scope`（`if: github.event_name == 'pull_request'`、`continue-on-error: true`、不进入聚合 job `verify` 的 `needs`）：完整历史 checkout + 固定 Bun 1.4.5，运行 `bun scripts/e2e-scope.ts --base origin/<base_ref> --github-output | tee -a "$GITHUB_STEP_SUMMARY"`，结论直接出现在 PR 摘要；判定失败不阻断合并。`tests/tools/workflows.test.ts` 契约测试同步更新（六个 job、e2e-scope 不参与聚合失败判定、写 step summary、fetch-depth: 0）。
- 测试：新增 `tests/tools/e2e-scope.test.ts`（32 个测试），`tests/tools/harness.ts` 的 `runTool` 增加 `input` 选项以覆盖 `--stdin` 类命令。

### 证据

- 映射分支实测（`bun scripts/e2e-scope.ts --stdin --json`，段落在输出中按固定顺序）：
  - 上传数据面 `apps/server/src/data-plane.ts` → `03-upload,08-domain-free-proxy,10-upload-recovery`；同源代理 `apps/web/src/proxy.ts` + `apps/web/src/app/api/[...path]/route.ts` → 同上；上传核心 `packages/api/src/uploads/finalize.ts`、`routers/uploads.ts`、前端 upload 组件 → `03-upload,10-upload-recovery`；上传清理 `packages/api/src/uploads/cleanup.ts` → `03-upload,05-archive,10-upload-recovery`。
  - 认证/OTP（`packages/auth/**`、`lib/otp.ts`、`schema/auth.ts`、`(auth)/**`）→ `01-auth,09-otp-flows`；分享（`routers/shares.ts`、`app/s/[token]`、shares 组件）→ `04-share`；WebDAV → `06-webdav`；文件/回收站/搜索/收藏 → `02-files`；后台任务（`worker.ts`、`routers/archives.ts`、archive-tasks UI）→ `05-archive`；存储与管理页 → `07-admin-storage`，其中管理员邀请/SMTP/资料页同时含 OTP 流程 → `07-admin-storage,09-otp-flows`。
  - 测试基建（tests/e2e/**、playwright.config.ts、run-playwright.ts、tsconfig、`.github/workflows/e2e*.yml`）→ 全部 10 段；纯文档/议题（`README.md`、`docs/**`、`.scratch/**`）→ 不需要；未匹配的 `packages/db/src/schema/drive.ts`、`apps/server/src/app.ts`、`packages/api/src/routers/index.ts` → 全部 10 段；未匹配的 `scripts/verify.ts`、`package.json` → 不需要。
- `--base`：在临时 git 仓库 fixture 上从 main 建 feature 分支（修改 `shares.ts`、新增 `webdav.ts`、删除 `README.md`）后 `--base main` 输出 `files=["apps/server/src/webdav.ts","packages/api/src/routers/shares.ts"]`、`segments=["04-share","06-webdav"]`（删除文件不计入）；缺省 base（无 origin/main）回退 main 结果相同；`--base does-not-exist` 退出码 1、JSON `ok=false` 且错误信息含引用名。
- `--github-output`：none → `needs_e2e=false` / `mode=none` / `segments=`；子集 → `needs_e2e=true` / `mode=subset` / `segments=01-auth 09-otp-flows`；全量 → `mode=all` 且 10 段按固定顺序；`--list` 暴露 10 段、13 条规则、3 条兜底。
- 工具测试：`bunx vitest run tests/tools/e2e-scope.test.ts tests/tools/workflows.test.ts` → 52 passed（32 + 20）。完整性测试实际枚举仓库树 219 个 `apps/**`、`packages/**` 源文件（.ts/.tsx/.css/.mjs/.js，排除 node_modules、.next、dist、.turbo），逐一断言「显式命中规则」或「兜底 all」，并断言 `--list.segments` 与 `tests/e2e/*.spec.ts` 实际段落完全一致、每个段落至少被一条规则覆盖。
- `bun run verify`（合并前，实现提交 `5b5f5a5`）：退出码 0，`验证摘要：通过 4/4 步，总耗时 151.1s`（只读 lint 7.7s；类型检查 32.6s（本地沙箱逐工作区兜底）；单元测试 101.7s，32 文件 319 测试全过，含新增 32 个；构建 9.1s（兜底））；`bun run lint` 检查 484 文件 0 诊断。
- 合并 `integration/dev-environment-hardening`（`10151ad`，含工单 04）时仅 `package.json` scripts 区冲突，手工并列保留 `tracker:check` 与 `e2e:scope`；合并后复跑 `bun run verify`：退出码 0，`验证摘要：通过 5/5 步，总耗时 146.9s`（lint 6.3s、类型检查 24.4s（兜底）、单元测试 103.9s（33 文件 337 测试）、构建 9.0s（兜底），含工单 04 新增的 `tracker:check` 步骤）。

### 偏离与已知限制

- 本机 DSH 沙箱拒绝 Biome 写文件（`os error 5`，与工单 02/03 同源），新增文件通过 Biome 的 stdin 模式格式化，最终由只读 `bun run lint`（0 诊断）确认；CI/正常环境不受影响。
- 映射粒度取舍：`packages/api/src/uploads/cleanup.ts` 同时命中上传与后台清理，映射 `03-upload,05-archive,10-upload-recovery`；存储连接管理页只映射 `07-admin-storage`（同步任务执行在 worker，故同步相关改动由 worker/05-archive 覆盖）；未映射的共享底座（`app.ts`、`services.ts`、`packages/db` 等）走全量兜底，宁可多跑。
- 单元测试期间若其他工作树并发跑同一套 Vitest（共享 PostgreSQL/Redis），会出现与本次改动无关的同步只读/超时抖动；本次合并后验证在无并发测试时重跑通过。
- 本机未在 GitHub 上实跑新增 job（仓库无推送权限）；job 契约由 `tests/tools/workflows.test.ts` 与 `.github/workflows` 静态解析保证。
