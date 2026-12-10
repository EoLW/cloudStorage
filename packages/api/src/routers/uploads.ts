import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

import {
	and,
	eq,
	inArray,
	storageConnections,
	uploadParts,
	uploadTasks,
} from "@cloudstorage/db";
import { generateObjectKey, sha256Hex } from "@cloudstorage/storage";
import { z } from "zod";

import type { Context } from "../context";
import { type CommitConflictPolicy, createFileSpace } from "../file-space";
import { protectedProcedure } from "../index";
import { writeAudit } from "../lib/audit";
import {
	badRequest,
	conflict as conflictError,
	forbidden,
	notFound,
} from "../lib/errors";
import { extensionOf, guessMimeType } from "../lib/names";
import { toFileNode, toUploadTask } from "../lib/serialize";
import {
	fileSize,
	removeTempUpload,
	sha256File,
	tempUploadPath,
} from "../lib/uploads";
import { isUploadError, type UploadError } from "../uploads/errors";
import {
	assertUploadLease,
	createUploadTaskModule,
	type UploadTaskModule,
} from "../uploads/index";

function uploadTaskModule(context: Context): UploadTaskModule {
	return createUploadTaskModule({
		db: context.db,
		storage: context.storage,
		queue: context.queue,
		now: context.now,
	});
}

function mapUploadError(error: UploadError) {
	switch (error.code) {
		case "task_not_found":
			return notFound(error.message);
		case "forbidden":
		case "read_only":
			return forbidden(error.message);
		case "lease_lost":
		case "offset_conflict":
		case "temp_missing":
			return conflictError(error.message);
		case "status_not_allowed":
		case "quota_exceeded":
		case "invalid_part":
			return badRequest(error.message);
	}
}

/** 模块错误在此一处映射为控制面错误，其余错误原样上抛。 */
async function delegateUpload<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (isUploadError(error)) throw mapUploadError(error);
		throw error;
	}
}

function fileSpaceFor(context: Context) {
	return createFileSpace({
		db: context.db,
		storage: context.storage,
		queue: context.queue,
		now: context.now,
	});
}

function resolveConflictPolicy(
	policy: string | null | undefined,
): CommitConflictPolicy {
	if (policy === "overwrite" || policy === "keepBoth" || policy === "skip") {
		return policy;
	}
	return "keepBoth";
}

async function ownedTask(context: Context, id: string) {
	const rows = await context.db
		.select()
		.from(uploadTasks)
		.where(eq(uploadTasks.id, id))
		.limit(1);
	const task = rows[0];
	if (!task) throw notFound("上传任务不存在");
	if (task.userId !== context.user?.id) throw forbidden("无权操作该上传任务");
	return task;
}

async function connectionForTask(
	context: Context,
	task: typeof uploadTasks.$inferSelect,
) {
	const rows = await context.db
		.select()
		.from(storageConnections)
		.where(eq(storageConnections.id, task.connectionId))
		.limit(1);
	const connection = rows[0];
	if (!connection) throw notFound("上传目标连接不存在");
	return connection;
}

async function finalizeLocalUpload(context: Context, taskId: string) {
	const task = await ownedTask(context, taskId);
	if (task.mode !== "local") throw badRequest("该任务不是本地上传");
	if (task.status === "completed") throw badRequest("上传任务已经完成");
	if (task.status === "cancelled") throw badRequest("上传任务已取消");
	const tempPath = tempUploadPath(context.storage.rootDir, task.id);
	const size = await fileSize(tempPath);
	if (size <= 0 && Number(task.size) > 0) {
		throw badRequest("尚未收到上传分片");
	}
	if (size < Number(task.size)) {
		throw badRequest("上传尚未完成，请继续上传剩余分片");
	}
	const checksum = await sha256File(tempPath);
	const connection = await connectionForTask(context, task);
	const adapter = context.storage.adapterFor(connection);
	const objectKey = task.objectKey ?? generateObjectKey(extensionOf(task.name));
	const stream = createReadStream(tempPath);
	await adapter.putObject(objectKey, stream, {
		contentType: task.mimeType,
		contentLength: size,
	});

	const fileSpace = fileSpaceFor(context);
	// commitFile 对 source.kind === "object" 在失败或 skipped 时已负责补偿清理物理对象
	const commitResult = await fileSpace.commitFile({
		parentId: task.parentId,
		name: task.name,
		mimeType: task.mimeType ?? guessMimeType(task.name),
		conflict: resolveConflictPolicy(task.conflictPolicy),
		source: {
			kind: "object",
			connectionId: connection.id,
			objectKey,
			size,
			checksum,
		},
		actorId: context.user?.id ?? null,
		actorName: context.user?.name ?? null,
	});
	const node = commitResult.skipped ? commitResult.existing : commitResult.node;
	const now = context.now();
	await context.db.transaction(async (tx) => {
		await tx
			.update(uploadTasks)
			.set({
				status: "completed",
				uploadedBytes: size,
				checksum,
				objectKey,
				completedAt: now,
				leaseId: null,
				leaseExpiresAt: null,
				updatedAt: now,
			})
			.where(eq(uploadTasks.id, task.id));
		await tx.delete(uploadParts).where(eq(uploadParts.taskId, task.id));
	});

	await removeTempUpload(context.storage.rootDir, task.id);
	await writeAudit(context, {
		action: "file.upload",
		resourceType: "node",
		resourceId: node.id,
		metadata: { name: node.name, size, checksum, mode: "local" },
	});
	return node;
}

export const uploadsRouter = {
	create: protectedProcedure
		.input(
			z.object({
				parentId: z.string().min(1).nullable(),
				name: z.string().min(1).max(255),
				size: z.number().int().min(0),
				mimeType: z.string().max(255).optional(),
				relativePath: z.string().max(2000).optional(),
				conflict: z.enum(["skip", "overwrite", "keepBoth"]).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const result = await delegateUpload(() =>
				uploadTaskModule(context).create({
					userId: context.user.id,
					actorName: context.user.name,
					parentId: input.parentId ?? null,
					name: input.name,
					size: input.size,
					mimeType: input.mimeType ?? null,
					relativePath: input.relativePath ?? null,
					conflict: input.conflict,
				}),
			);
			if (result.skipped) return { skipped: true as const };
			return {
				task: toUploadTask(result.task, result.connection.type),
				mode: result.mode,
				chunkSize: result.chunkSize,
				skipped: false as const,
				conflict: result.conflict,
				existingId: result.existingId,
			};
		}),

	list: protectedProcedure.handler(async ({ context }) => {
		const rows = await context.db
			.select()
			.from(uploadTasks)
			.where(
				and(
					eq(uploadTasks.userId, context.user.id),
					inArray(uploadTasks.status, [
						"queued",
						"uploading",
						"paused",
						"resuming",
						"processing",
						"failed",
					]),
				),
			);
		const connectionIds = [...new Set(rows.map((row) => row.connectionId))];
		const connections = connectionIds.length
			? await context.db
					.select({ id: storageConnections.id, type: storageConnections.type })
					.from(storageConnections)
					.where(inArray(storageConnections.id, connectionIds))
			: [];
		const typeMap = new Map(connections.map((row) => [row.id, row.type]));
		return {
			items: rows.map((row) =>
				toUploadTask(row, typeMap.get(row.connectionId) ?? "local"),
			),
		};
	}),

	get: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const task = await ownedTask(context, input.id);
			const connection = await connectionForTask(context, task);
			return { task: toUploadTask(task, connection.type) };
		}),

	pause: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const { task, connection } = await delegateUpload(() =>
				uploadTaskModule(context).pause({
					taskId: input.id,
					userId: context.user.id,
				}),
			);
			return { task: toUploadTask(task, connection.type) };
		}),

	resume: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const { task, connection } = await delegateUpload(() =>
				uploadTaskModule(context).resume({
					taskId: input.id,
					userId: context.user.id,
				}),
			);
			return { task: toUploadTask(task, connection.type) };
		}),

	cancel: protectedProcedure
		.input(
			z.object({
				id: z.string().min(1),
				/** 持有租约时应带上，避免旧标签页把别人正在写入的上传停掉。 */
				leaseId: z.string().min(1).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			await delegateUpload(() =>
				uploadTaskModule(context).cancel({
					taskId: input.id,
					userId: context.user.id,
					leaseId: input.leaseId,
				}),
			);
			return { ok: true as const };
		}),

	complete: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const node = await finalizeLocalUpload(context, input.id);
			return { node: toFileNode(node) };
		}),

	lease: protectedProcedure
		.input(
			z.object({
				id: z.string().min(1),
				action: z.enum(["acquire", "heartbeat", "release"]),
				/** 同一浏览器标签刷新后可用原租约恢复；不同标签不共享。 */
				leaseId: z.string().min(1).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const module = uploadTaskModule(context);
			const actor = {
				taskId: input.id,
				userId: context.user.id,
				leaseId: input.leaseId,
			};
			if (input.action === "release") {
				return delegateUpload(() => module.releaseLease(actor));
			}
			if (input.action === "heartbeat") {
				return delegateUpload(() => module.renewLease(actor));
			}
			return delegateUpload(() => module.acquireLease(actor));
		}),

	presign: protectedProcedure
		.input(
			z.object({
				id: z.string().min(1),
				partNumbers: z.array(z.number().int().min(1).max(10000)).min(1),
				/**
				 * 云端直传的分片不经过数据面，租约校验只能落在签名适配器上；
				 * 没有有效租约就不签发上传地址，保证同一时刻只有一个写入者。
				 * 字段本身可选，缺失按租约失效拒绝，成功路径的其它字段不变。
				 */
				leaseId: z.string().min(1).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const task = await ownedTask(context, input.id);
			if (task.mode !== "cloud" || !task.storageUploadId) {
				throw badRequest("该上传任务不支持云端直传");
			}
			await delegateUpload(async () => {
				assertUploadLease(task, input.leaseId ?? null, context.now());
			});
			const connection = await connectionForTask(context, task);
			const adapter = context.storage.adapterFor(connection);
			const parts = [];
			for (const partNumber of input.partNumbers) {
				const url = await adapter.presignUploadPart(
					task.objectKey ?? "",
					task.storageUploadId,
					partNumber,
					3600,
				);
				parts.push({ partNumber, url });
			}
			return { uploadId: task.storageUploadId, parts };
		}),

	completeCloud: protectedProcedure
		.input(
			z.object({
				id: z.string().min(1),
				parts: z
					.array(
						z.object({
							partNumber: z.number().int().min(1),
							etag: z.string().min(1),
						}),
					)
					.min(1),
			}),
		)
		.handler(async ({ input, context }) => {
			const task = await ownedTask(context, input.id);
			if (task.mode !== "cloud" || !task.storageUploadId) {
				throw badRequest("该上传任务不支持云端直传");
			}
			if (task.status === "completed") throw badRequest("上传任务已经完成");
			if (task.status === "cancelled") throw badRequest("上传任务已取消");
			const connection = await connectionForTask(context, task);
			const adapter = context.storage.adapterFor(connection);
			const objectKey =
				task.objectKey ?? generateObjectKey(extensionOf(task.name));
			let multipartCompleted = false;
			let commitAttempted = false;
			let metaSize = 0;
			let checksum = "";
			let commitResult: Awaited<
				ReturnType<ReturnType<typeof fileSpaceFor>["commitFile"]>
			>;
			try {
				await adapter.completeMultipart(
					objectKey,
					task.storageUploadId,
					input.parts,
				);
				multipartCompleted = true;
				const meta = await adapter.statObject(objectKey);
				if (!meta) throw badRequest("云端对象不存在，请重新上传");
				if (Number(task.size) > 0 && meta.size !== Number(task.size)) {
					throw badRequest("云端对象大小与上传任务不一致");
				}
				metaSize = meta.size;
				const object = await adapter.getObject(objectKey);
				const hash = createHash("sha256");
				for await (const chunk of object.stream) hash.update(chunk as Buffer);
				checksum = hash.digest("hex");

				commitAttempted = true;
				commitResult = await fileSpaceFor(context).commitFile({
					parentId: task.parentId,
					name: task.name,
					mimeType: task.mimeType ?? guessMimeType(task.name),
					conflict: resolveConflictPolicy(task.conflictPolicy),
					source: {
						kind: "object",
						connectionId: connection.id,
						objectKey,
						size: metaSize,
						checksum,
					},
					actorId: context.user?.id ?? null,
					actorName: context.user?.name ?? null,
				});
			} catch (error) {
				if (multipartCompleted) {
					// 若已进入 commitFile，其内部已对 source.kind === "object" 做补偿删除，避免重复删除
					if (!commitAttempted) {
						await adapter.deleteObject(objectKey).catch(() => undefined);
					}
				} else {
					await adapter
						.abortMultipart(objectKey, task.storageUploadId)
						.catch(() => undefined);
				}
				await context.db
					.update(uploadTasks)
					.set({
						status: "failed",
						error: (error as Error).message,
						updatedAt: context.now(),
					})
					.where(eq(uploadTasks.id, task.id));
				throw error;
			}

			// commitFile 已成功落库，后续任务状态更新与审计写入若失败绝不删除已提交的物理对象
			const node = commitResult.skipped
				? commitResult.existing
				: commitResult.node;
			const now = context.now();
			await context.db
				.update(uploadTasks)
				.set({
					status: "completed",
					uploadedBytes: metaSize,
					checksum,
					completedAt: now,
					leaseId: null,
					leaseExpiresAt: null,
					updatedAt: now,
				})
				.where(eq(uploadTasks.id, task.id));
			await writeAudit(context, {
				action: "file.upload",
				resourceType: "node",
				resourceId: node.id,
				metadata: { name: node.name, size: metaSize, mode: "cloud" },
			});
			return { node: toFileNode(node) };
		}),
};

export { sha256File, sha256Hex, tempUploadPath };
