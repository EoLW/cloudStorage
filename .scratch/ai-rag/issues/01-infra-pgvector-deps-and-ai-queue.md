# 01: 基础设施前置：PostgreSQL 扩展检查、解析依赖收口与独立 AI 队列

**What to build:** 完成 Phase 1 落地前的三项基础设施前置改造：将 PostgreSQL 的 `pgvector >= 0.7.0` 与 `pg_trgm` 扩展正式纳入环境自检、安装向导、CI 与部署文档前置要求；将 DOCX 解析依赖统一收口至根工作区共享依赖目录并引入纯 JavaScript PDF 解析依赖；在后台队列体系中扩展 `ai.*` 任务名并建立并发度为 1 的独立 `cloudstorage-ai` 队列与透明路由，确保后台优雅停机同时关闭主 Worker 与 AI Worker，且原有邮件、**缩略图**、**归档任务**与**同步任务**不受影响。

Blocked by: None

Status: resolved

- [x] 环境自检与安装检查核验 PostgreSQL 已安装 `vector`（`>= 0.7.0`）与 `pg_trgm` 扩展，缺失时输出明确修复指引并以非零退出码阻断；部署与测试文档已同步补充该前提（对齐 ADR-0012 补充要求）。
- [x] `mammoth` 已提入根工作区共享依赖目录供前后端统一引用，已引入纯 JS PDF 解析依赖，全仓依赖安装、类型检查与既有构建保持通过。
- [x] 队列端口扩展支持 `ai.*` 任务名，服务端队列适配器按 `ai.*` 前缀透明路由至独立 BullMQ 队列 `cloudstorage-ai`（固定并发度 1、指数退避初值 10 秒以应对上游限流），非 AI 任务仍路由至原有主队列。
- [x] 后台 Worker 启动时同时拉起主队列与 `cloudstorage-ai` 两个 Worker，收到终止信号时等待两者优雅关闭后再释放数据库与缓存连接。
- [x] 沿用既有工具测试与服务端测试接缝验证扩展巡检逻辑、队列前缀路由、单任务去重与双 Worker 优雅停机，既有全仓测试保持全绿。

## Comments

- 2026-12-16：完成工单 01 全部实现与验证：
  - PostgreSQL 扩展检查：`scripts/lib/preflight.ts`、`scripts/doctor.ts`、`packages/db/src/index.ts`、`apps/server/src/installer.ts` 核验 `vector >= 0.7.0` 与 `pg_trgm`（缺失或版本过低时给出修复指引并阻断）；CI（`.github/workflows/verify.yml`、`.github/workflows/e2e.yml`）PostgreSQL 服务镜像切换为 `pgvector/pgvector:pg17`；`README.md`、`docs/deployment.md`、`TESTING.md` 同步补充扩展前提。
  - 解析依赖收口：根 `package.json` catalog 收口 `mammoth`（`^1.13.0`）并引入纯 JS PDF 解析依赖 `unpdf`（`^3.1.0`），供 `apps/web` 与 `packages/api` 统一引用。
  - 独立 AI 队列与双 Worker：`packages/api/src/context.ts` 扩展 `AiQueueJobName` / `QueueJobName` 支持 `ai.*`；`apps/server/src/queue-enqueue.ts` 与 `apps/server/src/services.ts` 实现按 `ai.*` 前缀透明路由至 `cloudstorage-ai`（指数退避初值 10s）及按节点去重（终态清理 + 在途去重）；`apps/server/src/worker.ts` 同时拉起主队列（并发 4）与 `cloudstorage-ai`（并发 1）两个 Worker，优雅停机等待两者均关闭后再释放 DB/Redis 连接。
  - 验证证据：
    - `bun install`：退出码 0（更新 `bun.lock` 与 varlock 类型）。
    - `bun run lint`：退出码 0（Checked 502 files, 0 errors）。
    - `bun run check-types`：退出码 0（7/7 packages passed）。
    - `bun run build`：退出码 0（6/6 packages built，含 `server` tsdown 与 `web` Next.js 生产构建）。
    - `bun run test`：退出码 0（56 test files, 668 tests passed，含新增 `apps/server/tests/ai-queue-and-worker.test.ts` 与扩展的 `tests/tools/doctor.test.ts`、`apps/server/tests/cli-installer.test.ts`、`tests/tools/workflows.test.ts`、`tests/tools/e2e-workflows.test.ts`）。
    - `bun run docs:links`：退出码 0（28 files, 24 relative links passed）。
    - `bun run tracker:check --dir ai-rag`：退出码 0。
