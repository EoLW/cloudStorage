import { driveNodes, lt } from "@cloudstorage/db";

import type { Context } from "../context";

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
