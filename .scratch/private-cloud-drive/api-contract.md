# 实现契约（前后端共享）

本文件是 27 个工单的前后端实现契约。后端必须严格提供以下 oRPC procedure 名称与字段；前端按此调用。若实现需要新增字段，可以扩展，但不能重命名或删除这里列出的名称。

## 通用约定

- 所有控制面 oRPC 位于 `http://localhost:3000/rpc`，前端通过 `@/utils/orpc` 的 `client` 调用。
- 认证 Cookie 由 oRPC 适配层设置/清除，前端 fetch 必须 `credentials: "include"`。
- 所有需要登录的 procedure 使用 `protectedProcedure`，未登录返回 `UNAUTHORIZED`。
- 创始人专属 procedure 在服务端校验 `role === "founder"`。
- 错误使用 `ORPCError`，错误消息为简体中文；权限不足用 `FORBIDDEN`，不存在用 `NOT_FOUND`，冲突用 `CONFLICT`，参数错误用 `BAD_REQUEST`。
- 时间字段均为 ISO 字符串（`Date.toISOString()`）。
- 文件公开响应不得包含物理对象键、连接密钥、管理员邮箱（分享页）、内部路径。

## 共享响应类型

```ts
type AdminUser = {
	id: string;
	name: string;
	username: string;
	email: string;
	emailVerified: boolean;
	role: "founder" | "admin";
	mustChangePassword: boolean;
	disabled: boolean;
	createdAt: string;
};
type FileNode = {
	id: string;
	parentId: string | null;
	name: string;
	type: "file" | "folder";
	size: number;
	mimeType: string | null;
	extension: string | null;
	checksum: string | null;
	createdAt: string;
	updatedAt: string;
	createdByName: string | null;
	updatedByName: string | null;
	isFavorite: boolean;
	childCount?: number;
	storageConnectionName?: string | null;
};
type Crumb = { id: string | null; name: string };
type Paginated<T> = { items: T[]; total: number; nextCursor?: string | null };
type UploadTask = {
	id: string;
	parentId: string | null;
	name: string;
	relativePath: string | null;
	size: number;
	uploadedBytes: number;
	status:
		| "queued"
		| "uploading"
		| "paused"
		| "resuming"
		| "processing"
		| "completed"
		| "failed"
		| "cancelled";
	error: string | null;
	mimeType: string | null;
	connectionId: string;
	connectionType: "local" | "s3" | "cos" | "oss";
	mode: "local" | "cloud";
	chunkSize: number;
	createdAt: string;
	updatedAt: string;
};
type ShareInfo = {
	id: string;
	nodeId: string;
	nodeName: string;
	nodeType: "file" | "folder";
	displayName: string | null;
	hasPassword: boolean;
	expiresAt: string | null;
	expired: boolean;
	revokedAt: string | null;
	accessCount: number;
	downloadCount: number;
	lastAccessedAt: string | null;
	createdAt: string;
};
type StorageConnectionInfo = {
	id: string;
	name: string;
	type: "local" | "s3" | "cos" | "oss";
	isDefault: boolean;
	basePath: string;
	bucket: string | null;
	region: string | null;
	endpoint: string | null;
	forcePathStyle: boolean;
	accessKeyMasked: string | null;
	hasSecret: boolean;
	quotaBytes: number | null;
	enabled: boolean;
	createdAt: string;
};
type SyncTaskInfo = {
	id: string;
	sourceConnectionId: string;
	targetConnectionId: string;
	status:
		| "queued"
		| "running"
		| "paused"
		| "completed"
		| "failed"
		| "cancelled";
	total: number;
	completed: number;
	failed: number;
	conflicts: number;
	progress: number;
	error: string | null;
	createdAt: string;
	updatedAt: string;
};
type ArchiveTaskInfo = {
	id: string;
	type: "zip" | "extract";
	status: "queued" | "running" | "completed" | "failed" | "cancelled";
	progress: number;
	name: string;
	resultNodeId: string | null;
	error: string | null;
	createdAt: string;
	updatedAt: string;
};
type AuditLogInfo = {
	id: string;
	actorId: string | null;
	actorName: string | null;
	action: string;
	resourceType: string | null;
	resourceId: string | null;
	metadata: Record<string, unknown> | null;
	ip: string | null;
	createdAt: string;
};
type AppSettings = {
	smtp: {
		host: string;
		port: number;
		secure: boolean;
		user: string;
		fromEmail: string;
		fromName: string;
		configured: boolean;
	};
	quota: {
		systemQuotaBytes: number | null;
		maxFileSizeBytes: number | null;
		maxConcurrentUploads: number;
		maxConcurrentChunks: number;
	};
	auditRetentionDays: number;
	syncReadOnly: boolean;
};
```

## oRPC 路由

### auth

- `auth.login({ identifier: string; password: string }) => { user: AdminUser; mustChangePassword: boolean }`
  - identifier 含 `@` 时按邮箱，否则按用户名；两者都必须已安装管理员。
  - 默认密码首登强制改密：返回 mustChangePassword，前端跳 `/change-password`。
  - 登录失败限流：同账户+IP 15 分钟 5 次，递增冷却，消息不泄露账户是否存在。
- `auth.logout() => { ok: true }`
- `auth.session() => { user: AdminUser; mustChangePassword: boolean } | null`
- `auth.changePassword({ currentPassword: string; newPassword: string }) => { ok: true }`，撤销其他会话。
- `auth.updateProfile({ name?: string; username?: string; email?: string; currentPassword?: string }) => { ok: true; emailVerificationRequired?: boolean }`
  - 修改 username 或 email 必须提供当前密码；email 变更需向新邮箱发送验证链接。
- `auth.requestPasswordReset({ email: string }) => { ok: true }`，无论存在与否一致。
- `auth.resetPassword({ token: string; newPassword: string }) => { ok: true }`，30 分钟一次性，成功后撤销全部会话。
- `auth.verifyEmail({ token: string }) => { ok: true }`
- `auth.acceptInvite({ token: string; username: string; password: string; name?: string }) => { user: AdminUser }`

### admin（创始人专属）

- `admin.list() => { items: AdminUser[] }`
- `admin.invite({ email: string; name?: string }) => { inviteId: string; link?: string; temporaryPassword?: string }`
- `admin.revokeInvite({ inviteId: string }) => { ok: true }`
- `admin.listInvites() => { items: { id: string; email: string; createdAt: string; expiresAt: string; acceptedAt: string | null }[] }`
- `admin.delete({ userId: string }) => { ok: true }`（不能删除创始人自己）
- `admin.transferFounder({ userId: string; password: string; confirm: true }) => { ok: true }`

### files

- `files.list({ parentId?: string | null; sort?: "name"|"size"|"createdAt"|"updatedAt"; direction?: "asc"|"desc"; type?: "all"|"file"|"folder"; view?: "list"|"grid"; cursor?: string; limit?: number }) => { items: FileNode[]; breadcrumb: Crumb[]; parent: FileNode | null; total: number }`
- `files.get({ id: string }) => { node: FileNode; placements: { id: string; connectionName: string; connectionType: string; size: number; checksum: string | null; status: string }[]; shareCount: number }`
- `files.createFolder({ parentId: string | null; name: string }) => { node: FileNode }`
- `files.createTextFile({ parentId: string | null; name: string; content: string }) => { node: FileNode }`
- `files.rename({ id: string; name: string }) => { node: FileNode }`
- `files.move({ ids: string[]; targetId: string | null }) => { moved: number }`
- `files.copy({ ids: string[]; targetId: string | null }) => { copied: number }`
- `files.delete({ ids: string[] }) => { deleted: number }`（软删除到回收站）
- `files.downloadUrl({ ids: string[] }) => { url: string }`（单个文件返回 `/data/nodes/:id/download`，文件夹返回 `/data/folders/:id/zip`）
- `files.touch({ id: string }) => { ok: true }`（最近使用）

### trash

- `trash.list({ query?: string; sort?: "name"|"deletedAt"|"size"; direction?: "asc"|"desc" }) => { items: (FileNode & { deletedAt: string; originalParentId: string | null })[] }`
- `trash.restore({ ids: string[]; conflict?: "suffix"|"cancel" }) => { restored: string[]; failed: { id: string; reason: string }[] }`
- `trash.deleteForever({ ids: string[] }) => { deleted: number }`
- `trash.empty() => { deleted: number }`

### search / recent / favorites

- `search.query({ q: string; scope?: "all"|"trash"; type?: "all"|"file"|"folder"; sort?: "name"|"size"|"createdAt"|"updatedAt"; direction?: "asc"|"desc"; limit?: number }) => Paginated<FileNode>`
- `recent.list({ limit?: number }) => { items: FileNode[] }`
- `favorites.list() => { items: FileNode[] }`
- `favorites.toggle({ nodeId: string }) => { isFavorite: boolean }`

### uploads

- `uploads.create({ parentId: string | null; name: string; size: number; mimeType?: string; relativePath?: string; conflict?: "skip"|"overwrite"|"keepBoth" }) => { task?: UploadTask; mode?: "local"|"cloud"; chunkSize?: number; skipped?: boolean; conflict?: boolean; existingId?: string }`
  - 配额不足返回错误消息「存储空间不足」。
  - `conflict === "skip"` 时返回 `{ skipped: true }`。
  - 本地模式返回 `mode: "local"` 和 `chunkSize`（默认 4 MiB）。
  - 云模式返回 `mode: "cloud"`。
- `uploads.list() => { items: UploadTask[] }`（仅当前管理员未完成/暂停/失败任务）
- `uploads.get({ id }) => { task: UploadTask }`
- `uploads.pause({ id }) => { task: UploadTask }`
- `uploads.resume({ id }) => { task: UploadTask }`
- `uploads.cancel({ id }) => { ok: true }`
- `uploads.complete({ id }) => { node: FileNode }`（本地分片全部上传后调用）
- `uploads.lease({ id: string; action: "acquire"|"heartbeat"|"release" }) => { held: boolean; leaseId?: string; uploadedBytes: number }`
- `uploads.presign({ id: string; partNumbers: number[] }) => { uploadId: string; parts: { partNumber: number; url: string }[] }`
- `uploads.completeCloud({ id: string; parts: { partNumber: number; etag: string }[] }) => { node: FileNode }`

### shares

- `shares.create({ nodeId: string; password?: string | null; expiresIn: "30m"|"today"|"7d"|"30d"|"forever"|number; displayName?: string }) => { share: ShareInfo; token: string; url: string }`
- `shares.list() => { items: ShareInfo[] }`
- `shares.update({ id: string; expiresIn?: "30m"|"today"|"7d"|"30d"|"forever"|number; password?: string | null; displayName?: string | null }) => { share: ShareInfo }`（password 传 null 表示移除密码；传字符串表示重置）
- `shares.revoke({ id: string }) => { ok: true }`
- `publicShares.info({ token: string }) => { nodeType: "file"|"folder"; displayName: string; requiresPassword: boolean; unlocked: boolean; expiresAt: string | null; expired: boolean }`
- `publicShares.unlock({ token: string; password: string }) => { ok: true }`（设置 30 分钟访客 Cookie）
- `publicShares.list({ token: string; parentId?: string | null }) => { items: FileNode[]; breadcrumb: Crumb[]; root: FileNode }`
- `publicShares.downloadUrl({ token: string; nodeId: string }) => { url: string }`

### storage

- `storage.list() => { items: StorageConnectionInfo[]; usage: { usedBytes: number; quotaBytes: number | null } }`
- `storage.create(input: StorageConnectionInput) => { connection: StorageConnectionInfo }`
- `storage.update({ id: string } & Partial<StorageConnectionInput> & { secretAccessKey?: string }) => { connection: StorageConnectionInfo }`
- `storage.test(input: StorageConnectionInput) => { ok: boolean; read: boolean; write: boolean; delete: boolean; cors: boolean; message: string }`
- `storage.setDefault({ id: string; sync: boolean }) => { connection: StorageConnectionInfo; syncTask?: SyncTaskInfo }`
- `storage.delete({ id: string }) => { ok: true }`
- `storage.status() => { readOnly: boolean; syncTask: SyncTaskInfo | null }`
- `storage.sync.list() => { items: SyncTaskInfo[] }`
- `storage.sync.get({ id: string }) => { task: SyncTaskInfo; items: { nodeId: string; name: string; status: string; error: string | null }[] }`
- `storage.sync.start({ sourceConnectionId: string; targetConnectionId: string }) => { task: SyncTaskInfo }`
- `storage.sync.pause({ id: string }) => { task: SyncTaskInfo }`
- `storage.sync.resume({ id: string }) => { task: SyncTaskInfo }`
- `storage.sync.cancel({ id: string }) => { task: SyncTaskInfo }`
- `storage.sync.retryFailed({ id: string }) => { task: SyncTaskInfo }`

`StorageConnectionInput = { name; type: "local"|"s3"|"cos"|"oss"; basePath?; bucket?; region?; endpoint?; accessKeyId?; secretAccessKey?; forcePathStyle?: boolean; quotaBytes?: number|null; enabled?: boolean }`

### settings

- `settings.get() => AppSettings`
- `settings.updateSmtp({ host: string; port: number; secure: boolean; user: string; password?: string; fromEmail: string; fromName: string }) => { ok: true }`
- `settings.testSmtp({ to?: string }) => { ok: boolean; message: string }`
- `settings.updateQuota({ systemQuotaBytes?: number | null; maxFileSizeBytes?: number | null; maxConcurrentUploads?: number; maxConcurrentChunks?: number }) => { ok: true }`
- `settings.updateAuditRetention({ days: number }) => { ok: true }`
- `settings.health() => { web: boolean; database: boolean; redis: boolean; storage: boolean; queue: boolean }`

### webdav

- `webdav.listCredentials() => { items: { id: string; name: string; username: string; lastUsedAt: string | null; createdAt: string; revokedAt: string | null }[] }`
- `webdav.createCredential({ name: string }) => { credential: { id: string; name: string; username: string }; password: string }`
- `webdav.revokeCredential({ id: string }) => { ok: true }`

### audit（创始人专属）

- `audit.list({ actorId?: string; action?: string; resourceType?: string; from?: string; to?: string; limit?: number; cursor?: string }) => Paginated<AuditLogInfo>`
- `audit.actions() => { items: string[] }`
- `audit.exportCsv({ actorId?: string; action?: string; resourceType?: string; from?: string; to?: string }) => { csv: string }`

### archives

- `archives.create({ nodeIds: string[]; name?: string }) => { task: ArchiveTaskInfo }`（在第一个节点所在目录生成 zip）
- `archives.extract({ nodeId: string }) => { task: ArchiveTaskInfo }`（在当前目录新建文件夹解压）
- `archives.list() => { items: ArchiveTaskInfo[] }`
- `archives.cancel({ id: string }) => { ok: true }`
- `archives.retry({ id: string }) => { task: ArchiveTaskInfo }`

### health

- `health.healthCheck() => "OK"`（保留旧名称兼容）

## HTTP 数据面（apps/server）

认证方式：管理员 Cookie；分享访问使用分享访客 Cookie。

- `GET /health` → `{ status: "ok", database, redis, storage, queue }`
- `POST /data/uploads/:id/chunks?offset=<bytes>`：
  - 原始请求体为分片字节；`Content-Type: application/octet-stream`。
  - Header `x-chunk-checksum` 可选（sha256 hex）。
  - 返回 `{ uploadedBytes: number; completed: boolean }`。
  - 租约持有者才可写；幂等：offset < uploadedBytes 时直接返回当前进度；offset > uploadedBytes 返回 409。
- `GET /data/nodes/:id/content`：管理员预览/播放，支持 `Range`，按 MIME 返回 `Content-Type`、`Accept-Ranges`、`ETag`。
- `GET /data/nodes/:id/download`：管理员下载，`Content-Disposition: attachment; filename*=UTF-8''...`。
- `GET /data/nodes/:id/thumbnail`：管理员缩略图，返回 webp/jpeg；不存在返回 404。
- `GET /data/folders/:id/zip`：管理员打包下载文件夹（流式）。
- `GET /data/shares/:token`：分享元信息（无密码或已解锁）。
- `GET /data/shares/:token/nodes/:nodeId/content`：分享预览/播放，支持 Range。
- `GET /data/shares/:token/nodes/:nodeId/download`：分享下载。
- `GET /data/shares/:token/zip?nodeId=<id>`：分享文件夹 ZIP 流。
- `OPTIONS|PROPFIND|MKCOL|GET|HEAD|PUT|DELETE|COPY|MOVE|LOCK|UNLOCK /webdav/*`：WebDAV Class 2。
- 分享与数据面响应加入 `X-Robots-Tag: noindex, nofollow`。

## 数据库与领域规则（后端实现必须遵守）

- `user` 扩展字段：`username`（唯一）、`displayUsername`、`role`（founder/admin）、`mustChangePassword`、`disabled`。
- `storage_connections`、`drive_nodes`、`object_placements`、`upload_tasks`、`upload_parts`、`sync_tasks`、`sync_items`、`share_links`、`admin_favorites`、`admin_recent_items`、`webdav_credentials`、`audit_logs`、`app_settings`、`password_reset_tokens`、`email_verification_tokens`、`admin_invites`、`archive_tasks`。
- `drive_nodes` 同一父目录内 `lower(normalizeNfc(name))` 唯一（应用层校验 + 唯一索引）。`parentId` 为空表示根。
- 物理对象键：`<unix-ms>-<random>.<ext>`，只存 `object_placements.objectKey`。
- 删除：节点及其子树写入 `deletedAt` 和同一 `trashBatchId`，回收站 30 天。
- 覆盖：旧节点移入回收站，新对象写入成功后再切换。
- 分享令牌：`randomBytes(32).toString('base64url')`，DB 只存 `sha256(token)`；密码用 scrypt，访客会话存 Redis/签名 Cookie，30 分钟。
- 分享有效期：30m / 当天（Asia/Shanghai 23:59:59）/ 7d / 30d / forever。
- 本地存储根：仓库根 `storage/`；下载/预览经 Hono 流式代理。
- 云适配器：S3 使用 `@aws-sdk/client-s3`；COS/OSS 通过 S3 兼容 endpoint 复用；只操作 `basePath` 前缀。
- 首登必须改密：`mustChangePassword` 为 true 时，除 `auth.changePassword`/`auth.logout`/`auth.session` 外的受保护 procedure 返回 `FORBIDDEN`（前端跳转 `/change-password`）。
- 同步未完成时 `storage.status().readOnly === true`，所有写操作（上传、移动、复制、重命名、删除、WebDAV 写、ZIP）服务端拒绝。
- 审计动作使用稳定字符串：`auth.login`、`auth.login_failed`、`file.create_folder`、`file.upload`、`file.move`、`file.copy`、`file.rename`、`file.delete`、`file.restore`、`share.create`、`share.update`、`share.revoke`、`storage.create`、`storage.update`、`storage.delete`、`storage.set_default`、`sync.start`、`smtp.update`、`admin.invite`、`admin.delete`、`admin.transfer_founder`、`webdav.write`、`cli.password_reset`。
- 默认创始人：`endmyworld / 12345678 / cyx.emw@qq.com`（需求文档）。用户消息里的 pincman 是另一份演示要求，不作为种子默认值；安装命令支持交互修改。

## 前端路由

- `/login`、`/change-password`、`/forgot-password`、`/reset-password?token=`、`/verify-email?token=`、`/invite/[token]`
- `/files`（根）、`/files?folder=<id>`（用 query 保持简单；面包屑来自 API）
- `/recent`、`/favorites`、`/search?q=`、`/shares`、`/trash`、`/storage`
- `/settings/profile`（修改资料）、`/settings/webdav`
- `/admin/users`、`/admin/smtp`、`/admin/audit`
- `/s/[token]` 公开分享页
- 未登录访问管理页跳 `/login`；`mustChangePassword` 时跳 `/change-password`。

## 上传交互要求

- 全局上传面板挂在管理布局（跨路由不丢），可折叠；顶部有整体进度、暂停全部、继续全部、停止全部。
- 单文件行显示名称、相对路径、进度条、已传/总量、速度、剩余时间、暂停/继续、停止。
- 上传任务状态以服务端 `uploads.*` 为准，前端用 IndexedDB 保存 `FileSystemFileHandle`（Chromium）用于刷新后自动继续；无句柄时显示「请重新选择原文件」。
- 本地分片通过 `POST /data/uploads/:id/chunks?offset=` 上传，支持暂停/继续/取消。
- 停止后任务从列表移除，服务端清理临时分片。
- 多标签页通过 `uploads.lease` 保证只有一个标签写入。

## 安装与脚本

- `bun run setup -- install` / `./cli.sh install` / `.\cli.ps1 install`
- `bun run setup -- admin:password <username>`、`doctor`、`migrate`
- 安装检查 PostgreSQL/Redis、`bun install`、`varlock codegen`、`db:migrate`、创建 `storage/`、创建默认本地连接与创始人；幂等。
- 根脚本：`dev`（web+server+worker）、`dev:worker`、`check-types`、`build`、`test`、`test:e2e`。
