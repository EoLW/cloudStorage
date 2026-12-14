import type { Database, SyncTaskRow } from "@cloudstorage/db";
import { eq, syncItems, syncTasks } from "@cloudstorage/db";

/** 非终态：只有排队或执行中的任务允许执行面推进，也允许暂停与取消。 */
export const ACTIVE_SYNC_STATUSES = ["queued", "running"] as const;

/** 可取消状态：排队、执行中与已暂停；已完成/失败/已取消等终态不可取消。 */
export const CANCELLABLE_SYNC_STATUSES = [
	"queued",
	"running",
	"paused",
] as const;

export function isActiveSyncStatus(status: string): boolean {
	return status === "queued" || status === "running";
}

export async function readSyncTask(
	db: Pick<Database, "select">,
	taskId: string,
): Promise<SyncTaskRow | null> {
	const rows = await db
		.select()
		.from(syncTasks)
		.where(eq(syncTasks.id, taskId))
		.limit(1);
	return rows[0] ?? null;
}

/** 条目级错误文案统一截断为 500 字，与既有任务错误列一致。 */
export function truncateTaskError(error: unknown): string {
	const message =
		error instanceof Error ? error.message : String(error ?? "未知错误");
	return message.slice(0, 500);
}

export type SyncCounts = {
	completed: number;
	failed: number;
	conflicts: number;
	progress: number;
};

export function computeSyncProgress(
	counts: { completed: number; failed: number; conflicts: number },
	total: number,
): number {
	return Math.min(
		99,
		Math.floor(
			((counts.completed + counts.failed + counts.conflicts) /
				Math.max(1, total)) *
				100,
		),
	);
}

/**
 * 从逐项状态重算聚合计数与进度：completed=copied、failed=failed、conflicts=conflict。
 * 计数只以数据库条目状态为准，不信任内存累加或旧列值。
 */
export async function computeSyncCounts(
	db: Pick<Database, "select">,
	taskId: string,
	total: number,
): Promise<SyncCounts> {
	const rows = await db
		.select({ status: syncItems.status })
		.from(syncItems)
		.where(eq(syncItems.taskId, taskId));
	let completed = 0;
	let failed = 0;
	let conflicts = 0;
	for (const row of rows) {
		if (row.status === "copied") completed += 1;
		else if (row.status === "failed") failed += 1;
		else if (row.status === "conflict") conflicts += 1;
	}
	return {
		completed,
		failed,
		conflicts,
		progress: computeSyncProgress({ completed, failed, conflicts }, total),
	};
}
