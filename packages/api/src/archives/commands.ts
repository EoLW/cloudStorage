import type { ArchiveTaskRow, DriveNodeRow } from "@cloudstorage/db";
import { and, archiveTasks, eq, inArray } from "@cloudstorage/db";
import { validateNodeName } from "../lib/names";
import { getNodeById } from "../lib/nodes";
import { isWriteBlocked } from "../lib/objects";
import { ArchiveError } from "./errors";
import type { ArchiveTaskModuleDeps } from "./index";
import {
	ACTIVE_ARCHIVE_STATUSES,
	isActiveArchiveStatus,
	readArchiveTask,
} from "./state";

const READ_ONLY_MESSAGE = "文件空间正在同步，暂时处于只读状态";
const QUEUE_UNAVAILABLE_ERROR = "后台任务队列不可用";
const CANCEL_TERMINAL_MESSAGE = "任务已结束，不能取消";
const RETRY_NOT_ALLOWED_MESSAGE = "只有失败或已取消的任务可以重试";
const RETRYABLE_ARCHIVE_STATUSES = ["failed", "cancelled"] as const;

async function assertWritable(deps: ArchiveTaskModuleDeps): Promise<void> {
	if (await isWriteBlocked(deps.db)) {
		throw new ArchiveError("read_only", READ_ONLY_MESSAGE);
	}
}

/**
 * 入队失败：把仍在排队的任务记为失败（条件更新，不覆盖并发取消），再抛稳定领域错误。
 * 创建与重试共用同一处理。
 */
async function markQueueUnavailable(
	deps: ArchiveTaskModuleDeps,
	taskId: string,
): Promise<never> {
	const at = deps.now();
	await deps.db
		.update(archiveTasks)
		.set({
			status: "failed",
			error: QUEUE_UNAVAILABLE_ERROR,
			updatedAt: at,
			finishedAt: at,
		})
		.where(and(eq(archiveTasks.id, taskId), eq(archiveTasks.status, "queued")));
	throw new ArchiveError(
		"queue_unavailable",
		"后台任务队列不可用，请检查 Redis 配置",
	);
}

function newTaskId(): string {
	return crypto.randomUUID().replace(/-/g, "");
}

export async function createZip(
	deps: ArchiveTaskModuleDeps,
	input: { userId: string; nodeIds: string[]; name?: string | null },
): Promise<ArchiveTaskRow> {
	await assertWritable(deps);

	const nodes: DriveNodeRow[] = [];
	for (const nodeId of input.nodeIds) {
		const node = await getNodeById(deps.db, nodeId);
		if (!node || node.deletedAt) {
			throw new ArchiveError("node_not_found", "文件或文件夹不存在");
		}
		nodes.push(node);
	}
	const first = nodes[0];
	if (!first) {
		throw new ArchiveError("node_not_found", "文件或文件夹不存在");
	}

	const at = deps.now();
	let name = input.name?.trim() || `archive-${at.getTime()}.zip`;
	if (!name.toLowerCase().endsWith(".zip")) name = `${name}.zip`;
	let validName: string;
	try {
		validName = validateNodeName(name).name;
	} catch (error) {
		throw new ArchiveError(
			"invalid_name",
			error instanceof Error ? error.message : String(error),
		);
	}

	const taskId = newTaskId();
	const [task] = await deps.db
		.insert(archiveTasks)
		.values({
			id: taskId,
			userId: input.userId,
			type: "zip",
			status: "queued",
			progress: 0,
			name: validName,
			nodeIds: input.nodeIds,
			parentId: first.parentId,
			createdAt: at,
			updatedAt: at,
		})
		.returning();
	if (!task) {
		throw new ArchiveError("task_not_found", "压缩任务创建失败");
	}
	try {
		await deps.queue.enqueue(
			"archive.zip",
			{ taskId },
			{ jobId: `archive_${taskId}` },
		);
	} catch {
		await markQueueUnavailable(deps, taskId);
	}
	return task;
}

export async function createExtract(
	deps: ArchiveTaskModuleDeps,
	input: { userId: string; nodeId: string },
): Promise<ArchiveTaskRow> {
	await assertWritable(deps);

	const node = await getNodeById(deps.db, input.nodeId);
	if (!node || node.deletedAt) {
		throw new ArchiveError("node_not_found", "文件或文件夹不存在");
	}
	if (node.type !== "file" || !node.name.toLowerCase().endsWith(".zip")) {
		throw new ArchiveError("invalid_source", "只能解压 ZIP 文件");
	}

	const at = deps.now();
	const name = node.name.slice(0, -4) || `extract-${at.getTime()}`;
	const taskId = newTaskId();
	const [task] = await deps.db
		.insert(archiveTasks)
		.values({
			id: taskId,
			userId: input.userId,
			type: "extract",
			status: "queued",
			progress: 0,
			name,
			sourceNodeId: node.id,
			parentId: node.parentId,
			createdAt: at,
			updatedAt: at,
		})
		.returning();
	if (!task) {
		throw new ArchiveError("task_not_found", "解压任务创建失败");
	}
	try {
		await deps.queue.enqueue(
			"archive.extract",
			{ taskId },
			{ jobId: `extract_${taskId}` },
		);
	} catch {
		await markQueueUnavailable(deps, taskId);
	}
	return task;
}

export async function cancel(
	deps: ArchiveTaskModuleDeps,
	input: { taskId: string; userId: string },
): Promise<ArchiveTaskRow> {
	const task = await readOwnedTask(deps, input.taskId, input.userId);
	if (!isActiveArchiveStatus(task.status)) {
		throw new ArchiveError("status_not_allowed", CANCEL_TERMINAL_MESSAGE);
	}

	const at = deps.now();
	const rows = await deps.db
		.update(archiveTasks)
		.set({
			status: "cancelled",
			error: "用户已取消",
			finishedAt: at,
			updatedAt: at,
		})
		.where(
			and(
				eq(archiveTasks.id, task.id),
				inArray(archiveTasks.status, [...ACTIVE_ARCHIVE_STATUSES]),
			),
		)
		.returning();
	const updated = rows[0];
	if (updated) return updated;

	// 条件更新未命中：并发下已被取消或收尾，重读后按终态拒绝，不做幂等成功。
	const latest = await readArchiveTask(deps.db, task.id);
	if (!latest) {
		throw new ArchiveError("task_not_found", "任务不存在");
	}
	throw new ArchiveError("status_not_allowed", CANCEL_TERMINAL_MESSAGE);
}

export async function retry(
	deps: ArchiveTaskModuleDeps,
	input: { taskId: string; userId: string },
): Promise<ArchiveTaskRow> {
	const task = await readOwnedTask(deps, input.taskId, input.userId);
	if (task.status !== "failed" && task.status !== "cancelled") {
		throw new ArchiveError("status_not_allowed", RETRY_NOT_ALLOWED_MESSAGE);
	}

	const at = deps.now();
	const rows = await deps.db
		.update(archiveTasks)
		.set({
			status: "queued",
			progress: 0,
			error: null,
			finishedAt: null,
			updatedAt: at,
		})
		.where(
			and(
				eq(archiveTasks.id, task.id),
				inArray(archiveTasks.status, [...RETRYABLE_ARCHIVE_STATUSES]),
			),
		)
		.returning();
	const updated = rows[0];
	if (!updated) {
		const latest = await readArchiveTask(deps.db, task.id);
		if (!latest) {
			throw new ArchiveError("task_not_found", "任务不存在");
		}
		throw new ArchiveError("status_not_allowed", RETRY_NOT_ALLOWED_MESSAGE);
	}

	const jobName = updated.type === "zip" ? "archive.zip" : "archive.extract";
	try {
		await deps.queue.enqueue(
			jobName,
			{ taskId: updated.id },
			{ jobId: `${updated.type}_${updated.id}_${at.getTime()}` },
		);
	} catch {
		await markQueueUnavailable(deps, updated.id);
	}
	return updated;
}

async function readOwnedTask(
	deps: ArchiveTaskModuleDeps,
	taskId: string,
	userId: string,
): Promise<ArchiveTaskRow> {
	const task = await readArchiveTask(deps.db, taskId);
	if (!task || task.userId !== userId) {
		throw new ArchiveError("task_not_found", "任务不存在");
	}
	return task;
}
