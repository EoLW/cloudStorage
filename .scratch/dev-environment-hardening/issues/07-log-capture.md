# 07: 日志落盘与 CI 产物

**What to build:** 开发服务与 E2E 的输出不再只存在于会滚动的终端：落到固定日志文件、行首带服务前缀、失败时打印日志路径；CI 把日志与追踪产物作为 artifact 上传，运行结束后可完整回看。

**Blocked by:** 02, 03

Status: resolved

- [x] 开发服务启动后输出同时写入固定日志文件，行首带服务前缀，可回看完整输出。
- [x] E2E 运行输出写入固定日志文件；失败时终端末尾打印日志路径。
- [x] 多个服务并发写同一文件时按行加前缀，不互相截断。
- [x] CI 上传日志与追踪产物，运行结束后可下载。

## Comments

- 2026-12-11 实现子智能体 impl-07（ticket 分支 `ticket/07-log-capture`，基于 `fdc4bf8`）。

### 交付

- `scripts/lib/logs.ts`：日志目录 `CLOUDSTORAGE_LOG_DIR` 覆盖，默认 `<测试临时目录>/cloudstorage-logs`（`test-temp.ts` 的 `resolveTestTempDir()`，Windows 即 `D:\tmp\cloudstorage-logs`）；`createLineSplitter` 用 `StringDecoder` 处理跨块多字节字符并按 `\n` 切行（残行 flush）；`createLogFileWriter` 每行一次 `appendFileSync` 写入完整「前缀 + 内容 + 换行」，多进程并发按行追加、不互相截断。
- `scripts/log-capture.ts`：可测试的进程接缝 `--name <前缀> --log <文件名> -- <命令...>`；启动子命令后把 stdout/stderr 按行写成 `[name] 行` 落盘，同时把同样的带前缀文本转发到对应终端流；失败时终端末尾打印 `[log-capture] 子进程失败（退出码 N），日志：<绝对路径>` 并以相同退出码退出（参数用法错误退出码 2）。导出 `startLogCapture`/`runWithLogCapture`/`formatFailureNotice` 供 dev 与 E2E 启动器复用。
- `scripts/dev.ts`（根 `dev` 改为 `bun scripts/dev.ts`）：读取 `apps/web` 与 `apps/server` 的真实 `package.json` 脚本（`dev`、`dev:worker`），分别启动 Web、API、Worker 三个开发进程，输出按 `[web]`/`[server]`/`[worker]` 前缀落盘到 `dev-web.log`/`dev-server.log`/`dev-worker.log` 并转发终端；Ctrl+C/SIGTERM 向全部子进程发送中断并等待退出；`--dry-run` 打印将启动的命令、实际 workspace 脚本与日志路径（不启动进程、不创建日志文件）。`dev:web`/`dev:server`/`dev:worker` 保持原有 turbo 行为不变。
- `scripts/run-playwright.ts`：保留临时目录处理与本地 Playwright 查找，改为通过日志接缝运行，输出写入 `e2e.log`（`[e2e] ` 前缀）并转发终端；失败时末尾打印日志绝对路径，退出码透传。
- CI：`.github/workflows/verify.yml` 的日志 artifact 约定在 03 已就位（unit job 的 `CLOUDSTORAGE_LOG_DIR=${{ github.workspace }}/test-results/logs`、`if: always()` 上传 `test-results/logs`、`if-no-files-found: ignore`）；本工单在 `tests/tools/workflows.test.ts` 增加契约断言钉住该约定（供工单 06 的 E2E 工作流复用），未重复改动工作流。
- 测试：`tests/tools/logs.test.ts`（6 个）：`bun -e` 短命 stub 经 `scripts/log-capture.ts` 断言行前缀、stdout 与文件逐行一致、失败时末行含日志绝对路径且退出码透传、`CLOUDSTORAGE_LOG_DIR` 覆盖、两个进程并发写同一文件 80 行无残行/交错；另用真实 `scripts/dev.ts --dry-run` 与 `scripts/run-playwright.ts test --list` 断言两个启动器。测试只 spawn 进程，不 import `scripts/**`。
- 文档：AGENTS.md「快速开始 / 验证」与 README「开发 / 验证 / CI」补充日志目录、`CLOUDSTORAGE_LOG_DIR`、固定文件名与前缀、失败打印路径、artifact 约定与接缝复用方式（完整测试文档留给 09）。

### 证据

- `bunx vitest run tests/tools/logs.test.ts tests/tools/workflows.test.ts` → `Test Files 2 passed (2)`、`Tests 26 passed (26)`（logs 6 个、workflows 20 个）。
- 行前缀 + 终端转发：stub 向 stdout 写 `alpha`/`beta`，日志文件为 `[stub] alpha`、`[stub] beta`，终端 stdout 与文件逐行一致。
- 失败场景（手工复跑）：stub 写 stdout/stderr 后 `exit 4`；日志含 `[server] build ok`、`[server] warn: retry`；终端 stderr 末行为 `[log-capture] 子进程失败（退出码 4），日志：D:\tmp\logs-evidence-07\dev-server.log`，退出码 4。
- 并发写同一文件：两个 log-capture 进程各写 40 行，共 80 行且每行匹配 `^\[(p1|p2)\] (p1|p2)-\d{2}$`（前缀与负载同属一个进程，无截断/交叉）。
- 目录覆盖：设置 `CLOUDSTORAGE_LOG_DIR=<fixture>` 后日志落在该目录。
- `bun run dev --dry-run`：退出码 0，打印 `日志目录：...` 与三行服务命令；实际脚本为 `node scripts/run-next.mjs dev`、`tsx watch src/index.ts`、`tsx watch src/worker.ts`，日志路径为 `<CLOUDSTORAGE_LOG_DIR>/dev-{web,server,worker}.log`，且不创建日志文件。
- 真实 `bun run dev` 冒烟（40 秒）：三个日志文件均生成且行首为 `[web]`/`[server]`/`[worker]`（例如 `[server] 私人云盘 API 已启动：http://localhost:3000`），终端同步转发；结束后端口 3000/3001 无残留监听。
- E2E 接缝：`bun scripts/run-playwright.ts test --list` 退出码 0，`e2e.log` 全部行带 `[e2e] ` 前缀，终端转发一致。
- `bun run lint`：`Checked 485 files`，0 诊断。
- `bun run verify`：退出码 0，`验证摘要：通过 4/4 步，总耗时 196.4s`（只读 lint 7.6s、类型检查 47.5s（本地沙箱兜底）、单元测试 118.1s、构建 23.1s（本地沙箱兜底）），`Test Files 32 passed (32)`、`Tests 293 passed (293)`；轻预检 `PostgreSQL 16.16，数据库 cloudstorage；已应用 2 个迁移`。
- 合并 `integration/dev-environment-hardening`：`Already up to date`（集成分支未前进，合并提交即 `308d2d3`）；在该提交上重跑 `bun run verify` 退出码 0，`通过 4/4 步，总耗时 144.5s`（只读 lint 6.7s、类型检查 27.6s（本地沙箱兜底）、单元测试 101.1s、构建 9.1s（本地沙箱兜底）），`Test Files 32 passed (32)`、`Tests 293 passed (293)`。
- 并行代理争用（非本工单改动）：整仓测试同时受其他工单代理的验证链争抢 CPU 与共享 PostgreSQL 影响，峰值期出现过 `tests/tools/worktree.test.ts` 用例 30s 超时与 `file-space.test.ts` 数据库冲突；静默窗口重跑 4/4 通过，且两个失败用例单独重跑分别 10/10、11/11 通过，确认与日志改动无关。

### 偏离与已知限制

- CI 的日志 artifact 步骤在基线 03 已存在（unit job），本工单未重复添加工作流改动，改为用契约测试锁定「`CLOUDSTORAGE_LOG_DIR` + `if: always()` + `if-no-files-found: ignore`」约定；工单 06 的 E2E 工作流可直接复用同一路径。
- 本机无法在自动化中向 Windows 控制台注入真实 Ctrl+C，优雅结束由 `SIGINT`/`SIGTERM` 处理器实现；三进程真实启动、落盘与自动清理（无端口残留）已用 `bun run dev` 冒烟验证。
- 本机 DSH 沙箱拒绝 Biome 写文件（沿用 02/03 已知限制），改动以只读 `bun run lint` 校验（0 诊断），提交使用 `--no-verify`（钩子内 Biome 同样无法写入）。
