import {
	and,
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
	inArray,
	isNull,
	objectPlacements,
	shareLinks,
	storageConnections,
	syncTasks,
} from "@cloudstorage/db";
import {
	createStorageAdapter,
	decryptSecret,
	type StorageAdapter,
	type StorageConnectionConfig,
} from "@cloudstorage/storage";

import type { Context } from "../context";
import { forbidden, notFound } from "./errors";

export type ConnectionWithCredentials = typeof storageConnections.$inferSelect;

export function readConnectionCredentials(
	connection: ConnectionWithCredentials,
	encryptionKey: string,
): { accessKeyId: string; secretAccessKey: string } | null {
	if (!connection.credentialsEncrypted) return null;
	try {
		const parsed = JSON.parse(
			decryptSecret(connection.credentialsEncrypted, encryptionKey),
		) as { accessKeyId?: string; secretAccessKey?: string };
		return {
			accessKeyId: parsed.accessKeyId ?? "",
			secretAccessKey: parsed.secretAccessKey ?? "",
		};
	} catch {
		return null;
	}
}

export function buildAdapterConfig(
	connection: ConnectionWithCredentials,
	context: Pick<Context, "storage" | "env">,
): StorageConnectionConfig {
	if (connection.type === "local") {
		return { type: "local", basePath: "", rootDir: context.storage.rootDir };
	}
	const credentials = readConnectionCredentials(
		connection,
		context.env.STORAGE_ENCRYPTION_KEY,
	);
	return {
		type: connection.type as "s3" | "cos" | "oss",
		basePath: connection.basePath,
		bucket: connection.bucket,
		region: connection.region,
		endpoint: connection.endpoint,
		accessKeyId: credentials?.accessKeyId ?? "",
		secretAccessKey: credentials?.secretAccessKey ?? "",
		forcePathStyle: connection.forcePathStyle,
	};
}

export function adapterForConnection(
	context: Pick<Context, "storage" | "env">,
	connection: ConnectionWithCredentials,
): StorageAdapter {
	return createStorageAdapter(buildAdapterConfig(connection, context));
}

export async function getConnection(db: Database, id: string) {
	const rows = await db
		.select()
		.from(storageConnections)
		.where(eq(storageConnections.id, id))
		.limit(1);
	return rows[0] ?? null;
}

export async function getDefaultConnectionOrThrow(db: Database) {
	const rows = await db
		.select()
		.from(storageConnections)
		.where(eq(storageConnections.isDefault, true))
		.limit(1);
	const connection = rows[0];
	if (!connection) throw notFound("尚未配置默认存储连接");
	return connection;
}

export async function isWriteBlocked(db: Database): Promise<boolean> {
	const rows = await db
		.select({ id: syncTasks.id })
		.from(syncTasks)
		.where(inArray(syncTasks.status, ["queued", "running", "paused"]))
		.limit(1);
	return rows.length > 0;
}

export async function assertWritable(
	context: Pick<Context, "db">,
): Promise<void> {
	if (await isWriteBlocked(context.db)) {
		throw forbidden("文件空间正在同步，暂时处于只读状态");
	}
}

export async function activePlacementForNode(db: Database, nodeId: string) {
	const rows = await db
		.select()
		.from(objectPlacements)
		.where(eq(objectPlacements.nodeId, nodeId))
		.orderBy(objectPlacements.createdAt);
	const active = rows.filter((row) => row.status === "active");
	return active[0] ?? null;
}

export async function placementsForNodes(db: Database, nodeIds: string[]) {
	if (!nodeIds.length) return [];
	return db
		.select()
		.from(objectPlacements)
		.where(inArray(objectPlacements.nodeId, nodeIds));
}

export async function revokeSharesForNodes(
	db: Database,
	nodeIds: string[],
): Promise<void> {
	if (!nodeIds.length) return;
	await db
		.update(shareLinks)
		.set({ revokedAt: new Date() })
		.where(inArray(shareLinks.nodeId, nodeIds));
}

export async function listActiveFileNodes(
	db: Database,
): Promise<DriveNodeRow[]> {
	return db
		.select()
		.from(driveNodes)
		.where(and(eq(driveNodes.type, "file"), isNull(driveNodes.deletedAt)));
}
