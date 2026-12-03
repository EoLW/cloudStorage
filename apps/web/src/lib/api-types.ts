export type Role = "founder" | "admin";

export type AdminUser = {
	id: string;
	name: string;
	username: string;
	email: string;
	emailVerified: boolean;
	role: Role;
	mustChangePassword: boolean;
	disabled: boolean;
	createdAt: string;
};

export type FileNode = {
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

export type TrashNode = FileNode & {
	deletedAt: string;
	originalParentId: string | null;
};

export type Crumb = { id: string | null; name: string };

export type Paginated<T> = {
	items: T[];
	total: number;
	nextCursor?: string | null;
};

export type UploadStatus =
	| "queued"
	| "uploading"
	| "paused"
	| "resuming"
	| "processing"
	| "completed"
	| "failed"
	| "cancelled";

export type UploadTask = {
	id: string;
	parentId: string | null;
	name: string;
	relativePath: string | null;
	size: number;
	uploadedBytes: number;
	status: UploadStatus;
	error: string | null;
	mimeType: string | null;
	connectionId: string;
	connectionType: "local" | "s3" | "cos" | "oss";
	mode: "local" | "cloud";
	chunkSize: number;
	createdAt: string;
	updatedAt: string;
};

export type UploadCreateResult = {
	task?: UploadTask;
	mode?: "local" | "cloud";
	chunkSize?: number;
	skipped?: boolean;
	conflict?: boolean;
	existingId?: string;
};

export type ShareInfo = {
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
	/** 后端可扩展返回，用于分享管理页复制链接。 */
	token?: string | null;
	url?: string | null;
};

export type ShareExpiry = "30m" | "today" | "7d" | "30d" | "forever" | number;

export type StorageConnectionInfo = {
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

export type StorageConnectionInput = {
	name: string;
	type: "local" | "s3" | "cos" | "oss";
	basePath?: string;
	bucket?: string;
	region?: string;
	endpoint?: string;
	accessKeyId?: string;
	secretAccessKey?: string;
	forcePathStyle?: boolean;
	quotaBytes?: number | null;
	enabled?: boolean;
};

export type StorageTestResult = {
	ok: boolean;
	read: boolean;
	write: boolean;
	delete: boolean;
	cors: boolean;
	message: string;
};

export type SyncTaskInfo = {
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

export type SyncItemInfo = {
	nodeId: string;
	name: string;
	status: string;
	error: string | null;
};

export type ArchiveTaskInfo = {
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

export type AuditLogInfo = {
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

export type AppSettings = {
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

export type FileDetail = {
	node: FileNode;
	placements: {
		id: string;
		connectionName: string;
		connectionType: string;
		size: number;
		checksum: string | null;
		status: string;
	}[];
	shareCount: number;
};

export type WebdavCredential = {
	id: string;
	name: string;
	username: string;
	lastUsedAt: string | null;
	createdAt: string;
	revokedAt: string | null;
};

export type AdminInvite = {
	id: string;
	email: string;
	createdAt: string;
	expiresAt: string;
	acceptedAt: string | null;
	/** 后端可扩展返回；用于隐藏已撤销邀请。 */
	revokedAt?: string | null;
};

export type PublicShareInfo = {
	nodeType: "file" | "folder";
	displayName: string;
	requiresPassword: boolean;
	unlocked: boolean;
	expiresAt: string | null;
	expired: boolean;
	/** 后端可选扩展：文件分享预览/下载所需的节点标识。 */
	nodeId?: string | null;
	size?: number | null;
	mimeType?: string | null;
	extension?: string | null;
	updatedAt?: string | null;
};

export type PublicShareListing = {
	items: FileNode[];
	breadcrumb: Crumb[];
	root: FileNode;
};

/**
 * 前后端共享契约的最小客户端接口。后端并行实现完成后，真实的 `AppRouterClient`
 * 会由 `@cloudstorage/api/routers/index` 提供；此处保证前端在契约落地前也能通过类型检查。
 */
export type ApiClient = {
	auth: {
		login(input: {
			identifier: string;
			password: string;
		}): Promise<{ user: AdminUser; mustChangePassword: boolean }>;
		logout(): Promise<{ ok: true }>;
		session(): Promise<{ user: AdminUser; mustChangePassword: boolean } | null>;
		changePassword(input: {
			currentPassword: string;
			newPassword: string;
		}): Promise<{ ok: true }>;
		updateProfile(input: {
			name?: string;
			username?: string;
			email?: string;
			currentPassword?: string;
		}): Promise<{ ok: true; emailVerificationRequired?: boolean }>;
		requestPasswordReset(input: { email: string }): Promise<{ ok: true }>;
		resetPassword(input: {
			token: string;
			newPassword: string;
		}): Promise<{ ok: true }>;
		verifyEmail(input: { token: string }): Promise<{ ok: true }>;
		acceptInvite(input: {
			token: string;
			username: string;
			password: string;
			name?: string;
		}): Promise<{ user: AdminUser }>;
	};
	admin: {
		list(): Promise<{ items: AdminUser[] }>;
		invite(input: { email: string; name?: string }): Promise<{
			inviteId: string;
			link?: string;
			temporaryPassword?: string;
		}>;
		revokeInvite(input: { inviteId: string }): Promise<{ ok: true }>;
		listInvites(): Promise<{ items: AdminInvite[] }>;
		delete(input: { userId: string }): Promise<{ ok: true }>;
		transferFounder(input: {
			userId: string;
			password: string;
			confirm: true;
		}): Promise<{ ok: true }>;
	};
	files: {
		list(input: {
			parentId?: string | null;
			sort?: "name" | "size" | "createdAt" | "updatedAt";
			direction?: "asc" | "desc";
			type?: "all" | "file" | "folder";
			view?: "list" | "grid";
			cursor?: string;
			limit?: number;
		}): Promise<{
			items: FileNode[];
			breadcrumb: Crumb[];
			parent: FileNode | null;
			total: number;
			nextCursor?: string | null;
		}>;
		get(input: { id: string }): Promise<FileDetail>;
		createFolder(input: {
			parentId: string | null;
			name: string;
		}): Promise<{ node: FileNode }>;
		createTextFile(input: {
			parentId: string | null;
			name: string;
			content: string;
		}): Promise<{ node: FileNode }>;
		rename(input: { id: string; name: string }): Promise<{ node: FileNode }>;
		move(input: {
			ids: string[];
			targetId: string | null;
		}): Promise<{ moved: number }>;
		copy(input: {
			ids: string[];
			targetId: string | null;
		}): Promise<{ copied: number }>;
		delete(input: { ids: string[] }): Promise<{ deleted: number }>;
		downloadUrl(input: { ids: string[] }): Promise<{ url: string }>;
		touch(input: { id: string }): Promise<{ ok: true }>;
	};
	trash: {
		list(input: {
			query?: string;
			sort?: "name" | "deletedAt" | "size";
			direction?: "asc" | "desc";
		}): Promise<{ items: TrashNode[] }>;
		restore(input: { ids: string[]; conflict?: "suffix" | "cancel" }): Promise<{
			restored: string[];
			failed: { id: string; reason: string }[];
		}>;
		deleteForever(input: { ids: string[] }): Promise<{ deleted: number }>;
		empty(): Promise<{ deleted: number }>;
	};
	search: {
		query(input: {
			q: string;
			scope?: "all" | "trash";
			type?: "all" | "file" | "folder";
			sort?: "name" | "size" | "createdAt" | "updatedAt";
			direction?: "asc" | "desc";
			limit?: number;
		}): Promise<Paginated<FileNode>>;
	};
	recent: {
		list(input?: { limit?: number }): Promise<{ items: FileNode[] }>;
	};
	favorites: {
		list(): Promise<{ items: FileNode[] }>;
		toggle(input: { nodeId: string }): Promise<{ isFavorite: boolean }>;
	};
	uploads: {
		create(input: {
			parentId: string | null;
			name: string;
			size: number;
			mimeType?: string;
			relativePath?: string;
			conflict?: "skip" | "overwrite" | "keepBoth";
		}): Promise<UploadCreateResult>;
		list(): Promise<{ items: UploadTask[] }>;
		get(input: { id: string }): Promise<{ task: UploadTask }>;
		pause(input: { id: string }): Promise<{ task: UploadTask }>;
		resume(input: { id: string }): Promise<{ task: UploadTask }>;
		cancel(input: { id: string }): Promise<{ ok: true }>;
		complete(input: { id: string }): Promise<{ node: FileNode }>;
		lease(input: {
			id: string;
			action: "acquire" | "heartbeat" | "release";
			leaseId?: string;
		}): Promise<{ held: boolean; leaseId?: string; uploadedBytes: number }>;
		presign(input: { id: string; partNumbers: number[] }): Promise<{
			uploadId: string;
			parts: { partNumber: number; url: string }[];
		}>;
		completeCloud(input: {
			id: string;
			parts: { partNumber: number; etag: string }[];
		}): Promise<{ node: FileNode }>;
	};
	shares: {
		create(input: {
			nodeId: string;
			password?: string | null;
			expiresIn: ShareExpiry;
			displayName?: string;
		}): Promise<{ share: ShareInfo; token: string; url: string }>;
		list(): Promise<{ items: ShareInfo[] }>;
		update(input: {
			id: string;
			expiresIn?: ShareExpiry;
			password?: string | null;
			displayName?: string | null;
		}): Promise<{ share: ShareInfo }>;
		revoke(input: { id: string }): Promise<{ ok: true }>;
		purge(input: { id: string }): Promise<{ ok: true }>;
		rotateToken(input: { id: string }): Promise<{
			share: ShareInfo;
			token: string;
			url: string;
		}>;
	};
	publicShares: {
		info(input: { token: string }): Promise<PublicShareInfo>;
		unlock(input: { token: string; password: string }): Promise<{ ok: true }>;
		list(input: {
			token: string;
			parentId?: string | null;
		}): Promise<PublicShareListing>;
		downloadUrl(input: {
			token: string;
			nodeId: string;
		}): Promise<{ url: string }>;
	};
	storage: {
		list(): Promise<{
			items: StorageConnectionInfo[];
			usage: { usedBytes: number; quotaBytes: number | null };
		}>;
		create(
			input: StorageConnectionInput,
		): Promise<{ connection: StorageConnectionInfo }>;
		update(
			input: {
				id: string;
				secretAccessKey?: string;
			} & Partial<StorageConnectionInput>,
		): Promise<{ connection: StorageConnectionInfo }>;
		test(input: StorageConnectionInput): Promise<StorageTestResult>;
		setDefault(input: {
			id: string;
			sync: boolean;
		}): Promise<{ connection: StorageConnectionInfo; syncTask?: SyncTaskInfo }>;
		delete(input: { id: string }): Promise<{ ok: true }>;
		status(): Promise<{ readOnly: boolean; syncTask: SyncTaskInfo | null }>;
		sync: {
			list(): Promise<{ items: SyncTaskInfo[] }>;
			get(input: {
				id: string;
			}): Promise<{ task: SyncTaskInfo; items: SyncItemInfo[] }>;
			start(input: {
				sourceConnectionId: string;
				targetConnectionId: string;
			}): Promise<{ task: SyncTaskInfo }>;
			pause(input: { id: string }): Promise<{ task: SyncTaskInfo }>;
			resume(input: { id: string }): Promise<{ task: SyncTaskInfo }>;
			cancel(input: { id: string }): Promise<{ task: SyncTaskInfo }>;
			retryFailed(input: { id: string }): Promise<{ task: SyncTaskInfo }>;
		};
	};
	settings: {
		get(): Promise<AppSettings>;
		updateSmtp(input: {
			host: string;
			port: number;
			secure: boolean;
			user: string;
			password?: string;
			fromEmail: string;
			fromName: string;
		}): Promise<{ ok: true }>;
		testSmtp(input?: {
			to?: string;
		}): Promise<{ ok: boolean; message: string }>;
		updateQuota(input: {
			systemQuotaBytes?: number | null;
			maxFileSizeBytes?: number | null;
			maxConcurrentUploads?: number;
			maxConcurrentChunks?: number;
		}): Promise<{ ok: true }>;
		updateAuditRetention(input: { days: number }): Promise<{ ok: true }>;
		health(): Promise<{
			web: boolean;
			database: boolean;
			redis: boolean;
			storage: boolean;
			queue: boolean;
		}>;
	};
	webdav: {
		listCredentials(): Promise<{ items: WebdavCredential[] }>;
		createCredential(input: { name: string }): Promise<{
			credential: { id: string; name: string; username: string };
			password: string;
		}>;
		revokeCredential(input: { id: string }): Promise<{ ok: true }>;
	};
	audit: {
		list(input: {
			actorId?: string;
			action?: string;
			resourceType?: string;
			from?: string;
			to?: string;
			limit?: number;
			cursor?: string;
		}): Promise<Paginated<AuditLogInfo>>;
		actions(): Promise<{ items: string[] }>;
		exportCsv(input: {
			actorId?: string;
			action?: string;
			resourceType?: string;
			from?: string;
			to?: string;
		}): Promise<{ csv: string }>;
	};
	archives: {
		create(input: {
			nodeIds: string[];
			name?: string;
		}): Promise<{ task: ArchiveTaskInfo }>;
		extract(input: { nodeId: string }): Promise<{ task: ArchiveTaskInfo }>;
		list(): Promise<{ items: ArchiveTaskInfo[] }>;
		cancel(input: { id: string }): Promise<{ ok: true }>;
		retry(input: { id: string }): Promise<{ task: ArchiveTaskInfo }>;
	};
	healthCheck(): Promise<string>;
};
