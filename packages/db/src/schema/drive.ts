import { sql } from "drizzle-orm";
import {
	type AnyPgColumn,
	bigint,
	boolean,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";

export const storageConnections = pgTable(
	"storage_connections",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		type: text("type").notNull(),
		isDefault: boolean("is_default").default(false).notNull(),
		basePath: text("base_path").notNull().default(""),
		bucket: text("bucket"),
		region: text("region"),
		endpoint: text("endpoint"),
		accessKeyMasked: text("access_key_masked"),
		credentialsEncrypted: text("credentials_encrypted"),
		forcePathStyle: boolean("force_path_style").default(false).notNull(),
		quotaBytes: bigint("quota_bytes", { mode: "number" }),
		enabled: boolean("enabled").default(true).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("storage_connections_type_idx").on(table.type),
		uniqueIndex("storage_connections_default_idx")
			.on(table.isDefault)
			.where(sql`${table.isDefault} = true`),
	],
);

export const driveNodes = pgTable(
	"drive_nodes",
	{
		id: text("id").primaryKey(),
		parentId: text("parent_id").references((): AnyPgColumn => driveNodes.id, {
			onDelete: "set null",
		}),
		parentKey: text("parent_key").notNull().default("root"),
		name: text("name").notNull(),
		nameNormalized: text("name_normalized").notNull(),
		type: text("type").notNull(),
		size: bigint("size", { mode: "number" }).default(0).notNull(),
		mimeType: text("mime_type"),
		extension: text("extension"),
		checksum: text("checksum"),
		createdById: text("created_by_id"),
		createdByName: text("created_by_name"),
		updatedById: text("updated_by_id"),
		updatedByName: text("updated_by_name"),
		deletedAt: timestamp("deleted_at", { withTimezone: true }),
		trashBatchId: text("trash_batch_id"),
		originalParentId: text("original_parent_id"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("drive_nodes_parent_name_idx")
			.on(table.parentKey, table.nameNormalized)
			.where(sql`${table.deletedAt} is null`),
		index("drive_nodes_parent_idx").on(table.parentId),
		index("drive_nodes_deleted_idx").on(table.deletedAt),
		index("drive_nodes_name_idx").on(table.nameNormalized),
	],
);

export const objectPlacements = pgTable(
	"object_placements",
	{
		id: text("id").primaryKey(),
		nodeId: text("node_id")
			.notNull()
			.references(() => driveNodes.id, { onDelete: "cascade" }),
		connectionId: text("connection_id")
			.notNull()
			.references(() => storageConnections.id, { onDelete: "restrict" }),
		objectKey: text("object_key").notNull(),
		size: bigint("size", { mode: "number" }).default(0).notNull(),
		checksum: text("checksum"),
		status: text("status").default("active").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("object_placements_node_connection_idx")
			.on(table.nodeId, table.connectionId)
			.where(sql`${table.status} = 'active'`),
		index("object_placements_connection_idx").on(table.connectionId),
	],
);

export const uploadTasks = pgTable(
	"upload_tasks",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		parentId: text("parent_id").references(() => driveNodes.id, {
			onDelete: "cascade",
		}),
		connectionId: text("connection_id")
			.notNull()
			.references(() => storageConnections.id, { onDelete: "restrict" }),
		name: text("name").notNull(),
		nameNormalized: text("name_normalized").notNull(),
		relativePath: text("relative_path"),
		size: bigint("size", { mode: "number" }).default(0).notNull(),
		uploadedBytes: bigint("uploaded_bytes", { mode: "number" })
			.default(0)
			.notNull(),
		status: text("status").default("queued").notNull(),
		error: text("error"),
		mimeType: text("mime_type"),
		mode: text("mode").notNull(),
		chunkSize: integer("chunk_size").default(4194304).notNull(),
		objectKey: text("object_key"),
		storageUploadId: text("storage_upload_id"),
		checksum: text("checksum"),
		conflictPolicy: text("conflict_policy").default("keepBoth").notNull(),
		leaseId: text("lease_id"),
		leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		completedAt: timestamp("completed_at", { withTimezone: true }),
		cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
	},
	(table) => [
		index("upload_tasks_user_idx").on(table.userId),
		index("upload_tasks_status_idx").on(table.status),
	],
);

export const uploadParts = pgTable(
	"upload_parts",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id")
			.notNull()
			.references(() => uploadTasks.id, { onDelete: "cascade" }),
		partNumber: integer("part_number").notNull(),
		offset: bigint("offset", { mode: "number" }).notNull(),
		size: bigint("size", { mode: "number" }).notNull(),
		checksum: text("checksum"),
		completedAt: timestamp("completed_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("upload_parts_task_part_idx").on(
			table.taskId,
			table.partNumber,
		),
	],
);

export const syncTasks = pgTable(
	"sync_tasks",
	{
		id: text("id").primaryKey(),
		sourceConnectionId: text("source_connection_id").notNull(),
		targetConnectionId: text("target_connection_id").notNull(),
		status: text("status").default("queued").notNull(),
		total: integer("total").default(0).notNull(),
		completed: integer("completed").default(0).notNull(),
		failed: integer("failed").default(0).notNull(),
		conflicts: integer("conflicts").default(0).notNull(),
		progress: integer("progress").default(0).notNull(),
		error: text("error"),
		createdById: text("created_by_id"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		finishedAt: timestamp("finished_at", { withTimezone: true }),
	},
	(table) => [index("sync_tasks_status_idx").on(table.status)],
);

export const syncItems = pgTable(
	"sync_items",
	{
		id: text("id").primaryKey(),
		taskId: text("task_id")
			.notNull()
			.references(() => syncTasks.id, { onDelete: "cascade" }),
		nodeId: text("node_id").notNull(),
		name: text("name").notNull(),
		objectKey: text("object_key").notNull(),
		checksum: text("checksum"),
		status: text("status").default("pending").notNull(),
		error: text("error"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [index("sync_items_task_idx").on(table.taskId)],
);

export const shareLinks = pgTable(
	"share_links",
	{
		id: text("id").primaryKey(),
		nodeId: text("node_id")
			.notNull()
			.references(() => driveNodes.id, { onDelete: "cascade" }),
		tokenHash: text("token_hash").notNull(),
		passwordHash: text("password_hash"),
		passwordFingerprint: text("password_fingerprint"),
		displayName: text("display_name"),
		expiresAt: timestamp("expires_at", { withTimezone: true }),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
		accessCount: integer("access_count").default(0).notNull(),
		downloadCount: integer("download_count").default(0).notNull(),
		lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true }),
		createdById: text("created_by_id"),
		createdByName: text("created_by_name"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("share_links_token_idx").on(table.tokenHash),
		index("share_links_node_idx").on(table.nodeId),
	],
);

export const adminFavorites = pgTable(
	"admin_favorites",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		nodeId: text("node_id")
			.notNull()
			.references(() => driveNodes.id, { onDelete: "cascade" }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("admin_favorites_user_node_idx").on(table.userId, table.nodeId),
	],
);

export const adminRecentItems = pgTable(
	"admin_recent_items",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		nodeId: text("node_id")
			.notNull()
			.references(() => driveNodes.id, { onDelete: "cascade" }),
		accessedAt: timestamp("accessed_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("admin_recent_user_node_idx").on(table.userId, table.nodeId),
	],
);

export const webdavCredentials = pgTable(
	"webdav_credentials",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		username: text("username").notNull(),
		passwordHash: text("password_hash").notNull(),
		lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("webdav_credentials_username_idx").on(table.username),
	],
);

export const mcpCredentials = pgTable(
	"mcp_credentials",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		tokenPrefix: text("token_prefix").notNull(),
		tokenHash: text("token_hash").notNull(),
		permission: text("permission").$type<"read" | "readWrite">().notNull(),
		// 永久清除只会清空外键，保留范围约束与展示名快照。
		scopedToRoot: boolean("scoped_to_root").notNull(),
		rootNodeId: text("root_node_id").references(() => driveNodes.id, {
			onDelete: "set null",
		}),
		rootNodeName: text("root_node_name"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		expiresAt: timestamp("expires_at", { withTimezone: true }),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
		lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
	},
	(table) => [
		uniqueIndex("mcp_credentials_token_hash_idx").on(table.tokenHash),
		index("mcp_credentials_user_idx").on(table.userId),
		index("mcp_credentials_root_node_idx").on(table.rootNodeId),
	],
);

export type McpCredentialRow = typeof mcpCredentials.$inferSelect;

export const auditLogs = pgTable(
	"audit_logs",
	{
		id: text("id").primaryKey(),
		actorId: text("actor_id"),
		actorName: text("actor_name"),
		action: text("action").notNull(),
		resourceType: text("resource_type"),
		resourceId: text("resource_id"),
		metadata: jsonb("metadata").$type<Record<string, unknown>>(),
		ip: text("ip"),
		requestId: text("request_id"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("audit_logs_created_idx").on(table.createdAt),
		index("audit_logs_action_idx").on(table.action),
		index("audit_logs_actor_idx").on(table.actorId),
	],
);

export const appSettings = pgTable("app_settings", {
	key: text("key").primaryKey(),
	value: jsonb("value").$type<unknown>(),
	updatedAt: timestamp("updated_at", { withTimezone: true })
		.defaultNow()
		.notNull(),
});

export const passwordResetTokens = pgTable(
	"password_reset_tokens",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		email: text("email").notNull(),
		tokenHash: text("token_hash").notNull(),
		failedAttempts: integer("failed_attempts").default(0).notNull(),
		invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		usedAt: timestamp("used_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("password_reset_tokens_email_idx").on(table.email),
		index("password_reset_tokens_user_idx").on(table.userId),
	],
);

export const emailVerificationTokens = pgTable(
	"email_verification_tokens",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		email: text("email").notNull(),
		tokenHash: text("token_hash").notNull(),
		purpose: text("purpose").default("verify").notNull(),
		failedAttempts: integer("failed_attempts").default(0).notNull(),
		invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		usedAt: timestamp("used_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("email_verification_tokens_email_purpose_idx").on(
			table.email,
			table.purpose,
		),
		index("email_verification_tokens_user_idx").on(table.userId),
	],
);

export const adminInvites = pgTable(
	"admin_invites",
	{
		id: text("id").primaryKey(),
		email: text("email").notNull(),
		name: text("name"),
		tokenHash: text("token_hash").notNull(),
		failedAttempts: integer("failed_attempts").default(0).notNull(),
		acceptedAt: timestamp("accepted_at", { withTimezone: true }),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		createdById: text("created_by_id"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [index("admin_invites_email_idx").on(table.email)],
);

export const archiveTasks = pgTable(
	"archive_tasks",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		type: text("type").notNull(),
		status: text("status").default("queued").notNull(),
		progress: integer("progress").default(0).notNull(),
		name: text("name").notNull(),
		nodeIds: jsonb("node_ids").$type<string[]>(),
		sourceNodeId: text("source_node_id"),
		parentId: text("parent_id"),
		resultNodeId: text("result_node_id"),
		error: text("error"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		finishedAt: timestamp("finished_at", { withTimezone: true }),
	},
	(table) => [
		index("archive_tasks_user_idx").on(table.userId),
		index("archive_tasks_status_idx").on(table.status),
	],
);

export type StorageConnectionRow = typeof storageConnections.$inferSelect;
export type DriveNodeRow = typeof driveNodes.$inferSelect;
export type ObjectPlacementRow = typeof objectPlacements.$inferSelect;
export type UploadTaskRow = typeof uploadTasks.$inferSelect;
export type SyncTaskRow = typeof syncTasks.$inferSelect;
export type ShareLinkRow = typeof shareLinks.$inferSelect;
export type AuditLogRow = typeof auditLogs.$inferSelect;
export type ArchiveTaskRow = typeof archiveTasks.$inferSelect;
