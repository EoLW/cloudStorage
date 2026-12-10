import { lstat, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	and,
	type Database,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	lt,
	or,
	storageConnections,
	type UploadTaskRow,
	uploadParts,
	uploadTasks,
} from "@cloudstorage/db";

import type { StorageService } from "../context";
import {
	removeTempUpload,
	TEMP_UPLOAD_SUFFIX,
	tempUploadPath,
	uploadsDir,
} from "../lib/uploads";
import { TERMINAL_UPLOAD_STATUSES } from "./state";

/** 租约过期后再留 5 分钟宽限，才把上传中的任务判定为写入者已离开。 */
export const UPLOAD_LEASE_EXPIRED_GRACE_MS = 5 * 60 * 1000;

/** 排队、暂停、失败任务的临时分片保留 7 天。 */
export const UPLOAD_TEMP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** 终态任务行保留 30 天。 */
export const UPLOAD_TASK_ROW_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** 孤儿扫描跳过 2 小时内新建的文件，避免撞上正在进行的上传。 */
export const UPLOAD_ORPHAN_GRACE_MS = 2 * 60 * 60 * 1000;

export type UploadCleanupDeps = {
	db: Database;
	storage: StorageService;
	now: () => Date;
};

/** 清理的两种触发：后台按调度回收过期窗口，API 启动时对账一次目录。 */
export type UploadCleanupMode = "expired" | "orphans";

export type UploadCleanupReport = {
	/** 租约过期被标记失败的上传中任务数。 */
	failedExpired: number;
	/** 闲置超期、临时分片被回收的任务数。 */
	reclaimedStale: number;
	/** 终态超期、临时分片被回收的任务数。 */
	reclaimedTerminal: number;
	/** 终态超期、任务行被删除的任务数。 */
	deletedRows: number;
	/** 孤儿扫描删除的临时分片数。 */
	removedOrphans: number;
};

/** 单轮最多处理的行数：清理可重复执行，剩下的留给下一轮。 */
const CLEANUP_BATCH_SIZE = 200;

/**
 * 既不写入、也不再推进的状态。临时分片超过保留期即回收，任务行保留给管理员查看或续传；
 * resuming 与 queued 同为等待租约的中间态，没有写入者，同样按闲置处理。
 */
const IDLE_UPLOAD_STATUSES = [
	"queued",
	"resuming",
	"paused",
	"failed",
] as const;

/**
 * 回收一次上传占用的临时分片：本地临时分片、分片账本、云端未完成的分段上传。
 * 取消与过期回收共用这一份删除逻辑，重复执行不报错。
 */
export async function purgeUploadTemporaryData(
	deps: UploadCleanupDeps,
	task: UploadTaskRow,
): Promise<void> {
	await removeTempUpload(deps.storage.rootDir, task.id);
	await deps.db.delete(uploadParts).where(eq(uploadParts.taskId, task.id));
	if (task.mode === "cloud" && task.storageUploadId) {
		const rows = await deps.db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.id, task.connectionId))
			.limit(1);
		const connection = rows[0];
		if (connection) {
			try {
				await deps.storage
					.adapterFor(connection)
					.abortMultipart(task.objectKey ?? "", task.storageUploadId);
			} catch {
				// 云端分段上传会话已不存在时中止会失败，不阻塞本地回收。
			}
		}
	}
}

/**
 * 这次上传是否还占着临时分片。
 * 不能只看 uploadedBytes：写入进度是在字节落盘之后才记的，崩在两者之间时进度为 0，
 * 磁盘上却已经有半截分片。云端则以未完成的分段上传会话为准。
 */
async function hasTemporaryData(
	deps: UploadCleanupDeps,
	task: UploadTaskRow,
): Promise<boolean> {
	if (task.mode === "cloud" && task.storageUploadId) return true;
	return stat(tempUploadPath(deps.storage.rootDir, task.id))
		.then((info) => info.isFile())
		.catch(() => false);
}

/** 终态任务可能残留的临时分片：本地有写入进度，或者云端还有未完成的分段上传。 */
const HAS_TERMINAL_TEMP_DATA = or(
	gt(uploadTasks.uploadedBytes, 0),
	isNotNull(uploadTasks.storageUploadId),
);

/**
 * 第一类窗口：上传中任务按租约过期加 5 分钟宽限先标记失败。
 * 本轮只改状态，临时分片留给下一轮回收，避免与仍在写入的进程抢文件。
 */
async function failUploadsWithExpiredLease(
	deps: UploadCleanupDeps,
	now: Date,
): Promise<number> {
	const cutoff = new Date(now.getTime() - UPLOAD_LEASE_EXPIRED_GRACE_MS);
	const rows = await deps.db
		.update(uploadTasks)
		.set({
			status: "failed",
			error: "上传租约已过期，任务已标记失败",
			leaseId: null,
			leaseExpiresAt: null,
			updatedAt: now,
		})
		.where(
			and(
				eq(uploadTasks.status, "uploading"),
				// 最近还有写入说明写入者仍在，不抢文件；租约与进度都停在宽限之外才判死。
				lt(uploadTasks.updatedAt, cutoff),
				or(
					isNull(uploadTasks.leaseExpiresAt),
					lt(uploadTasks.leaseExpiresAt, cutoff),
				),
			),
		)
		.returning({ id: uploadTasks.id });
	return rows.length;
}

/**
 * 第二类窗口：排队、暂停、失败超过 7 天的任务回收临时分片，任务行保留原状态。
 * 先以条件更新认领这一行（状态与进度都没变才认领成功），再删盘：
 * 若任务在此期间被恢复并开始写入，条件更新影响 0 行，本轮就不碰它。
 */
async function reclaimIdleTemporaryData(
	deps: UploadCleanupDeps,
	now: Date,
): Promise<number> {
	const cutoff = new Date(now.getTime() - UPLOAD_TEMP_RETENTION_MS);
	const rows = await deps.db
		.select()
		.from(uploadTasks)
		.where(
			and(
				inArray(uploadTasks.status, [...IDLE_UPLOAD_STATUSES]),
				lt(uploadTasks.updatedAt, cutoff),
			),
		)
		.limit(CLEANUP_BATCH_SIZE);
	let reclaimed = 0;
	for (const row of rows) {
		const claimed = await deps.db
			.update(uploadTasks)
			.set({ uploadedBytes: 0, storageUploadId: null, updatedAt: now })
			.where(
				and(
					eq(uploadTasks.id, row.id),
					inArray(uploadTasks.status, [...IDLE_UPLOAD_STATUSES]),
					eq(uploadTasks.uploadedBytes, row.uploadedBytes),
					lt(uploadTasks.updatedAt, cutoff),
				),
			)
			.returning({ id: uploadTasks.id });
		if (claimed.length === 0) continue;
		if (!(await hasTemporaryData(deps, row))) continue;
		await purgeUploadTemporaryData(deps, row);
		reclaimed += 1;
	}
	return reclaimed;
}

/** 终态发生时间的条件：优先取完成或取消时间，两者都缺失时才退回最后更新时间。 */
function terminalOlderThan(cutoff: Date) {
	return or(
		lt(uploadTasks.completedAt, cutoff),
		lt(uploadTasks.cancelledAt, cutoff),
		and(
			isNull(uploadTasks.completedAt),
			isNull(uploadTasks.cancelledAt),
			lt(uploadTasks.updatedAt, cutoff),
		),
	);
}

/** 第三类窗口：终态临时分片保留 7 天后删除，任务行留着给管理员回看。 */
async function reclaimTerminalTemporaryData(
	deps: UploadCleanupDeps,
	now: Date,
): Promise<number> {
	const cutoff = new Date(now.getTime() - UPLOAD_TEMP_RETENTION_MS);
	const rows = await deps.db
		.select()
		.from(uploadTasks)
		.where(
			and(
				inArray(uploadTasks.status, [...TERMINAL_UPLOAD_STATUSES]),
				terminalOlderThan(cutoff),
				HAS_TERMINAL_TEMP_DATA,
			),
		)
		.limit(CLEANUP_BATCH_SIZE);
	for (const row of rows) {
		await purgeUploadTemporaryData(deps, row);
	}
	// 终态不会再产生新的进度，清完临时分片就把进度与云端会话归零，下一轮不再匹配。
	await deps.db
		.update(uploadTasks)
		.set({ uploadedBytes: 0, storageUploadId: null })
		.where(
			inArray(
				uploadTasks.id,
				rows.map((row) => row.id),
			),
		);
	return rows.length;
}

/** 第四类窗口：终态任务行保留 30 天后删除，删行前再清一次临时分片，避免留下孤儿。 */
async function deleteTerminalTaskRows(
	deps: UploadCleanupDeps,
	now: Date,
): Promise<number> {
	const cutoff = new Date(now.getTime() - UPLOAD_TASK_ROW_RETENTION_MS);
	const rows = await deps.db
		.select()
		.from(uploadTasks)
		.where(
			and(
				inArray(uploadTasks.status, [...TERMINAL_UPLOAD_STATUSES]),
				terminalOlderThan(cutoff),
			),
		)
		.limit(CLEANUP_BATCH_SIZE);
	if (!rows.length) return 0;
	for (const row of rows) {
		await purgeUploadTemporaryData(deps, row);
	}
	await deps.db.delete(uploadTasks).where(
		inArray(
			uploadTasks.id,
			rows.map((row) => row.id),
		),
	);
	return rows.length;
}

/**
 * 孤儿扫描：只删「目录里有、任务表里无」的临时分片，并跳过 2 小时内新建的文件。
 * 服务启动时跑一次，清掉崩溃后留下的残留。
 */
async function sweepOrphanTemporaryData(
	deps: UploadCleanupDeps,
): Promise<number> {
	const dir = uploadsDir(deps.storage.rootDir);
	const entries = await readdir(dir, { withFileTypes: true }).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		},
	);
	const cutoff = new Date(deps.now().getTime() - UPLOAD_ORPHAN_GRACE_MS);
	const candidates: { taskId: string; path: string }[] = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(TEMP_UPLOAD_SUFFIX)) continue;
		const taskId = entry.name.slice(0, -TEMP_UPLOAD_SUFFIX.length);
		if (!taskId) continue;
		const target = join(dir, entry.name);
		const info = await lstat(target).catch(() => null);
		if (!info?.isFile() || info.mtime > cutoff) continue;
		candidates.push({ taskId, path: target });
	}
	if (candidates.length === 0) return 0;
	const rows = await deps.db
		.select({ id: uploadTasks.id })
		.from(uploadTasks)
		.where(
			inArray(
				uploadTasks.id,
				candidates.map((candidate) => candidate.taskId),
			),
		);
	const known = new Set(rows.map((row) => row.id));
	let removed = 0;
	for (const candidate of candidates) {
		if (known.has(candidate.taskId)) continue;
		await rm(candidate.path, { force: true });
		removed += 1;
	}
	return removed;
}

/**
 * 清理入口：后台定时任务走过期窗口，API 启动时走孤儿扫描。
 * 两种模式都只删临时分片与超期任务行，重复执行幂等。
 */
export async function cleanupUploads(
	deps: UploadCleanupDeps,
	input: { mode?: UploadCleanupMode } = {},
): Promise<UploadCleanupReport> {
	if (input.mode === "orphans") {
		return {
			failedExpired: 0,
			reclaimedStale: 0,
			reclaimedTerminal: 0,
			deletedRows: 0,
			removedOrphans: await sweepOrphanTemporaryData(deps),
		};
	}
	const now = deps.now();
	const failedExpired = await failUploadsWithExpiredLease(deps, now);
	const reclaimedStale = await reclaimIdleTemporaryData(deps, now);
	const reclaimedTerminal = await reclaimTerminalTemporaryData(deps, now);
	const deletedRows = await deleteTerminalTaskRows(deps, now);
	return {
		failedExpired,
		reclaimedStale,
		reclaimedTerminal,
		deletedRows,
		removedOrphans: 0,
	};
}
