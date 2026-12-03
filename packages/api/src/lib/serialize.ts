import type {
	ArchiveTaskRow,
	AuditLogRow,
	DriveNodeRow,
	ShareLinkRow,
	StorageConnectionRow,
	SyncTaskRow,
	UploadTaskRow,
} from "@cloudstorage/db";
import { isCloudType } from "@cloudstorage/storage";

import type { ApiUser } from "../context";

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

export function toAdminUser(row: {
	id: string;
	name: string;
	email: string;
	emailVerified: boolean;
	username?: string | null;
	displayUsername?: string | null;
	role?: string | null;
	mustChangePassword?: boolean | null;
	disabled?: boolean | null;
	createdAt: Date | string;
	updatedAt?: Date | string;
}): ApiUser {
	return {
		id: row.id,
		name: row.name,
		email: row.email,
		emailVerified: Boolean(row.emailVerified),
		username: row.username ?? null,
		displayUsername: row.displayUsername ?? null,
		role: row.role === "founder" ? "founder" : "admin",
		mustChangePassword: Boolean(row.mustChangePassword),
		disabled: Boolean(row.disabled),
		createdAt: new Date(row.createdAt).toISOString(),
		updatedAt: new Date(row.updatedAt ?? row.createdAt).toISOString(),
	};
}

export function toFileNode(
	row: DriveNodeRow,
	extras: {
		isFavorite?: boolean;
		childCount?: number;
		storageConnectionName?: string | null;
	} = {},
): FileNode {
	const node: FileNode = {
		id: row.id,
		parentId: row.parentId,
		name: row.name,
		type: row.type === "folder" ? "folder" : "file",
		size: Number(row.size ?? 0),
		mimeType: row.mimeType,
		extension: row.extension,
		checksum: row.checksum,
		createdAt: new Date(row.createdAt).toISOString(),
		updatedAt: new Date(row.updatedAt).toISOString(),
		createdByName: row.createdByName,
		updatedByName: row.updatedByName,
		isFavorite: extras.isFavorite ?? false,
	};
	if (extras.childCount !== undefined) node.childCount = extras.childCount;
	if (extras.storageConnectionName !== undefined) {
		node.storageConnectionName = extras.storageConnectionName;
	}
	return node;
}

export function toTrashNode(row: DriveNodeRow): FileNode & {
	deletedAt: string;
	originalParentId: string | null;
} {
	return {
		...toFileNode(row),
		deletedAt: new Date(row.deletedAt ?? row.updatedAt).toISOString(),
		originalParentId: row.originalParentId ?? null,
	};
}

export function toShareInfo(
	row: ShareLinkRow,
	node: Pick<DriveNodeRow, "name" | "type">,
	now = new Date(),
) {
	return {
		id: row.id,
		nodeId: row.nodeId,
		nodeName: node.name,
		nodeType: node.type === "folder" ? ("folder" as const) : ("file" as const),
		displayName: row.displayName,
		hasPassword: Boolean(row.passwordHash),
		expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
		expired: Boolean(
			row.expiresAt && new Date(row.expiresAt).getTime() <= now.getTime(),
		),
		revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
		accessCount: row.accessCount,
		downloadCount: row.downloadCount,
		lastAccessedAt: row.lastAccessedAt
			? new Date(row.lastAccessedAt).toISOString()
			: null,
		createdAt: new Date(row.createdAt).toISOString(),
	};
}

export function toStorageConnectionInfo(row: StorageConnectionRow) {
	return {
		id: row.id,
		name: row.name,
		type: row.type as "local" | "s3" | "cos" | "oss",
		isDefault: Boolean(row.isDefault),
		basePath: row.basePath,
		bucket: row.bucket,
		region: row.region,
		endpoint: row.endpoint,
		forcePathStyle: Boolean(row.forcePathStyle),
		accessKeyMasked: row.accessKeyMasked,
		hasSecret: Boolean(row.credentialsEncrypted),
		quotaBytes: row.quotaBytes === null ? null : Number(row.quotaBytes),
		enabled: Boolean(row.enabled),
		createdAt: new Date(row.createdAt).toISOString(),
	};
}

export function toSyncTaskInfo(row: SyncTaskRow) {
	return {
		id: row.id,
		sourceConnectionId: row.sourceConnectionId,
		targetConnectionId: row.targetConnectionId,
		status: row.status as
			| "queued"
			| "running"
			| "paused"
			| "completed"
			| "failed"
			| "cancelled",
		total: row.total,
		completed: row.completed,
		failed: row.failed,
		conflicts: row.conflicts,
		progress: row.progress,
		error: row.error,
		createdAt: new Date(row.createdAt).toISOString(),
		updatedAt: new Date(row.updatedAt).toISOString(),
	};
}

export function toArchiveTaskInfo(row: ArchiveTaskRow) {
	return {
		id: row.id,
		type: row.type as "zip" | "extract",
		status: row.status as
			| "queued"
			| "running"
			| "completed"
			| "failed"
			| "cancelled",
		progress: row.progress,
		name: row.name,
		resultNodeId: row.resultNodeId,
		error: row.error,
		createdAt: new Date(row.createdAt).toISOString(),
		updatedAt: new Date(row.updatedAt).toISOString(),
	};
}

export function toAuditLogInfo(row: AuditLogRow) {
	return {
		id: row.id,
		actorId: row.actorId,
		actorName: row.actorName,
		action: row.action,
		resourceType: row.resourceType,
		resourceId: row.resourceId,
		metadata: row.metadata ?? null,
		ip: row.ip,
		createdAt: new Date(row.createdAt).toISOString(),
	};
}

export function toUploadTask(row: UploadTaskRow, connectionType: string) {
	return {
		id: row.id,
		parentId: row.parentId,
		name: row.name,
		relativePath: row.relativePath,
		size: Number(row.size),
		uploadedBytes: Number(row.uploadedBytes),
		status: row.status as
			| "queued"
			| "uploading"
			| "paused"
			| "resuming"
			| "processing"
			| "completed"
			| "failed"
			| "cancelled",
		error: row.error,
		mimeType: row.mimeType,
		connectionId: row.connectionId,
		connectionType: (isCloudType(connectionType) ? connectionType : "local") as
			| "local"
			| "s3"
			| "cos"
			| "oss",
		mode: row.mode as "local" | "cloud",
		chunkSize: row.chunkSize,
		createdAt: new Date(row.createdAt).toISOString(),
		updatedAt: new Date(row.updatedAt).toISOString(),
	};
}
