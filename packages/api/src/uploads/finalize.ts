import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

import {
	and,
	asc,
	type Database,
	type DriveNodeRow,
	eq,
	isNull,
	storageConnections,
	uploadParts,
	uploadTasks,
} from "@cloudstorage/db";
import { generateObjectKey, sha256File } from "@cloudstorage/storage";

import type { StorageService } from "../context";
import type { CommitConflictPolicy, createFileSpace } from "../file-space";
import { extensionOf, guessMimeType } from "../lib/names";
import { evaluateUploadQuota } from "../lib/nodes";
import { isWriteBlocked } from "../lib/objects";
import { isUploadError, UploadError } from "./errors";
import { assertUploadLease } from "./lease";
import { assertWritableStatus } from "./state";
import { removeTempUpload, tempUploadPath } from "./temp";

export type CloudUploadPart = { partNumber: number; etag: string };

export type FinalizeUploadInput = {
	taskId: string;
	userId: string;
	/** 期望的任务形态：本地临时分片或云端分段上传。由线缆适配器指定。 */
	mode: "local" | "cloud";
	/** 完成也校验租约：写入者必须仍是当前持有者。 */
	leaseId?: string | null;
	/** 云端直传完成后提交的分片清单；本地任务不需要。 */
	cloudParts?: CloudUploadPart[];
	actorId?: string | null;
	actorName?: string | null;
};

export type FinalizeUploadDeps = {
	db: Database;
	storage: StorageService;
	now: () => Date;
	fileSpace: ReturnType<typeof createFileSpace>;
};

export type UploadFinalizer = {
	finalize(input: FinalizeUploadInput): Promise<DriveNodeRow>;
};

function resolveConflictPolicy(
	policy: string | null | undefined,
): CommitConflictPolicy {
	if (policy === "overwrite" || policy === "keepBoth" || policy === "skip") {
		return policy;
	}
	return "keepBoth";
}

function invalidPart(message: string): UploadError {
	return new UploadError("invalid_part", message);
}

function emptySha256(): string {
	return createHash("sha256").digest("hex");
}

/** 按落库的 offset/size 从临时文件重算一片的 sha256，不信任客户端上报值。 */
function sha256Range(
	path: string,
	offset: number,
	size: number,
): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		const hash = createHash("sha256");
		const stream = createReadStream(path, {
			start: offset,
			end: offset + size - 1,
		});
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("end", () => resolvePromise(hash.digest("hex")));
		stream.on("error", reject);
	});
}

/** 云端分片清单同样要求从 1 连续；顺序即写入顺序。 */
function orderedCloudParts(
	parts: CloudUploadPart[] | undefined,
): CloudUploadPart[] {
	if (!parts || parts.length === 0) {
		throw invalidPart("缺少云端分片清单，请重新上传");
	}
	const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
	for (const [index, part] of sorted.entries()) {
		if (part.partNumber !== index + 1) {
			throw invalidPart("云端分片序号不连续，请重新上传全部分片");
		}
		if (!part.etag) {
			throw invalidPart("云端分片缺少 ETag，请重新上传该分片");
		}
	}
	return sorted;
}

/**
 * 完成流程的唯一入口：本地与云端只在「取实际大小」与「写对象」处分支，
 * 状态、租约、账本与配额判定都在这里完成。
 */
export function createUploadFinalizer(
	deps: FinalizeUploadDeps,
): UploadFinalizer {
	const { db, storage, fileSpace, now } = deps;

	async function finalize(input: FinalizeUploadInput): Promise<DriveNodeRow> {
		const task = await ownedTask(input);
		if (task.mode !== input.mode) {
			throw invalidPart(
				input.mode === "local"
					? "该任务不是本地上传"
					: "该上传任务不支持云端直传",
			);
		}
		assertWritableStatus(task.status);
		assertUploadLease(task, input.leaseId ?? null, now());
		if (await isWriteBlocked(db)) {
			throw new UploadError("read_only", "文件空间正在同步，暂时处于只读状态");
		}

		const connection = await connectionForTask(task);
		const node =
			task.mode === "local"
				? await finalizeLocal(task, connection, input)
				: await finalizeCloud(task, connection, input);
		return node;
	}

	async function ownedTask(input: FinalizeUploadInput) {
		const rows = await db
			.select()
			.from(uploadTasks)
			.where(eq(uploadTasks.id, input.taskId))
			.limit(1);
		const task = rows[0];
		if (!task) throw new UploadError("task_not_found", "上传任务不存在");
		if (task.userId !== input.userId) {
			throw new UploadError("forbidden", "无权操作该上传任务");
		}
		return task;
	}

	async function connectionForTask(task: typeof uploadTasks.$inferSelect) {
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

	/**
	 * 本地与云端共用的提交动作：物理对象已经就位，只差把节点、落位与冲突策略落库。
	 * 冲突策略、来源与操作者都来自任务与完成输入，两个分支不再各写一份。
	 */
	async function commitUploadedObject(input: {
		task: typeof uploadTasks.$inferSelect;
		connectionId: string;
		objectKey: string;
		size: number;
		checksum: string;
		actorId: string | null;
		actorName: string | null;
	}): Promise<DriveNodeRow> {
		const committed = await fileSpace.commitFile({
			parentId: input.task.parentId,
			name: input.task.name,
			mimeType: input.task.mimeType ?? guessMimeType(input.task.name),
			conflict: resolveConflictPolicy(input.task.conflictPolicy),
			source: {
				kind: "object",
				connectionId: input.connectionId,
				objectKey: input.objectKey,
				size: input.size,
				checksum: input.checksum,
			},
			actorId: input.actorId,
			actorName: input.actorName,
		});
		return committed.skipped ? committed.existing : committed.node;
	}

	/**
	 * 写对象前重读任务行：入口校验到真正写对象之间还要读账本、算配额、解析连接，
	 * 期间租约可能过期或被别的写入者接管、任务可能被取消或暂停。
	 * 这里用同一套判据再拦一次，租约已失效时一个对象都不写。
	 */
	async function reassertWritable(
		taskId: string,
		leaseId: string | null,
	): Promise<void> {
		const rows = await db
			.select()
			.from(uploadTasks)
			.where(eq(uploadTasks.id, taskId))
			.limit(1);
		const current = rows[0];
		if (!current) {
			throw new UploadError("task_not_found", "上传任务不存在");
		}
		assertWritableStatus(current.status);
		assertUploadLease(current, leaseId, now());
	}

	/**
	 * 本地完成：临时文件总长必须严格等于声明大小，账本必须从 1 连续、
	 * 偏移逐片衔接、逐片校验和与文件内容一致。0 字节任务允许没有临时文件与账本，
	 * 按空对象完成（这是唯一不要求分片的边界）。
	 */
	async function finalizeLocal(
		task: typeof uploadTasks.$inferSelect,
		connection: typeof storageConnections.$inferSelect,
		input: FinalizeUploadInput,
	): Promise<DriveNodeRow> {
		const declaredSize = Number(task.size);
		const path = tempUploadPath(storage.rootDir, task.id);
		const info = await stat(path).catch(() => null);
		const tempPresent = info?.isFile() ?? false;
		if (!tempPresent && declaredSize > 0) {
			await resetLocalProgress(
				task.id,
				input.leaseId ?? null,
				Number(task.uploadedBytes),
			);
			throw new UploadError(
				"temp_missing",
				"服务器临时分片已丢失，请重新开始上传",
			);
		}
		const actualSize = tempPresent && info ? info.size : 0;
		if (actualSize !== declaredSize) {
			throw invalidPart("上传数据长度与任务声明大小不一致，请重新上传剩余分片");
		}
		const checksum = await validateLocalLedger(
			task.id,
			path,
			actualSize,
			tempPresent,
		);
		await assertQuota(connection.id, actualSize);

		const adapter = storage.adapterFor(connection);
		const objectKey =
			task.objectKey ?? generateObjectKey(extensionOf(task.name));
		await reassertWritable(task.id, input.leaseId ?? null);
		let objectWritten = false;
		let node: DriveNodeRow;
		try {
			await adapter.putObject(
				objectKey,
				actualSize > 0 ? createReadStream(path) : Buffer.alloc(0),
				{ contentType: task.mimeType, contentLength: actualSize },
			);
			objectWritten = true;
			node = await commitUploadedObject({
				task,
				connectionId: connection.id,
				objectKey,
				size: actualSize,
				checksum,
				actorId: input.actorId ?? null,
				actorName: input.actorName ?? null,
			});
		} catch (error) {
			// commitFile 对 source.kind === "object" 自身也会补偿；这里再删一次保证
			// 「对象已写入但提交失败」不会留下孤儿，deleteObject 必须幂等。
			if (objectWritten) {
				await adapter.deleteObject(objectKey).catch(() => undefined);
			}
			throw error;
		}

		await markCompleted(task.id, {
			actualSize,
			checksum,
			objectKey,
		});
		await removeTempUpload(storage.rootDir, task.id);
		return node;
	}

	/**
	 * 云端完成：分段清单从 1 连续，合并后的实际大小必须严格等于声明大小。
	 * 配额在合并前按声明大小预检——云端实际大小随后被强制等于声明值，因此等价于
	 * 按实际大小复核，同时保证超限时分段会话仍可续传。
	 */
	async function finalizeCloud(
		task: typeof uploadTasks.$inferSelect,
		connection: typeof storageConnections.$inferSelect,
		input: FinalizeUploadInput,
	): Promise<DriveNodeRow> {
		if (!task.storageUploadId) {
			throw invalidPart("该上传任务不支持云端直传");
		}
		const storageUploadId = task.storageUploadId;
		const parts = orderedCloudParts(input.cloudParts);
		const declaredSize = Number(task.size);
		await assertQuota(connection.id, declaredSize);

		const adapter = storage.adapterFor(connection);
		const objectKey =
			task.objectKey ?? generateObjectKey(extensionOf(task.name));
		await reassertWritable(task.id, input.leaseId ?? null);
		let multipartCompleted = false;
		let node: DriveNodeRow;
		let actualSize = 0;
		let checksum = "";
		try {
			await adapter.completeMultipart(objectKey, storageUploadId, parts);
			multipartCompleted = true;
			const meta = await adapter.statObject(objectKey);
			if (!meta) throw invalidPart("云端对象不存在，请重新上传");
			if (meta.size !== declaredSize) {
				throw invalidPart("云端对象大小与上传任务不一致，请重新上传");
			}
			actualSize = meta.size;
			const object = await adapter.getObject(objectKey);
			const hash = createHash("sha256");
			for await (const chunk of object.stream) hash.update(chunk as Buffer);
			checksum = hash.digest("hex");

			node = await commitUploadedObject({
				task,
				connectionId: connection.id,
				objectKey,
				size: actualSize,
				checksum,
				actorId: input.actorId ?? null,
				actorName: input.actorName ?? null,
			});
		} catch (error) {
			if (multipartCompleted) {
				// 合并已发生：删除已写入对象；commitFile 也可能删过一次，删除必须幂等。
				await adapter.deleteObject(objectKey).catch(() => undefined);
			} else {
				// 合并失败：旧分段会话已经不可用，先中止再换新会话。
				await adapter
					.abortMultipart(objectKey, storageUploadId)
					.catch(() => undefined);
			}
			// 会话已失效：换新会话并把进度归零，下一次重传才能真的前进。
			await resetCloudUpload(
				task.id,
				adapter,
				objectKey,
				task.mimeType,
				input.leaseId ?? null,
			);
			// 清理与重置已经完成；上传类错误保留原码，客户端才能区分只读、配额等可读类别，
			// 其余（网络、存储驱动、未知异常）仍按「云端上传已失效」处理。
			if (isUploadError(error)) throw error;
			throw new UploadError(
				"temp_missing",
				"云端上传已失效，已重置，请重新上传",
			);
		}

		await markCompleted(task.id, { actualSize, checksum, objectKey });
		return node;
	}

	async function validateLocalLedger(
		taskId: string,
		path: string,
		actualSize: number,
		tempPresent: boolean,
	): Promise<string> {
		const parts = await db
			.select()
			.from(uploadParts)
			.where(eq(uploadParts.taskId, taskId))
			.orderBy(asc(uploadParts.partNumber));
		if (actualSize === 0) {
			if (parts.length > 0) {
				throw invalidPart("分片账本与临时文件不一致，请重新开始上传");
			}
			return emptySha256();
		}
		if (!tempPresent) {
			throw new UploadError(
				"temp_missing",
				"服务器临时分片已丢失，请重新开始上传",
			);
		}
		if (parts.length === 0) {
			throw invalidPart("尚未收到上传分片，请重新上传");
		}

		let expectedOffset = 0;
		for (const [index, part] of parts.entries()) {
			if (part.partNumber !== index + 1) {
				throw invalidPart("分片序号不连续，请重新上传缺少的分片");
			}
			const offset = Number(part.offset);
			const size = Number(part.size);
			if (offset !== expectedOffset) {
				throw invalidPart(
					"分片偏移不连续，存在缺片或乱序，请重新上传缺少或乱序的分片",
				);
			}
			if (!Number.isInteger(size) || size <= 0) {
				throw invalidPart("分片大小不合法，请重新上传该分片");
			}
			if (!part.checksum) {
				throw invalidPart("分片缺少服务端校验和，请重新上传该分片");
			}
			expectedOffset += size;
		}
		if (expectedOffset !== actualSize) {
			throw invalidPart("分片总长与临时文件不一致，请重新上传剩余分片");
		}

		for (const part of parts) {
			const digest = await sha256Range(
				path,
				Number(part.offset),
				Number(part.size),
			);
			if (digest !== part.checksum?.toLowerCase()) {
				throw invalidPart("分片校验和不一致，请重新上传该分片");
			}
		}
		return sha256File(path);
	}

	async function assertQuota(
		connectionId: string,
		size: number,
	): Promise<void> {
		const quota = await evaluateUploadQuota(db, { connectionId, size });
		if (!quota.ok) {
			throw new UploadError("quota_exceeded", quota.message);
		}
	}

	/**
	 * 本地临时数据丢失：条件更新把进度与账本一起归零，下一次从 0 重传才能前进。
	 * 条件落空说明租约或进度已被别的写入者改动，此时不动账本，照旧按缺失拒绝。
	 */
	async function resetLocalProgress(
		taskId: string,
		leaseId: string | null,
		expectedBytes: number,
	): Promise<void> {
		const reset = await db
			.update(uploadTasks)
			.set({ uploadedBytes: 0, updatedAt: now() })
			.where(
				and(
					eq(uploadTasks.id, taskId),
					eq(uploadTasks.status, "uploading"),
					leaseId === null
						? isNull(uploadTasks.leaseId)
						: eq(uploadTasks.leaseId, leaseId),
					eq(uploadTasks.uploadedBytes, expectedBytes),
				),
			)
			.returning({ id: uploadTasks.id });
		if (reset.length === 0) return;
		await db.delete(uploadParts).where(eq(uploadParts.taskId, taskId));
	}

	/**
	 * 云端会话失效：新建分段会话并把任务退回可重传状态（进度归零）。
	 * 新会话创建失败时置空，让下一次完成明确按不支持云端直传拒绝。
	 */
	async function resetCloudUpload(
		taskId: string,
		adapter: ReturnType<StorageService["adapterFor"]>,
		objectKey: string,
		mimeType: string | null,
		leaseId: string | null,
	): Promise<void> {
		const multipart = await adapter
			.createMultipart(objectKey, mimeType)
			.catch(() => null);
		try {
			// 只重置仍然由当前租约持有的上传中任务：期间若被取消，不能把终态改回上传中。
			const reset = await db
				.update(uploadTasks)
				.set({
					uploadedBytes: 0,
					storageUploadId: multipart?.uploadId ?? null,
					error: null,
					updatedAt: now(),
				})
				.where(
					and(
						eq(uploadTasks.id, taskId),
						eq(uploadTasks.status, "uploading"),
						leaseId === null
							? isNull(uploadTasks.leaseId)
							: eq(uploadTasks.leaseId, leaseId),
					),
				)
				.returning({ id: uploadTasks.id });
			if (reset.length === 0 && multipart) {
				// 任务已被别人改动，新会话没有主人，避免留下无引用的分段上传。
				await adapter
					.abortMultipart(objectKey, multipart.uploadId)
					.catch(() => undefined);
			}
		} catch (error) {
			if (multipart) {
				await adapter
					.abortMultipart(objectKey, multipart.uploadId)
					.catch(() => undefined);
			}
			throw error;
		}
	}

	/** 提交成功之后才标记完成；这一步失败不删除已经提交的物理对象。 */
	async function markCompleted(
		taskId: string,
		input: { actualSize: number; checksum: string; objectKey: string },
	) {
		const timestamp = now();
		// 任务状态与分片账本必须一起生效：完成之后账本不能再残留。
		await db.transaction(async (tx) => {
			await tx
				.update(uploadTasks)
				.set({
					status: "completed",
					uploadedBytes: input.actualSize,
					checksum: input.checksum,
					objectKey: input.objectKey,
					completedAt: timestamp,
					leaseId: null,
					leaseExpiresAt: null,
					error: null,
					updatedAt: timestamp,
				})
				.where(eq(uploadTasks.id, taskId));
			await tx.delete(uploadParts).where(eq(uploadParts.taskId, taskId));
		});
	}

	return { finalize };
}
