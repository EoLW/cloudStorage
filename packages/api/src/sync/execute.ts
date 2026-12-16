import type { StorageConnectionRow, SyncTaskRow } from "@cloudstorage/db";
import { and, eq, inArray, syncItems, syncTasks } from "@cloudstorage/db";

import { getConnection } from "../lib/objects";
import {
	createObjectModule,
	isObjectError,
	type ObjectModule,
} from "../objects";
import type { SyncTaskModuleDeps } from "./index";
import {
	ACTIVE_SYNC_STATUSES,
	computeSyncCounts,
	isActiveSyncStatus,
	readSyncTask,
	truncateTaskError,
} from "./state";

type SyncItemRow = typeof syncItems.$inferSelect;

const CONNECTION_MISSING_ERROR = "同步连接不存在";
const PARTIAL_FAILURE_ERROR = "部分文件同步失败，请查看逐项诊断";
const TARGET_CHECKSUM_MISMATCH_ERROR = "目标对象校验和不一致，未自动覆盖";
const COPY_CHECKSUM_MISMATCH_ERROR = "复制后校验和不一致";

type ItemOutcome = {
	status: "copied" | "conflict" | "failed";
	error: string | null;
};

/** 连接缺失：任务置 failed，正常返回当前行；条件更新避免覆盖并发终态。 */
async function markConnectionMissing(
	deps: SyncTaskModuleDeps,
	taskId: string,
): Promise<SyncTaskRow | null> {
	const at = deps.now();
	const rows = await deps.db
		.update(syncTasks)
		.set({
			status: "failed",
			error: CONNECTION_MISSING_ERROR,
			updatedAt: at,
			finishedAt: at,
		})
		.where(
			and(
				eq(syncTasks.id, taskId),
				inArray(syncTasks.status, [...ACTIVE_SYNC_STATUSES]),
			),
		)
		.returning();
	if (rows[0]) return rows[0];
	return readSyncTask(deps.db, taskId);
}

/**
 * 单个条目的对象语义：
 * - 目标对象已存在：有校验和时读目标流式哈希比较，不一致记冲突且不覆盖、不登记放置；
 *   一致或源无校验和时复用目标对象并幂等登记放置。
 * - 目标对象不存在：读取源对象（缺失抛错由调用方记为条目失败），流式写入目标并取实际哈希；
 *   源有校验和且实际哈希不一致记冲突（目标已有写入内容），否则登记放置。
 */
async function processItem(
	objects: ObjectModule,
	item: SyncItemRow,
	source: StorageConnectionRow,
	target: StorageConnectionRow,
): Promise<ItemOutcome> {
	const targetStat = await objects.statObjectByKey(target.id, item.objectKey);
	if (targetStat) {
		if (item.checksum) {
			const existing = await objects.readObjectByKey(target.id, item.objectKey);
			const existingHash = await objects.hashStream(existing.stream);
			if (existingHash !== item.checksum) {
				return { status: "conflict", error: TARGET_CHECKSUM_MISMATCH_ERROR };
			}
		}
		await objects.ensureTargetPlacement({
			nodeId: item.nodeId,
			connectionId: target.id,
			objectKey: item.objectKey,
			size: targetStat.size,
			checksum: item.checksum,
		});
		return { status: "copied", error: null };
	}

	const sourceObject = await objects.readObjectByKey(source.id, item.objectKey);
	const written = await objects.writeObject({
		connectionId: target.id,
		objectKey: item.objectKey,
		body: sourceObject.stream,
		contentLength: sourceObject.size,
	});
	if (item.checksum && written.checksum !== item.checksum) {
		return { status: "conflict", error: COPY_CHECKSUM_MISMATCH_ERROR };
	}
	await objects.ensureTargetPlacement({
		nodeId: item.nodeId,
		connectionId: target.id,
		objectKey: item.objectKey,
		size: sourceObject.size,
		checksum: item.checksum,
	});
	return { status: "copied", error: null };
}

/** 从数据库条目状态重算计数与进度并写回任务列（不改状态、错误与完成时间）。 */
async function refreshCounts(
	deps: SyncTaskModuleDeps,
	taskId: string,
	total: number,
): Promise<void> {
	const counts = await computeSyncCounts(deps.db, taskId, total);
	await deps.db
		.update(syncTasks)
		.set({
			completed: counts.completed,
			failed: counts.failed,
			conflicts: counts.conflicts,
			progress: counts.progress,
			updatedAt: deps.now(),
		})
		.where(eq(syncTasks.id, taskId));
}

/**
 * 整任务执行入口：仅 queued/running 进入执行；queued 条件更新为 running，
 * 其余状态原样返回。每个条目边界重读任务状态，暂停或取消立即停止后续条目。
 *
 * - 任一条目对象读写/校验/放置异常记为条目失败（错误截断 500），业务失败不抛。
 * - 数据库等基础设施异常向上抛出，交给队列现有重试策略。
 * - 计数每次从条目状态重算；收尾只在任务仍处于 queued/running 时写终态，
 *   绝不把 paused/cancelled 覆盖为 completed。
 */
export async function executeSyncTask(
	deps: SyncTaskModuleDeps,
	taskId: string,
): Promise<SyncTaskRow | null> {
	const initial = await readSyncTask(deps.db, taskId);
	if (!initial) return null;
	if (!isActiveSyncStatus(initial.status)) return initial;

	let current = initial;
	if (initial.status === "queued") {
		const at = deps.now();
		const rows = await deps.db
			.update(syncTasks)
			.set({ status: "running", updatedAt: at })
			.where(and(eq(syncTasks.id, taskId), eq(syncTasks.status, "queued")))
			.returning();
		const running = rows[0];
		if (!running) {
			// 条件更新未命中：并发下已被暂停/取消/收尾，重读返回当前行。
			return readSyncTask(deps.db, taskId);
		}
		current = running;
	}

	const source = await getConnection(deps.db, current.sourceConnectionId);
	const target = await getConnection(deps.db, current.targetConnectionId);
	if (!source || !target) {
		return markConnectionMissing(deps, taskId);
	}

	const objects = createObjectModule({
		db: deps.db,
		storage: deps.storage,
		now: deps.now,
	});
	const total = current.total;
	const items = await deps.db
		.select()
		.from(syncItems)
		.where(and(eq(syncItems.taskId, taskId), eq(syncItems.status, "pending")))
		.orderBy(syncItems.createdAt, syncItems.id);

	for (const item of items) {
		// 条目边界重读：暂停、取消或已进入终态时立即停止后续条目。
		const latest = await readSyncTask(deps.db, taskId);
		if (!latest || !isActiveSyncStatus(latest.status)) break;

		let outcome: ItemOutcome;
		try {
			outcome = await processItem(objects, item, source, target);
		} catch (error) {
			// 仅对象模块的业务失败（ObjectError）记为条目失败；数据库等基础设施异常上抛给队列。
			if (!isObjectError(error)) throw error;
			outcome = { status: "failed", error: truncateTaskError(error) };
		}
		await deps.db
			.update(syncItems)
			.set({
				status: outcome.status,
				error: outcome.error,
				updatedAt: deps.now(),
			})
			.where(eq(syncItems.id, item.id));
		await refreshCounts(deps, taskId, total);
	}

	const latest = await readSyncTask(deps.db, taskId);
	if (!latest) return null;
	const counts = await computeSyncCounts(deps.db, taskId, total);
	const at = deps.now();

	if (latest.status === "cancelled") {
		// 收尾遇到已取消：保持 cancelled 原样返回，不覆盖为 completed/failed。
		return latest;
	}
	if (latest.status === "paused") {
		// 暂停：只写回重算的计数/进度，不改状态、不写 finishedAt。
		const rows = await deps.db
			.update(syncTasks)
			.set({
				completed: counts.completed,
				failed: counts.failed,
				conflicts: counts.conflicts,
				progress: counts.progress,
				updatedAt: at,
			})
			.where(and(eq(syncTasks.id, taskId), eq(syncTasks.status, "paused")))
			.returning();
		if (rows[0]) return rows[0];
		return readSyncTask(deps.db, taskId);
	}

	const failed = counts.failed > 0;
	const rows = await deps.db
		.update(syncTasks)
		.set({
			status: failed ? "failed" : "completed",
			completed: counts.completed,
			failed: counts.failed,
			conflicts: counts.conflicts,
			progress: failed ? counts.progress : 100,
			error: failed ? PARTIAL_FAILURE_ERROR : null,
			updatedAt: at,
			finishedAt: at,
		})
		.where(
			and(
				eq(syncTasks.id, taskId),
				inArray(syncTasks.status, [...ACTIVE_SYNC_STATUSES]),
			),
		)
		.returning();
	if (rows[0]) return rows[0];
	// 收尾条件未命中：并发下已被暂停/取消/收尾，绝不覆盖终态，重读返回当前行。
	return readSyncTask(deps.db, taskId);
}
