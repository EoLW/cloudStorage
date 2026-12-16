import type { ArchiveTaskRow } from "@cloudstorage/db";
import { and, archiveTasks, eq } from "@cloudstorage/db";

import { executeExtractTask } from "./extract";
import type { ArchiveTaskModuleDeps } from "./index";
import { isActiveArchiveStatus, readArchiveTask } from "./state";
import { executeZipTask } from "./zip";

/**
 * 整任务执行入口：仅 queued/running 进入执行，其余状态原样返回。
 * 按任务类型分流：zip 走 ZIP 归档执行，extract 走解压执行；两者共用 queued→running 与进度初值 5。
 */
export async function executeArchiveTask(
	deps: ArchiveTaskModuleDeps,
	taskId: string,
): Promise<ArchiveTaskRow | null> {
	const initial = await readArchiveTask(deps.db, taskId);
	if (!initial) return null;
	if (!isActiveArchiveStatus(initial.status)) return initial;
	if (initial.type !== "zip" && initial.type !== "extract") return initial;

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
	if (current.type === "extract") return executeExtractTask(deps, current);
	return executeZipTask(deps, current);
}
