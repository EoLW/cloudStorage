import { and, type Database, eq, objectPlacements } from "@cloudstorage/db";

import { newId } from "../lib/audit";

export type EnsureTargetPlacementInput = {
	nodeId: string;
	connectionId: string;
	objectKey: string;
	size: number;
	checksum: string | null;
};

/**
 * 同步执行时的目标对象放置登记：同一节点与连接已有活跃放置时不重复插入；
 * 否则写入一条活跃放置。返回 `created` 表示本次新增，`existing` 表示复用已有放置。
 */
export async function ensureTargetPlacement(
	db: Database,
	input: EnsureTargetPlacementInput,
	now: () => Date,
): Promise<"created" | "existing"> {
	const existing = await db
		.select({ id: objectPlacements.id })
		.from(objectPlacements)
		.where(
			and(
				eq(objectPlacements.nodeId, input.nodeId),
				eq(objectPlacements.connectionId, input.connectionId),
				eq(objectPlacements.status, "active"),
			),
		)
		.limit(1);
	if (existing.length > 0) return "existing";

	const timestamp = now();
	const inserted = await db
		.insert(objectPlacements)
		.values({
			id: newId("plc"),
			nodeId: input.nodeId,
			connectionId: input.connectionId,
			objectKey: input.objectKey,
			size: input.size,
			checksum: input.checksum,
			status: "active",
			createdAt: timestamp,
			updatedAt: timestamp,
		})
		.onConflictDoNothing()
		.returning({ id: objectPlacements.id });
	return inserted.length > 0 ? "created" : "existing";
}
