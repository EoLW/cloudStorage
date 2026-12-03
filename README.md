# 私人云盘（cloudstorage）

单租户、多管理员的私人云盘系统：所有管理员共享同一棵逻辑文件树，外部访问者只能通过带密码和有效期的只读分享链接查看内容。项目不使用 Docker，Web、API 与后台 Worker 作为独立 Node.js 进程运行。

## 技术栈

- **Web**：Next.js 16 App Router、React 19、HeroUI 3、Tailwind CSS 4、CSS Modules、Lucide
- **API**：Hono + oRPC + OpenAPI
- **认证**：Better Auth（用户名/邮箱登录，无公开注册）
- **数据库**：PostgreSQL + Drizzle ORM
- **缓存与队列**：Redis + BullMQ（邮件、缩略图、ZIP、同步、清理）
- **存储**：本地目录、S3 兼容、腾讯云 COS、阿里云 OSS
- **测试**：Vitest（领域规则）+ Playwright（真实浏览器 E2E）

## 功能

- 文件管理器：上传、拖拽、文件夹层级、复制/移动/重命名、回收站 30 天、收藏、最近使用、搜索
- 可恢复上传：逐文件进度、暂停/继续/停止、刷新恢复、多标签页租约、云直传签名分片
- 预览：图片、PDF、视频/音频 Range、文本、Markdown、DOCX、XLSX，失败回退下载
- 分享：文件或文件夹只读链接、可选密码、30 分钟/当天/7 天/30 天/自定义天数/永久、访问统计
- ZIP：后台压缩与解压、进度与取消、Zip Slip 与压缩炸弹防护、文件夹流式下载
- 存储连接：加密凭据、连接测试、唯一默认连接、单向同步与校验、同步期间写保护
- WebDAV Class 2：独立凭据、读写/复制/移动、Redis 锁、ETag 条件请求
- 治理：创始人邀请/删除管理员、转移创始人身份、SMTP、审计日志与 CSV 导出、配额

## 环境要求

- Bun 1.4.5、Node.js LTS
- PostgreSQL（默认数据库 `cloudstorage`）
- Redis

## 安装

```bash
# 安装依赖并生成环境类型
bun install

# 配置 apps/server/.env（DATABASE_URL、REDIS_URL、BETTER_AUTH_SECRET、STORAGE_ENCRYPTION_KEY 等）
# 检查环境
bun run setup -- doctor

# 应用迁移并创建默认本地连接与创始人管理员
bun run setup -- install

# 或在 Windows 使用 .\cli.ps1 install
```

安装是幂等的：已有管理员、连接和密钥不会被覆盖。首次安装创建：

- 用户名 `endmyworld`
- 初始密码 `12345678`
- 邮箱 `cyx.emw@qq.com`
- 首次登录强制修改密码

重置任意管理员密码（同时撤销其会话）：

```bash
bun run setup -- admin:password <username>
```

## 开发

```bash
bun run dev          # Web :3001 + API :3000
bun run dev:worker   # BullMQ Worker（上传后处理、ZIP、邮件、缩略图、同步、清理）
```

Web 页面位于 http://localhost:3001，API 与 OpenAPI 页面位于 http://localhost:3000/api-reference，健康检查为 http://localhost:3000/health。

## 验证

```bash
bun run check-types  # 全仓类型检查
bun run test         # Vitest 领域规则测试
bun run test:e2e     # Playwright 浏览器 E2E（需先启动 Web/API/Worker）
bun run build        # 构建全部工作区
bun run check        # Biome 格式化与修复
```

E2E 会重置测试数据库中的文件空间与创始人密码（`E2eReset12345`），并自动完成首登改密流程，请勿对生产数据库运行。

## 目录结构

```
cloudstorage/
├── apps/
│   ├── web/        # Next.js 管理中心与公开分享页
│   └── server/     # Hono API、数据面、WebDAV、Worker、CLI
├── packages/
│   ├── api/        # oRPC 路由与领域规则
│   ├── auth/       # Better Auth 配置
│   ├── db/         # Drizzle schema 与迁移
│   ├── storage/    # 存储适配器、加密、哈希与对象键
│   └── ui/         # 主题、设计令牌与共享样式
├── tests/e2e/      # Playwright 场景
└── storage/        # 本地存储根目录（git 忽略）
```

## 说明

- 认证与控制面全部经 oRPC；文件字节、Range 流、分享下载与 WebDAV 走独立 Hono 数据面。
- 分享令牌只保存哈希；密码单独哈希；访客解锁会话 30 分钟。
- 云存储只操作连接配置的基础路径，删除连接不会删除云端对象。
- 首次同步未完成时文件空间只读，完成或取消后解除。
- 单机部署，不含 Docker 与多节点高可用。
