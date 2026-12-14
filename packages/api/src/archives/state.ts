import type { ArchiveTaskRow } from "@cloudstorage/db";
import { archiveTasks, type Database, eq } from "@cloudstorage/db";

export { truncateTaskError } from "../lib/task-errors";

/** 非终态：只有排队或执行中的任务可以取消，也允许执行面继续推进。 */
export const ACTIVE_ARCHIVE_STATUSES = ["queued", "running"] as const;

export type ActiveArchiveStatus = (typeof ACTIVE_ARCHIVE_STATUSES)[number];

export function isActiveArchiveStatus(
	status: string,
): status is ActiveArchiveStatus {
	return status === "queued" || status === "running";
}

export async function readArchiveTask(
	db: Database,
	taskId: string,
): Promise<ArchiveTaskRow | null> {
	const rows = await db
		.select()
		.from(archiveTasks)
		.where(eq(archiveTasks.id, taskId))
		.limit(1);
	return rows[0] ?? null;
}
