import {
	and,
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
	isNull,
	type ObjectPlacementRow,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
} from "@cloudstorage/db";

import { ObjectError } from "./errors";

export type ObjectPlacementWithConnection = {
	placement: ObjectPlacementRow;
	connection: StorageConnectionRow;
};

export type ResolvedFile = ObjectPlacementWithConnection & {
	node: DriveNodeRow;
};

export type ActiveFilePlacement = {
	node: DriveNodeRow;
	placement: ObjectPlacementRow;
};

/**
 * 文件节点的活跃对象放置：同一节点可能有多条放置，按创建时间取最早的活跃项，
 * 并带上其所属存储连接。已删除节点不在这里判断，由 resolveFile 等上层负责。
 */
export async function findActivePlacement(
	db: Database,
	nodeId: string,
): Promise<ObjectPlacementWithConnection | null> {
	const rows = await db
		.select({ placement: objectPlacements, connection: storageConnections })
		.from(objectPlacements)
		.innerJoin(
			storageConnections,
			eq(objectPlacements.connectionId, storageConnections.id),
		)
		.where(
			and(
				eq(objectPlacements.nodeId, nodeId),
				eq(objectPlacements.status, "active"),
			),
		)
		.orderBy(objectPlacements.createdAt)
		.limit(1);
	const first = rows[0];
	if (!first) return null;
	return { placement: first.placement, connection: first.connection };
}

/**
 * 某存储连接上全部活跃对象放置及其未删除节点（含节点自身与放置行）。
 * 结果保留数据库返回顺序；调用方按节点首次出现去重，供同步任务收集源条目。
 */
export async function listActiveFilePlacements(
	db: Database,
	connectionId: string,
): Promise<ActiveFilePlacement[]> {
	const rows = await db
		.select({ node: driveNodes, placement: objectPlacements })
		.from(objectPlacements)
		.innerJoin(driveNodes, eq(objectPlacements.nodeId, driveNodes.id))
		.where(
			and(
				eq(objectPlacements.connectionId, connectionId),
				eq(objectPlacements.status, "active"),
				isNull(driveNodes.deletedAt),
			),
		);
	return rows;
}

/**
 * 解析一个可读文件：节点必须存在、未软删、是文件，且有活跃对象放置。
 * 失败时抛出稳定错误码，由适配器决定状态码与文案。
 */
export async function resolveFile(
	db: Database,
	nodeId: string,
): Promise<ResolvedFile> {
	const rows = await db
		.select()
		.from(driveNodes)
		.where(eq(driveNodes.id, nodeId))
		.limit(1);
	const node = rows[0];
	if (!node) throw new ObjectError("node_not_found", "文件或文件夹不存在");
	if (node.deletedAt) throw new ObjectError("node_deleted", "资源已删除");
	if (node.type !== "file")
		throw new ObjectError("not_a_file", "该节点不是文件");
	const found = await findActivePlacement(db, nodeId);
	if (!found) throw new ObjectError("placement_missing", "文件不存在");
	return { node, placement: found.placement, connection: found.connection };
}
