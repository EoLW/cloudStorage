import type { SyncTaskRow } from "@cloudstorage/db";
import {
	and,
	driveNodes,
	eq,
	inArray,
	isNull,
	objectPlacements,
	syncItems,
	syncTasks,
} from "@cloudstorage/db";

import { newId } from "../lib/audit";
import { getConnection } from "../lib/objects";
import { SyncError } from "./errors";
import type { SyncTaskModuleDeps } from "./index";
import {
	ACTIVE_SYNC_STATUSES,
	CANCELLABLE_SYNC_STATUSES,
	computeSyncCounts,
	readSyncTask,
} from "./state";

const QUEUE_UNAVAILABLE_ERROR = "后台任务队列不可用，请检查 Redis";
const QUEUE_UNAVAILABLE_MESSAGE = "后台任务队列不可用，请检查 Redis 配置";
const TASK_NOT_FOUND_MESSAGE = "同步任务不存在";
const CANCEL_TERMINAL_MESSAGE = "任务已结束，不能取消";
const PAUSE_NOT_ALLOWED_MESSAGE = "只有排队或执行中的同步任务可以暂停";
const RESUME_NOT_ALLOWED_MESSAGE = "只有已暂停的同步任务可以恢复";
const RETRY_FAILED_NOT_ALLOWED_MESSAGE = "只有失败的同步任务可以重试失败项";

async function requireTask(
	deps: SyncTaskModuleDeps,
	taskId: string,
): Promise<SyncTaskRow> {
	const task = await readSyncTask(deps.db, taskId);
	if (!task) throw new SyncError("task_not_found", TASK_NOT_FOUND_MESSAGE);
	return task;
}

/**
 * 入队失败：把仍在排队的任务记为失败（条件更新，不覆盖并发取消/暂停），再抛稳定领域错误。
 * start/resume/retryFailed 共用同一处理。
 */
async function markQueueUnavailable(
	deps: SyncTaskModuleDeps,
	taskId: string,
): Promise<never> {
	const at = deps.now();
	await deps.db
		.update(syncTasks)
		.set({
			status: "failed",
			error: QUEUE_UNAVAILABLE_ERROR,
			updatedAt: at,
			finishedAt: at,
		})
		.where(and(eq(syncTasks.id, taskId), eq(syncTasks.status, "queued")));
	throw new SyncError("queue_unavailable", QUEUE_UNAVAILABLE_MESSAGE);
}

/** 创建同步任务：校验源/目标连接，事务写入任务与按节点去重的待处理条目，并入队。 */
export async function start(
	deps: SyncTaskModuleDeps,
	input: {
		sourceConnectionId: string;
		targetConnectionId: string;
		createdById?: string | null;
	},
): Promise<SyncTaskRow> {
	const source = await getConnection(deps.db, input.sourceConnectionId);
	if (!source) throw new SyncError("connection_not_found", "源连接不存在");
	const target = await getConnection(deps.db, input.targetConnectionId);
	if (!target) throw new SyncError("connection_not_found", "目标连接不存在");
	if (source.id === target.id) {
		throw new SyncError("invalid_connection", "源连接和目标连接不能相同");
	}

	const rows = await deps.db
		.select({ node: driveNodes, placement: objectPlacements })
		.from(objectPlacements)
		.innerJoin(driveNodes, eq(objectPlacements.nodeId, driveNodes.id))
		.where(
			and(
				eq(objectPlacements.connectionId, source.id),
				eq(objectPlacements.status, "active"),
				isNull(driveNodes.deletedAt),
			),
		);
	const unique = new Map<
		string,
		{ nodeId: string; name: string; objectKey: string; checksum: string | null }
	>();
	for (const row of rows) {
		if (!unique.has(row.node.id)) {
			unique.set(row.node.id, {
				nodeId: row.node.id,
				name: row.node.name,
				objectKey: row.placement.objectKey,
				checksum: row.placement.checksum,
			});
		}
	}

	const at = deps.now();
	const taskId = newId("sync");
	const task = await deps.db.transaction(async (tx) => {
		const [created] = await tx
			.insert(syncTasks)
			.values({
				id: taskId,
				sourceConnectionId: source.id,
				targetConnectionId: target.id,
				status: "queued",
				total: unique.size,
				completed: 0,
				failed: 0,
				conflicts: 0,
				progress: 0,
				createdById: input.createdById ?? null,
				createdAt: at,
				updatedAt: at,
			})
			.returning();
		if (!created) throw new Error("同步任务创建失败");
		if (unique.size > 0) {
			await tx.insert(syncItems).values(
				[...unique.values()].map((item) => ({
					id: newId("synci"),
					taskId,
					nodeId: item.nodeId,
					name: item.name,
					objectKey: item.objectKey,
					checksum: item.checksum,
					status: "pending",
					createdAt: at,
					updatedAt: at,
				})),
			);
		}
		return created;
	});

	try {
		await deps.queue.enqueue(
			"sync.run",
			{ taskId },
			{ jobId: `sync_${taskId}` },
		);
	} catch {
		await markQueueUnavailable(deps, taskId);
	}
	return task;
}

/** 暂停：仅 queued/running；条件更新，避免与执行面收尾互相覆盖。 */
export async function pause(
	deps: SyncTaskModuleDeps,
	input: { taskId: string },
): Promise<SyncTaskRow> {
	const task = await requireTask(deps, input.taskId);
	if (task.status !== "queued" && task.status !== "running") {
		throw new SyncError("status_not_allowed", PAUSE_NOT_ALLOWED_MESSAGE);
	}
	const at = deps.now();
	const rows = await deps.db
		.update(syncTasks)
		.set({ status: "paused", updatedAt: at })
		.where(
			and(
				eq(syncTasks.id, task.id),
				inArray(syncTasks.status, [...ACTIVE_SYNC_STATUSES]),
			),
		)
		.returning();
	const updated = rows[0];
	if (updated) return updated;
	const latest = await readSyncTask(deps.db, task.id);
	if (!latest) throw new SyncError("task_not_found", TASK_NOT_FOUND_MESSAGE);
	throw new SyncError("status_not_allowed", PAUSE_NOT_ALLOWED_MESSAGE);
}

/**
 * 恢复：仅 paused；条件更新回 queued，并使用带毫秒时间戳的唯一 jobId，
 * 避免 BullMQ 对已存在的 sync_<taskId> 已完成/失败 job 去重导致恢复后永不执行。
 */
export async function resume(
	deps: SyncTaskModuleDeps,
	input: { taskId: string },
): Promise<SyncTaskRow> {
	const task = await requireTask(deps, input.taskId);
	if (task.status !== "paused") {
		throw new SyncError("status_not_allowed", RESUME_NOT_ALLOWED_MESSAGE);
	}
	const at = deps.now();
	const rows = await deps.db
		.update(syncTasks)
		.set({ status: "queued", error: null, finishedAt: null, updatedAt: at })
		.where(and(eq(syncTasks.id, task.id), eq(syncTasks.status, "paused")))
		.returning();
	const updated = rows[0];
	if (!updated) {
		const latest = await readSyncTask(deps.db, task.id);
		if (!latest) throw new SyncError("task_not_found", TASK_NOT_FOUND_MESSAGE);
		throw new SyncError("status_not_allowed", RESUME_NOT_ALLOWED_MESSAGE);
	}
	try {
		await deps.queue.enqueue(
			"sync.run",
			{ taskId: updated.id },
			{ jobId: `sync_${updated.id}_${at.getTime()}` },
		);
	} catch {
		await markQueueUnavailable(deps, updated.id);
	}
	return updated;
}

/** 取消：仅 queued/running/paused；条件更新置 cancelled 并写完成时间。 */
export async function cancel(
	deps: SyncTaskModuleDeps,
	input: { taskId: string },
): Promise<SyncTaskRow> {
	const task = await requireTask(deps, input.taskId);
	if (
		task.status !== "queued" &&
		task.status !== "running" &&
		task.status !== "paused"
	) {
		throw new SyncError("status_not_allowed", CANCEL_TERMINAL_MESSAGE);
	}
	const at = deps.now();
	const rows = await deps.db
		.update(syncTasks)
		.set({ status: "cancelled", updatedAt: at, finishedAt: at })
		.where(
			and(
				eq(syncTasks.id, task.id),
				inArray(syncTasks.status, [...CANCELLABLE_SYNC_STATUSES]),
			),
		)
		.returning();
	const updated = rows[0];
	if (updated) return updated;
	const latest = await readSyncTask(deps.db, task.id);
	if (!latest) throw new SyncError("task_not_found", TASK_NOT_FOUND_MESSAGE);
	throw new SyncError("status_not_allowed", CANCEL_TERMINAL_MESSAGE);
}

const RETRY_STATUS_CONFLICT = Symbol("sync.retryFailed.statusConflict");

/**
 * 重试失败项：仅 failed。事务内把 failed 条目重置为 pending 并清空错误，
 * 从条目重算计数与进度，再把任务置回 queued 并用唯一 jobId 入队。
 */
export async function retryFailed(
	deps: SyncTaskModuleDeps,
	input: { taskId: string },
): Promise<SyncTaskRow> {
	const task = await requireTask(deps, input.taskId);
	if (task.status !== "failed") {
		throw new SyncError("status_not_allowed", RETRY_FAILED_NOT_ALLOWED_MESSAGE);
	}
	const at = deps.now();
	let updated: SyncTaskRow;
	try {
		updated = await deps.db.transaction(async (tx) => {
			await tx
				.update(syncItems)
				.set({ status: "pending", error: null, updatedAt: at })
				.where(
					and(eq(syncItems.taskId, task.id), eq(syncItems.status, "failed")),
				);
			const counts = await computeSyncCounts(tx, task.id, task.total);
			const rows = await tx
				.update(syncTasks)
				.set({
					status: "queued",
					completed: counts.completed,
					failed: counts.failed,
					conflicts: counts.conflicts,
					progress: counts.progress,
					error: null,
					finishedAt: null,
					updatedAt: at,
				})
				.where(and(eq(syncTasks.id, task.id), eq(syncTasks.status, "failed")))
				.returning();
			const row = rows[0];
			if (!row) throw RETRY_STATUS_CONFLICT;
			return row;
		});
	} catch (error) {
		if (error !== RETRY_STATUS_CONFLICT) throw error;
		const latest = await readSyncTask(deps.db, task.id);
		if (!latest) throw new SyncError("task_not_found", TASK_NOT_FOUND_MESSAGE);
		throw new SyncError("status_not_allowed", RETRY_FAILED_NOT_ALLOWED_MESSAGE);
	}

	try {
		await deps.queue.enqueue(
			"sync.run",
			{ taskId: updated.id },
			{ jobId: `sync_${updated.id}_${at.getTime()}` },
		);
	} catch {
		await markQueueUnavailable(deps, updated.id);
	}
	return updated;
}
