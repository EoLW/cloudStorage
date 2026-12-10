import {
	and,
	type Database,
	type DriveNodeRow,
	eq,
	gt,
	isNotNull,
	isNull,
	lt,
	ne,
	or,
	type StorageConnectionRow,
	storageConnections,
	type UploadTaskRow,
	uploadTasks,
} from "@cloudstorage/db";
import {
	generateObjectKey,
	isCloudType,
	randomToken,
} from "@cloudstorage/storage";

import type { QueuePort, StorageService } from "../context";
import { createFileSpace } from "../file-space";
import { newId } from "../lib/audit";
import {
	appendUniqueSuffix,
	extensionOf,
	guessMimeType,
	validateNodeName,
} from "../lib/names";
import {
	evaluateUploadQuota,
	getChildren,
	getDefaultConnection,
	getFolder,
} from "../lib/nodes";
import { isWriteBlocked } from "../lib/objects";
import { ensureUploadsDir } from "../lib/uploads";
import {
	cleanupUploads,
	purgeUploadTemporaryData,
	type UploadCleanupMode,
	type UploadCleanupReport,
} from "./cleanup";
import { UploadError } from "./errors";
import { createUploadFinalizer, type FinalizeUploadInput } from "./finalize";
import { hasValidUploadLease, UPLOAD_LEASE_TTL_MS } from "./lease";
import {
	type AppendPartInput,
	type AppendPartResult,
	createPartAppender,
} from "./part";
import { assertNotTerminal } from "./state";

export type UploadTaskModuleDeps = {
	db: Database;
	storage: StorageService;
	queue: QueuePort;
	now: () => Date;
};

export type UploadTaskActor = {
	taskId: string;
	userId: string;
};

export type CreateUploadInput = {
	userId: string;
	actorName: string | null;
	parentId: string | null;
	name: string;
	size: number;
	mimeType?: string | null;
	relativePath?: string | null;
	conflict?: "skip" | "overwrite" | "keepBoth";
};

export type CreateUploadResult =
	| { skipped: true }
	| {
			skipped: false;
			task: UploadTaskRow;
			connection: StorageConnectionRow;
			mode: "local" | "cloud";
			chunkSize: number;
			conflict: boolean;
			existingId: string | undefined;
	  };

export type LeaseRequest = UploadTaskActor & { leaseId?: string };

export type LeaseResult = {
	held: boolean;
	leaseId?: string;
	uploadedBytes: number;
};

export type UploadTaskWithConnection = {
	task: UploadTaskRow;
	connection: StorageConnectionRow;
};

export type AppendPartRequest = UploadTaskActor & AppendPartInput;

export type UploadTaskModule = {
	create(input: CreateUploadInput): Promise<CreateUploadResult>;
	acquireLease(input: LeaseRequest): Promise<LeaseResult>;
	renewLease(input: LeaseRequest): Promise<LeaseResult>;
	releaseLease(input: LeaseRequest): Promise<LeaseResult>;
	pause(input: UploadTaskActor): Promise<UploadTaskWithConnection>;
	resume(input: UploadTaskActor): Promise<UploadTaskWithConnection>;
	cancel(input: UploadTaskActor & { leaseId?: string }): Promise<void>;
	appendPart(input: AppendPartRequest): Promise<AppendPartResult>;
	finalize(input: FinalizeUploadInput): Promise<DriveNodeRow>;
	cleanup(input?: { mode?: UploadCleanupMode }): Promise<UploadCleanupReport>;
};

const CHUNK_SIZE = 4 * 1024 * 1024;

/**
 * 上传任务模块：一次上传的创建、租约、暂停、恢复与取消只在这里判定。
 * 路由、数据面与后台任务只做协议适配，不各自判断状态。
 */
export function createUploadTaskModule(
	deps: UploadTaskModuleDeps,
): UploadTaskModule {
	const { db, storage, queue } = deps;
	const now = deps.now;
	const fileSpace = createFileSpace({ db, storage, queue, now });
	const partAppender = createPartAppender({
		db,
		rootDir: storage.rootDir,
		now,
	});
	const finalizer = createUploadFinalizer({ db, storage, now, fileSpace });

	async function ownedTask(input: UploadTaskActor): Promise<UploadTaskRow> {
		const rows = await db
			.select()
			.from(uploadTasks)
			.where(eq(uploadTasks.id, input.taskId))
			.limit(1);
		const task = rows[0];
		if (!task) {
			throw new UploadError("task_not_found", "上传任务不存在");
		}
		if (task.userId !== input.userId) {
			throw new UploadError("forbidden", "无权操作该上传任务");
		}
		return task;
	}

	async function connectionForTask(
		task: UploadTaskRow,
	): Promise<StorageConnectionRow> {
		const rows = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.id, task.connectionId))
			.limit(1);
		const connection = rows[0];
		if (!connection) {
			throw new UploadError("task_not_found", "上传目标连接不存在");
		}
		return connection;
	}

	async function create(input: CreateUploadInput): Promise<CreateUploadResult> {
		if (await isWriteBlocked(db)) {
			throw new UploadError("read_only", "文件空间正在同步，暂时处于只读状态");
		}
		const { name, normalized } = validateNodeName(input.name);

		let parentId = input.parentId ?? null;
		if (parentId) await getFolder(db, parentId);
		if (input.relativePath) {
			const segments = input.relativePath
				.replace(/\\/g, "/")
				.split("/")
				.map((segment) => segment.trim())
				.filter(Boolean);
			const directories = segments.slice(0, -1);
			if (directories.length > 0) {
				const ensured = await fileSpace.ensureFolderPath({
					parentId,
					segments: directories,
					actorId: input.userId,
					actorName: input.actorName,
				});
				parentId = ensured.folderId;
			}
		}

		const connection = await getDefaultConnection(db);
		if (!connection) {
			throw new UploadError("task_not_found", "尚未配置默认存储连接");
		}
		const quota = await evaluateUploadQuota(db, {
			connectionId: connection.id,
			size: input.size,
		});
		if (!quota.ok) {
			throw new UploadError("quota_exceeded", quota.message);
		}

		const policy = input.conflict ?? "keepBoth";
		const siblings = await getChildren(db, parentId);
		const existing =
			siblings.find((row) => row.nameNormalized === normalized) ?? null;
		if (existing && policy === "skip") {
			return { skipped: true };
		}

		let finalName = name;
		let finalNormalized = normalized;
		if (existing && policy === "keepBoth") {
			finalName = appendUniqueSuffix(
				name,
				new Set(siblings.map((row) => row.nameNormalized)),
			);
			finalNormalized = validateNodeName(finalName).normalized;
		}

		const mode = isCloudType(connection.type) ? "cloud" : "local";
		const taskId = newId("upl");
		const timestamp = now();
		const objectKey = generateObjectKey(
			extensionOf(finalName),
			timestamp.getTime(),
		);
		let storageUploadId: string | null = null;
		if (mode === "cloud") {
			const adapter = storage.adapterFor(connection);
			const multipart = await adapter.createMultipart(
				objectKey,
				input.mimeType ?? null,
			);
			storageUploadId = multipart.uploadId;
		} else {
			await ensureUploadsDir(storage.rootDir);
		}

		await db.insert(uploadTasks).values({
			id: taskId,
			userId: input.userId,
			parentId,
			connectionId: connection.id,
			name: finalName,
			nameNormalized: finalNormalized,
			relativePath: input.relativePath ?? null,
			size: input.size,
			uploadedBytes: 0,
			status: "queued",
			mimeType: input.mimeType ?? guessMimeType(finalName),
			mode,
			chunkSize: CHUNK_SIZE,
			objectKey,
			storageUploadId,
			conflictPolicy: policy,
			createdAt: timestamp,
			updatedAt: timestamp,
		});

		const created = await db
			.select()
			.from(uploadTasks)
			.where(eq(uploadTasks.id, taskId))
			.limit(1);
		const row = created[0];
		if (!row) {
			throw new UploadError("task_not_found", "上传任务创建失败");
		}
		return {
			skipped: false,
			task: row,
			connection,
			mode,
			chunkSize: CHUNK_SIZE,
			conflict: Boolean(existing),
			existingId: existing?.id,
		};
	}

	async function acquireLease(input: LeaseRequest): Promise<LeaseResult> {
		const task = await ownedTask(input);
		assertNotTerminal(task.status);
		const timestamp = now();
		const leaseId = input.leaseId ?? randomToken(16);
		const rows = await db
			.update(uploadTasks)
			.set({
				leaseId,
				leaseExpiresAt: new Date(timestamp.getTime() + UPLOAD_LEASE_TTL_MS),
				status: "uploading",
				updatedAt: timestamp,
			})
			.where(
				and(
					eq(uploadTasks.id, task.id),
					eq(uploadTasks.userId, input.userId),
					ne(uploadTasks.status, "completed"),
					ne(uploadTasks.status, "cancelled"),
					or(
						isNull(uploadTasks.leaseId),
						lt(uploadTasks.leaseExpiresAt, timestamp),
						input.leaseId ? eq(uploadTasks.leaseId, input.leaseId) : undefined,
					),
				),
			)
			.returning();
		const acquired = rows[0];
		return {
			held: Boolean(acquired),
			leaseId: acquired?.leaseId ?? undefined,
			uploadedBytes: Number(acquired?.uploadedBytes ?? task.uploadedBytes),
		};
	}

	async function renewLease(input: LeaseRequest): Promise<LeaseResult> {
		const task = await ownedTask(input);
		assertNotTerminal(task.status);
		const timestamp = now();
		const rows = await db
			.update(uploadTasks)
			.set({
				leaseExpiresAt: new Date(timestamp.getTime() + UPLOAD_LEASE_TTL_MS),
				status: "uploading",
				updatedAt: timestamp,
			})
			.where(
				and(
					eq(uploadTasks.id, task.id),
					ne(uploadTasks.status, "completed"),
					ne(uploadTasks.status, "cancelled"),
					isNotNull(uploadTasks.leaseId),
					isNotNull(uploadTasks.leaseExpiresAt),
					gt(uploadTasks.leaseExpiresAt, timestamp),
					input.leaseId ? eq(uploadTasks.leaseId, input.leaseId) : undefined,
				),
			)
			.returning();
		const renewed = rows[0];
		return {
			held: Boolean(renewed?.leaseId),
			leaseId: renewed?.leaseId ?? undefined,
			uploadedBytes: Number(renewed?.uploadedBytes ?? task.uploadedBytes),
		};
	}

	async function releaseLease(input: LeaseRequest): Promise<LeaseResult> {
		// 释放永远放行：任务已删除、不属于当前用户或已经结束时都返回成功，
		// 客户端卸载页面不会因为清理已删行而卡住；只清除自己名下的租约。
		const rows = await db
			.select()
			.from(uploadTasks)
			.where(eq(uploadTasks.id, input.taskId))
			.limit(1);
		const task = rows[0];
		if (!task || task.userId !== input.userId) {
			return { held: false, uploadedBytes: 0 };
		}
		// 只清除自己名下的租约：没有标识时只能清理已经失效的租约，
		// 否则关掉旧标签页的动作会把接管者正在用的租约一起清掉。
		if (!input.leaseId) {
			const timestamp = now();
			await db
				.update(uploadTasks)
				.set({ leaseId: null, leaseExpiresAt: null, updatedAt: timestamp })
				.where(
					and(
						eq(uploadTasks.id, task.id),
						or(
							isNull(uploadTasks.leaseId),
							lt(uploadTasks.leaseExpiresAt, timestamp),
						),
					),
				);
			return { held: false, uploadedBytes: Number(task.uploadedBytes) };
		}
		await db
			.update(uploadTasks)
			.set({ leaseId: null, leaseExpiresAt: null, updatedAt: now() })
			.where(
				and(
					eq(uploadTasks.id, task.id),
					eq(uploadTasks.leaseId, input.leaseId),
				),
			);
		return { held: false, uploadedBytes: Number(task.uploadedBytes) };
	}

	/** 暂停与恢复共用的状态迁移：终态拒绝、条件更新避免与取消竞争。 */
	async function transition(
		input: UploadTaskActor,
		patch: Partial<typeof uploadTasks.$inferInsert>,
	): Promise<UploadTaskWithConnection> {
		const task = await ownedTask(input);
		assertNotTerminal(task.status);
		const timestamp = now();
		const rows = await db
			.update(uploadTasks)
			.set({ ...patch, updatedAt: timestamp })
			.where(
				and(
					eq(uploadTasks.id, task.id),
					ne(uploadTasks.status, "completed"),
					ne(uploadTasks.status, "cancelled"),
				),
			)
			.returning();
		const updated = rows[0] ?? (await activeTask(input));
		return {
			task: updated,
			connection: await connectionForTask(updated),
		};
	}

	async function activeTask(input: UploadTaskActor): Promise<UploadTaskRow> {
		const latest = await ownedTask(input);
		assertNotTerminal(latest.status);
		return latest;
	}

	async function pause(
		input: UploadTaskActor,
	): Promise<UploadTaskWithConnection> {
		return transition(input, {
			status: "paused",
			leaseId: null,
			leaseExpiresAt: null,
		});
	}

	async function resume(
		input: UploadTaskActor,
	): Promise<UploadTaskWithConnection> {
		return transition(input, { status: "resuming", error: null });
	}

	async function cancel(
		input: UploadTaskActor & { leaseId?: string },
	): Promise<void> {
		const task = await ownedTask(input);
		if (task.status === "completed") {
			throw new UploadError("status_not_allowed", "上传任务已经完成");
		}
		// 任务正被别人持有时，旧标签页取消不能把正在写入的上传停掉；
		// 没有有效租约（暂停、排队、已过期）时取消照旧放行，所有者总能收尾。
		const timestamp = now();
		if (
			hasValidUploadLease(task, task.leaseId, timestamp) &&
			!hasValidUploadLease(task, input.leaseId, timestamp)
		) {
			throw new UploadError(
				"lease_lost",
				"上传租约不在当前页面，请先接管再取消",
			);
		}
		// 取消与过期回收共用同一份删除逻辑，避免两处各删一半。
		await purgeUploadTemporaryData(deps, task);
		await db
			.update(uploadTasks)
			.set({
				status: "cancelled",
				cancelledAt: timestamp,
				leaseId: null,
				leaseExpiresAt: null,
				uploadedBytes: 0,
				storageUploadId: null,
				updatedAt: timestamp,
			})
			.where(eq(uploadTasks.id, task.id));
	}

	/** 数据面把请求体原样交进来：状态、只读与大小校验都在模块内完成。 */
	async function appendPart(
		input: AppendPartRequest,
	): Promise<AppendPartResult> {
		const task = await ownedTask(input);
		return partAppender.append(task, input);
	}

	/** 完成流程只有一个入口：本地/云端策略分支在 finalize 单元内。 */
	async function finalize(input: FinalizeUploadInput): Promise<DriveNodeRow> {
		return finalizer.finalize(input);
	}

	/** 清理只做编排：窗口判定与删除都在清理单元里，后台进程只负责按调度调用。 */
	async function cleanup(
		input: { mode?: UploadCleanupMode } = {},
	): Promise<UploadCleanupReport> {
		return cleanupUploads(deps, input);
	}

	return {
		create,
		acquireLease,
		renewLease,
		releaseLease,
		pause,
		resume,
		cancel,
		appendPart,
		finalize,
		cleanup,
	};
}
