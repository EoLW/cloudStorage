import { rm } from "node:fs/promises";
import { join } from "node:path";

import {
	adminFavorites,
	adminRecentItems,
	and,
	driveNodes,
	eq,
	inArray,
	lt,
	ne,
	objectPlacements,
} from "@cloudstorage/db";

import type { Context } from "../context";
import { collectSubtreeIds } from "./nodes";
import {
	adapterForConnection,
	getConnection,
	revokeSharesForNodes,
} from "./objects";

export async function purgeNodes(
	context: Context,
	rootIds: string[],
): Promise<number> {
	if (!rootIds.length) return 0;
	const nodeIds = await collectSubtreeIds(context.db, rootIds);
	const placements = await context.db
		.select()
		.from(objectPlacements)
		.where(inArray(objectPlacements.nodeId, nodeIds));

	for (const placement of placements) {
		const others = await context.db
			.select({ id: objectPlacements.id })
			.from(objectPlacements)
			.where(
				and(
					eq(objectPlacements.connectionId, placement.connectionId),
					eq(objectPlacements.objectKey, placement.objectKey),
					ne(objectPlacements.nodeId, placement.nodeId),
				),
			)
			.limit(1);
		if (others.length) continue;
		try {
			const connection = await getConnection(
				context.db,
				placement.connectionId,
			);
			if (!connection) continue;
			const adapter = adapterForConnection(context, connection);
			await adapter.deleteObject(placement.objectKey);
		} catch (error) {
			console.error("[trash] 删除物理对象失败", (error as Error).message);
		}
	}

	await revokeSharesForNodes(context.db, nodeIds);
	for (const nodeId of nodeIds) {
		await rm(join(context.storage.rootDir, ".thumbnails", `${nodeId}.webp`), {
			force: true,
		}).catch(() => undefined);
	}
	await context.db
		.delete(objectPlacements)
		.where(inArray(objectPlacements.nodeId, nodeIds));
	await context.db
		.delete(adminFavorites)
		.where(inArray(adminFavorites.nodeId, nodeIds));
	await context.db
		.delete(adminRecentItems)
		.where(inArray(adminRecentItems.nodeId, nodeIds));
	await context.db.delete(driveNodes).where(inArray(driveNodes.id, nodeIds));
	return nodeIds.length;
}

export async function findExpiredTrashNodes(
	context: Context,
	retentionDays = 30,
) {
	const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
	const rows = await context.db
		.select()
		.from(driveNodes)
		.where(lt(driveNodes.deletedAt, cutoff));
	return rows;
}
