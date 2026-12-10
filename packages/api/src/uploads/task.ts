import {
	and,
	type Database,
	eq,
	isNotNull,
	isNull,
	lt,
	ne,
	or,
	type StorageConnectionRow,
	storageConnections,
	type UploadTaskRow,
	uploadParts,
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
	assertUploadAllowed,
	getChildren,
	getDefaultConnection,
	getFolder,
} from "../lib/nodes";
import { assertWritable } from "../lib/objects";
import { ensureUploadsDir, removeTempUpload } from "../lib/uploads";
import { UploadError } from "./errors";
import { UPLOAD_LEASE_TTL_MS } from "./lease";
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

export type LeaseResult = {
	held: boolean;
	leaseId?: string;
	uploadedBytes: number;
};

export type UploadTaskWithConnection = {
	task: UploadTaskRow;
	connection: StorageConnectionRow;
};

export type UploadTaskModule = {
	create(input: CreateUploadInput): Promise<CreateUploadResult>;
	acquireLease(
		input: UploadTaskActor & { leaseId?: string },
	): Promise<LeaseResult>;
	renewLease(
		input: UploadTaskActor & { leaseId?: string },
	): Promise<LeaseResult>;
	releaseLease(
		input: UploadTaskActor & { leaseId?: string },
	): Promise<LeaseResult>;
	pause(input: UploadTaskActor): Promise<UploadTaskWithConnection>;
	resume(input: UploadTaskActor): Promise<UploadTaskWithConnection>;
	cancel(input: UploadTaskActor): Promise<void>;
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
		await assertWritable({ db });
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
		await assertUploadAllowed(db, {
			connectionId: connection.id,
			size: input.size,
		});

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

	async function acquireLease(
		input: UploadTaskActor & { leaseId?: string },
	): Promise<LeaseResult> {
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

	async function renewLease(
		input: UploadTaskActor & { leaseId?: string },
	): Promise<LeaseResult> {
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

	async function releaseLease(
		input: UploadTaskActor & { leaseId?: string },
	): Promise<LeaseResult> {
		// 释放永远放行：客户端关闭页面时不能因为任务已结束或租约已变化而卡住。
		const task = await ownedTask(input);
		await db
			.update(uploadTasks)
			.set({ leaseId: null, leaseExpiresAt: null, updatedAt: now() })
			.where(
				input.leaseId
					? and(
							eq(uploadTasks.id, task.id),
							eq(uploadTasks.leaseId, input.leaseId),
						)
					: eq(uploadTasks.id, task.id),
			);
		return { held: false, uploadedBytes: Number(task.uploadedBytes) };
	}

	async function pause(
		input: UploadTaskActor,
	): Promise<UploadTaskWithConnection> {
		const task = await ownedTask(input);
		assertNotTerminal(task.status);
		const timestamp = now();
		const rows = await db
			.update(uploadTasks)
			.set({
				status: "paused",
				leaseId: null,
				leaseExpiresAt: null,
				updatedAt: timestamp,
			})
			.where(
				and(
					eq(uploadTasks.id, task.id),
					ne(uploadTasks.status, "completed"),
					ne(uploadTasks.status, "cancelled"),
				),
			)
			.returning();
		const updated = rows[0];
		if (!updated) {
			const latest = await ownedTask(input);
			assertNotTerminal(latest.status);
			return {
				task: latest,
				connection: await connectionForTask(latest),
			};
		}
		return {
			task: updated,
			connection: await connectionForTask(updated),
		};
	}

	async function resume(
		input: UploadTaskActor,
	): Promise<UploadTaskWithConnection> {
		const task = await ownedTask(input);
		assertNotTerminal(task.status);
		const timestamp = now();
		const rows = await db
			.update(uploadTasks)
			.set({ status: "resuming", error: null, updatedAt: timestamp })
			.where(
				and(
					eq(uploadTasks.id, task.id),
					ne(uploadTasks.status, "completed"),
					ne(uploadTasks.status, "cancelled"),
				),
			)
			.returning();
		const updated = rows[0];
		if (!updated) {
			const latest = await ownedTask(input);
			assertNotTerminal(latest.status);
			return {
				task: latest,
				connection: await connectionForTask(latest),
			};
		}
		return {
			task: updated,
			connection: await connectionForTask(updated),
		};
	}

	async function cancel(input: UploadTaskActor): Promise<void> {
		const task = await ownedTask(input);
		if (task.status === "completed") {
			throw new UploadError("status_not_allowed", "上传任务已经完成");
		}
		if (task.mode === "cloud" && task.storageUploadId) {
			try {
				const connection = await connectionForTask(task);
				const adapter = storage.adapterFor(connection);
				await adapter.abortMultipart(
					task.objectKey ?? "",
					task.storageUploadId,
				);
			} catch {
				// 中止失败不阻塞本地清理。
			}
		}
		await removeTempUpload(storage.rootDir, task.id);
		await db.delete(uploadParts).where(eq(uploadParts.taskId, task.id));
		const timestamp = now();
		await db
			.update(uploadTasks)
			.set({
				status: "cancelled",
				cancelledAt: timestamp,
				leaseId: null,
				leaseExpiresAt: null,
				updatedAt: timestamp,
			})
			.where(eq(uploadTasks.id, task.id));
	}

	return {
		create,
		acquireLease,
		renewLease,
		releaseLease,
		pause,
		resume,
		cancel,
	};
}
