import {
	and,
	asc,
	type Database,
	type DriveNodeRow,
	desc,
	driveNodes,
	eq,
	inArray,
	isNull,
	objectPlacements,
	sql,
	storageConnections,
} from "@cloudstorage/db";

import { badRequest, notFound } from "./errors";
import { normalizeNameKey } from "./names";
import { evaluateQuota, type QuotaEvaluation } from "./quota";
import { getQuotaSettings } from "./settings";

export async function getNodeById(db: Database, id: string) {
	const rows = await db
		.select()
		.from(driveNodes)
		.where(eq(driveNodes.id, id))
		.limit(1);
	return rows[0] ?? null;
}

export async function getActiveNode(db: Database, id: string) {
	const node = await getNodeById(db, id);
	if (!node || node.deletedAt) throw notFound("文件或文件夹不存在");
	return node;
}

export async function getFolder(db: Database, id: string | null | undefined) {
	if (!id) return null;
	const node = await getActiveNode(db, id);
	if (node.type !== "folder") throw badRequest("目标不是文件夹");
	return node;
}

export async function getChildren(db: Database, parentId: string | null) {
	const condition = parentId
		? and(eq(driveNodes.parentId, parentId), isNull(driveNodes.deletedAt))
		: and(isNull(driveNodes.parentId), isNull(driveNodes.deletedAt));
	return db.select().from(driveNodes).where(condition);
}

/**
 * 按父节点与规范化名查活跃子节点。
 * 名称先经 normalizeNameKey（trim + NFC + 小写）规范化，大小写、首尾空白与 Unicode 等价写法命中同一行；
 * 已删除节点不计入。文件空间与 WebDAV 路径解析共用这一份实现。
 */
export async function findActiveChildByName(
	db: Pick<Database, "select">,
	parentId: string | null,
	name: string,
): Promise<DriveNodeRow | null> {
	const parentCondition = parentId
		? eq(driveNodes.parentId, parentId)
		: isNull(driveNodes.parentId);
	const rows = await db
		.select()
		.from(driveNodes)
		.where(
			and(
				parentCondition,
				eq(driveNodes.nameNormalized, normalizeNameKey(name)),
				isNull(driveNodes.deletedAt),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}

export type Crumb = { id: string | null; name: string };

export async function buildBreadcrumb(
	db: Database,
	parentId: string | null,
	options: { rootLabel?: string; includeRootNode?: boolean } = {},
): Promise<Crumb[]> {
	const crumbs: Crumb[] = [];
	let cursor = parentId;
	let guard = 0;
	while (cursor && guard < 200) {
		const node = await getNodeById(db, cursor);
		if (!node || node.deletedAt) break;
		crumbs.push({ id: node.id, name: node.name });
		cursor = node.parentId;
		guard += 1;
	}
	crumbs.reverse();
	if (options.includeRootNode) return crumbs;
	return [{ id: null, name: options.rootLabel ?? "全部文件" }, ...crumbs];
}

export async function collectSubtreeIds(
	db: Database,
	rootIds: string[],
): Promise<string[]> {
	const result = new Set<string>(rootIds);
	let frontier = [...rootIds];
	let guard = 0;
	while (frontier.length && guard < 1000) {
		const rows = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(inArray(driveNodes.parentId, frontier));
		const next: string[] = [];
		for (const row of rows) {
			if (result.has(row.id)) continue;
			result.add(row.id);
			next.push(row.id);
		}
		frontier = next;
		guard += 1;
	}
	return [...result];
}

export async function nodeRelativePath(
	db: Database,
	nodeId: string,
): Promise<string> {
	const segments: string[] = [];
	let cursor: string | null = nodeId;
	let guard = 0;
	while (cursor && guard < 200) {
		const node = await getNodeById(db, cursor);
		if (!node) break;
		segments.push(node.name);
		cursor = node.parentId;
		guard += 1;
	}
	return segments.reverse().join("/");
}

export async function getDefaultConnection(db: Database) {
	const rows = await db
		.select()
		.from(storageConnections)
		.where(eq(storageConnections.isDefault, true))
		.limit(1);
	return rows[0] ?? null;
}

export async function getStorageUsage(db: Database) {
	const result = await db
		.select({ total: sql<number>`coalesce(sum(${objectPlacements.size}), 0)` })
		.from(objectPlacements)
		.where(eq(objectPlacements.status, "active"));
	const quota = await getQuotaSettings(db);
	return {
		usedBytes: Number(result[0]?.total ?? 0),
		quotaBytes: quota.systemQuotaBytes,
	};
}

export async function getConnectionUsage(
	db: Database,
	connectionId: string,
): Promise<number> {
	const result = await db
		.select({ total: sql<number>`coalesce(sum(${objectPlacements.size}), 0)` })
		.from(objectPlacements)
		.where(
			and(
				eq(objectPlacements.connectionId, connectionId),
				eq(objectPlacements.status, "active"),
			),
		);
	return Number(result[0]?.total ?? 0);
}

export async function evaluateUploadQuota(
	db: Database,
	input: { connectionId: string; size: number },
): Promise<QuotaEvaluation> {
	const quota = await getQuotaSettings(db);
	const usage = await getStorageUsage(db);
	const connections = await db
		.select()
		.from(storageConnections)
		.where(eq(storageConnections.id, input.connectionId))
		.limit(1);
	const connection = connections[0];
	if (!connection) throw notFound("存储连接不存在");
	const connectionUsed =
		connection.quotaBytes !== null
			? await getConnectionUsage(db, input.connectionId)
			: 0;
	return evaluateQuota({
		size: input.size,
		usedBytes: usage.usedBytes,
		systemQuotaBytes: quota.systemQuotaBytes,
		connectionQuotaBytes:
			connection.quotaBytes === null ? null : Number(connection.quotaBytes),
		connectionUsedBytes: connectionUsed,
		maxFileSizeBytes: quota.maxFileSizeBytes,
	});
}

export async function assertUploadAllowed(
	db: Database,
	input: { connectionId: string; size: number },
): Promise<void> {
	const evaluation = await evaluateUploadQuota(db, input);
	if (!evaluation.ok) throw badRequest(evaluation.message);
}

export async function sortNodes<
	T extends { name: string; size: number; createdAt: Date; updatedAt: Date },
>(
	rows: T[],
	sort: "name" | "size" | "createdAt" | "updatedAt" = "name",
	direction: "asc" | "desc" = "asc",
): Promise<T[]> {
	const factor = direction === "asc" ? 1 : -1;
	return rows.toSorted((a, b) => {
		let comparison = 0;
		if (sort === "size") comparison = Number(a.size) - Number(b.size);
		else if (sort === "createdAt")
			comparison = a.createdAt.getTime() - b.createdAt.getTime();
		else if (sort === "updatedAt")
			comparison = a.updatedAt.getTime() - b.updatedAt.getTime();
		else comparison = a.name.localeCompare(b.name, "zh-Hans-CN");
		return comparison * factor;
	});
}

export { and, asc, desc, eq, inArray, isNull };
