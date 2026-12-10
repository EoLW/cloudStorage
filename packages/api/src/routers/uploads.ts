import {
	and,
	eq,
	inArray,
	storageConnections,
	uploadTasks,
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";
import { z } from "zod";

import type { Context } from "../context";
import { protectedProcedure } from "../index";
import { writeAudit } from "../lib/audit";
import {
	badRequest,
	conflict as conflictError,
	forbidden,
	notFound,
} from "../lib/errors";
import { toFileNode, toUploadTask } from "../lib/serialize";
import { sha256File, tempUploadPath } from "../lib/uploads";
import {
	isUploadError,
	type UploadError,
	uploadErrorData,
} from "../uploads/errors";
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
	// 控制面与数据面用同一组稳定码；data.uploadCode 供客户端按码分支。
	const data = uploadErrorData(error.code);
	switch (error.code) {
		case "task_not_found":
			return notFound(error.message, data);
		case "forbidden":
		case "read_only":
			return forbidden(error.message, data);
		case "lease_lost":
		case "offset_conflict":
		case "temp_missing":
			return conflictError(error.message, data);
		case "status_not_allowed":
		case "quota_exceeded":
		case "invalid_part":
			return badRequest(error.message, data);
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
		.input(
			z.object({
				id: z.string().min(1),
				/** 完成也校验租约：写入者必须仍是当前持有者。 */
				leaseId: z.string().min(1).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const node = await delegateUpload(() =>
				uploadTaskModule(context).finalize({
					taskId: input.id,
					userId: context.user.id,
					mode: "local",
					leaseId: input.leaseId,
					actorId: context.user.id,
					actorName: context.user.name,
				}),
			);
			await writeAudit(context, {
				action: "file.upload",
				resourceType: "node",
				resourceId: node.id,
				metadata: {
					name: node.name,
					size: Number(node.size),
					checksum: node.checksum,
					mode: "local",
				},
			});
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
				/** 云端直传的租约校验落在完成适配器上。 */
				leaseId: z.string().min(1).optional(),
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
			const node = await delegateUpload(() =>
				uploadTaskModule(context).finalize({
					taskId: input.id,
					userId: context.user.id,
					mode: "cloud",
					leaseId: input.leaseId,
					cloudParts: input.parts,
					actorId: context.user.id,
					actorName: context.user.name,
				}),
			);
			await writeAudit(context, {
				action: "file.upload",
				resourceType: "node",
				resourceId: node.id,
				metadata: {
					name: node.name,
					size: Number(node.size),
					checksum: node.checksum,
					mode: "cloud",
				},
			});
			return { node: toFileNode(node) };
		}),
};

export { sha256File, sha256Hex, tempUploadPath };
