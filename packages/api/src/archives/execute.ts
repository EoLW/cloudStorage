import type { ArchiveTaskRow } from "@cloudstorage/db";
import { and, archiveTasks, eq } from "@cloudstorage/db";

import type { ArchiveTaskModuleDeps } from "./index";
import { isActiveArchiveStatus, readArchiveTask } from "./state";
import { executeZipTask } from "./zip";

/**
 * 整任务执行入口：仅 queued/running 进入执行，其余状态原样返回。
 * 当前只有 ZIP 执行在此接入；解压执行由工单 04 迁移，期间 worker 的 archive.extract 仍走旧执行函数。
 */
export async function executeArchiveTask(
	deps: ArchiveTaskModuleDeps,
	taskId: string,
): Promise<ArchiveTaskRow | null> {
	const initial = await readArchiveTask(deps.db, taskId);
	if (!initial) return null;
	if (!isActiveArchiveStatus(initial.status)) return initial;
	if (initial.type !== "zip") return initial;

	let current = initial;
	if (initial.status === "queued") {
		const at = deps.now();
		const rows = await deps.db
			.update(archiveTasks)
			.set({ status: "running", progress: 5, updatedAt: at })
			.where(
				and(eq(archiveTasks.id, taskId), eq(archiveTasks.status, "queued")),
			)
			.returning();
		const running = rows[0];
		if (!running) {
			// 条件更新未命中：并发下已被取消/收尾，重读返回当前行。
			return readArchiveTask(deps.db, taskId);
		}
		current = running;
	}
	return executeZipTask(deps, current);
}
