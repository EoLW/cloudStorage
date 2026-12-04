import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

import {
	and,
	driveNodes,
	eq,
	inArray,
	isNotNull,
	isNull,
	lt,
	objectPlacements,
	or,
	storageConnections,
	uploadParts,
	uploadTasks,
} from "@cloudstorage/db";
import {
	generateObjectKey,
	isCloudType,
	randomToken,
	sha256Hex,
} from "@cloudstorage/storage";
import { z } from "zod";

import type { Context } from "../context";
import { protectedProcedure } from "../index";
import { newId, writeAudit } from "../lib/audit";
import { badRequest, forbidden, notFound } from "../lib/errors";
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
	getNodeById,
} from "../lib/nodes";
import { adapterForConnection, assertWritable } from "../lib/objects";
import { toFileNode, toUploadTask } from "../lib/serialize";
import {
	ensureUploadsDir,
	fileSize,
	findSiblingByName,
	removeTempUpload,
	sha256File,
	softDeleteNode,
	tempUploadPath,
} from "../lib/uploads";

const LEASE_MS = 2 * 60 * 1000;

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
	const adapter = adapterForConnection(context, connection);
	const objectKey = task.objectKey ?? generateObjectKey(extensionOf(task.name));
	const stream = createReadStream(tempPath);
	await adapter.putObject(objectKey, stream, {
		contentType: task.mimeType,
		contentLength: size,
	});

	const nodeId = newId("node");
	const now = new Date();
	try {
		await context.db.transaction(async (tx) => {
			await tx.insert(driveNodes).values({
				id: nodeId,
				parentId: task.parentId,
				parentKey: task.parentId ?? "root",
				name: task.name,
				nameNormalized: task.nameNormalized,
				type: "file",
				size,
				mimeType: task.mimeType ?? guessMimeType(task.name),
				extension: extensionOf(task.name),
				checksum,
				createdById: context.user?.id ?? null,
				createdByName: context.user?.name ?? null,
				updatedById: context.user?.id ?? null,
				updatedByName: context.user?.name ?? null,
				createdAt: now,
				updatedAt: now,
			});
			await tx.insert(objectPlacements).values({
				id: newId("plc"),
				nodeId,
				connectionId: connection.id,
				objectKey,
				size,
				checksum,
				status: "active",
				createdAt: now,
				updatedAt: now,
			});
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
	} catch (error) {
		await adapter.deleteObject(objectKey).catch(() => undefined);
		throw error;
	}
	await removeTempUpload(context.storage.rootDir, task.id);
	const node = await getNodeById(context.db, nodeId);
	if (!node) throw notFound("文件创建失败");
	await writeAudit(context, {
		action: "file.upload",
		resourceType: "node",
		resourceId: nodeId,
		metadata: { name: task.name, size, checksum, mode: "local" },
	});
	await context.queue
		.enqueue("thumbnail.generate", { nodeId })
		.catch(() => undefined);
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
			await assertWritable(context);
			const { name, normalized } = validateNodeName(input.name);
			let parentId = input.parentId ?? null;
			if (parentId) await getFolder(context.db, parentId);
			if (input.relativePath) {
				const segments = input.relativePath
					.replace(/\\/g, "/")
					.split("/")
					.map((segment) => segment.trim())
					.filter(Boolean);
				const directories = segments.slice(0, -1);
				let cursor: string | null = parentId;
				for (const directory of directories) {
					const valid = validateNodeName(directory);
					const children = await getChildren(context.db, cursor);
					const existingFolder = children.find(
						(row) =>
							row.type === "folder" && row.nameNormalized === valid.normalized,
					);
					if (existingFolder) {
						cursor = existingFolder.id;
						continue;
					}
					const folderId = newId("node");
					const now = new Date();
					await context.db.insert(driveNodes).values({
						id: folderId,
						parentId: cursor,
						parentKey: cursor ?? "root",
						name: valid.name,
						nameNormalized: valid.normalized,
						type: "folder",
						size: 0,
						createdById: context.user.id,
						createdByName: context.user.name,
						updatedById: context.user.id,
						updatedByName: context.user.name,
						createdAt: now,
						updatedAt: now,
					});
					cursor = folderId;
				}
				parentId = cursor;
			}
			const connection = await getDefaultConnection(context.db);
			if (!connection) throw notFound("尚未配置默认存储连接");
			await assertUploadAllowed(context.db, {
				connectionId: connection.id,
				size: input.size,
			});

			const policy = input.conflict ?? "keepBoth";
			const existing = await findSiblingByName(context, parentId, normalized);
			if (existing) {
				if (policy === "skip") return { skipped: true as const };
				if (policy === "overwrite") {
					await softDeleteNode(context, existing.id);
				}
			}
			let finalName = name;
			let finalNormalized = normalized;
			if (existing && policy === "keepBoth") {
				const siblings = await context.db
					.select({ nameNormalized: driveNodes.nameNormalized })
					.from(driveNodes)
					.where(
						and(
							parentId
								? eq(driveNodes.parentId, parentId)
								: isNull(driveNodes.parentId),
							isNull(driveNodes.deletedAt),
						),
					);
				finalName = appendUniqueSuffix(
					name,
					new Set(siblings.map((row) => row.nameNormalized)),
				);
				finalNormalized = validateNodeName(finalName).normalized;
			}

			const mode = isCloudType(connection.type) ? "cloud" : "local";
			const chunkSize = 4 * 1024 * 1024;
			const taskId = newId("upl");
			const objectKey = generateObjectKey(extensionOf(finalName));
			let storageUploadId: string | null = null;
			if (mode === "cloud") {
				const adapter = adapterForConnection(context, connection);
				const multipart = await adapter.createMultipart(
					objectKey,
					input.mimeType ?? null,
				);
				storageUploadId = multipart.uploadId;
			} else {
				await ensureUploadsDir(context.storage.rootDir);
			}

			const now = new Date();
			await context.db.insert(uploadTasks).values({
				id: taskId,
				userId: context.user.id,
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
				chunkSize,
				objectKey,
				storageUploadId,
				conflictPolicy: policy,
				createdAt: now,
				updatedAt: now,
			});
			const created = await context.db
				.select()
				.from(uploadTasks)
				.where(eq(uploadTasks.id, taskId))
				.limit(1);
			const row = created[0];
			if (!row) throw notFound("上传任务创建失败");
			return {
				task: toUploadTask(row, connection.type),
				mode: mode as "local" | "cloud",
				chunkSize,
				skipped: false as const,
				conflict: Boolean(existing),
				existingId: existing?.id,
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
			const task = await ownedTask(context, input.id);
			if (task.status === "completed") throw badRequest("上传任务已经完成");
			const rows = await context.db
				.update(uploadTasks)
				.set({
					status: "paused",
					leaseId: null,
					leaseExpiresAt: null,
					updatedAt: new Date(),
				})
				.where(eq(uploadTasks.id, task.id))
				.returning();
			const connection = await connectionForTask(context, task);
			const updated = rows[0] ?? { ...task, status: "paused" };
			return { task: toUploadTask(updated, connection.type) };
		}),

	resume: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const task = await ownedTask(context, input.id);
			if (task.status === "completed") throw badRequest("上传任务已经完成");
			if (task.status === "cancelled") throw badRequest("上传任务已取消");
			const rows = await context.db
				.update(uploadTasks)
				.set({ status: "resuming", error: null, updatedAt: new Date() })
				.where(eq(uploadTasks.id, task.id))
				.returning();
			const connection = await connectionForTask(context, task);
			const updated = rows[0] ?? { ...task, status: "resuming" };
			return { task: toUploadTask(updated, connection.type) };
		}),

	cancel: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const task = await ownedTask(context, input.id);
			if (task.mode === "cloud" && task.storageUploadId) {
				try {
					const connection = await connectionForTask(context, task);
					const adapter = adapterForConnection(context, connection);
					await adapter.abortMultipart(
						task.objectKey ?? "",
						task.storageUploadId,
					);
				} catch {
					// 中止失败不阻塞本地清理。
				}
			}
			await removeTempUpload(context.storage.rootDir, task.id);
			await context.db
				.delete(uploadParts)
				.where(eq(uploadParts.taskId, task.id));
			await context.db
				.update(uploadTasks)
				.set({
					status: "cancelled",
					cancelledAt: new Date(),
					updatedAt: new Date(),
				})
				.where(eq(uploadTasks.id, task.id));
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
			const task = await ownedTask(context, input.id);
			const now = new Date();
			if (input.action === "release") {
				await context.db
					.update(uploadTasks)
					.set({ leaseId: null, leaseExpiresAt: null, updatedAt: now })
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
			if (input.action === "heartbeat") {
				const rows = await context.db
					.update(uploadTasks)
					.set({
						leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
						status: "uploading",
						updatedAt: now,
					})
					.where(
						and(
							eq(uploadTasks.id, task.id),
							isNotNull(uploadTasks.leaseId),
							input.leaseId
								? eq(uploadTasks.leaseId, input.leaseId)
								: undefined,
						),
					)
					.returning();
				return {
					held: Boolean(rows[0]?.leaseId),
					leaseId: rows[0]?.leaseId ?? undefined,
					uploadedBytes: Number(rows[0]?.uploadedBytes ?? task.uploadedBytes),
				};
			}
			const rows = await context.db
				.update(uploadTasks)
				.set({
					leaseId: input.leaseId ?? randomToken(16),
					leaseExpiresAt: new Date(now.getTime() + LEASE_MS),
					status: "uploading",
					updatedAt: now,
				})
				.where(
					and(
						eq(uploadTasks.id, task.id),
						eq(uploadTasks.userId, context.user.id),
						or(
							isNull(uploadTasks.leaseId),
							lt(uploadTasks.leaseExpiresAt, now),
							input.leaseId
								? eq(uploadTasks.leaseId, input.leaseId)
								: undefined,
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
		}),

	presign: protectedProcedure
		.input(
			z.object({
				id: z.string().min(1),
				partNumbers: z.array(z.number().int().min(1).max(10000)).min(1),
			}),
		)
		.handler(async ({ input, context }) => {
			const task = await ownedTask(context, input.id);
			if (task.mode !== "cloud" || !task.storageUploadId) {
				throw badRequest("该上传任务不支持云端直传");
			}
			const connection = await connectionForTask(context, task);
			const adapter = adapterForConnection(context, connection);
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
			const connection = await connectionForTask(context, task);
			const adapter = adapterForConnection(context, connection);
			const objectKey =
				task.objectKey ?? generateObjectKey(extensionOf(task.name));
			try {
				await adapter.completeMultipart(
					objectKey,
					task.storageUploadId,
					input.parts,
				);
				const meta = await adapter.statObject(objectKey);
				if (!meta) throw badRequest("云端对象不存在，请重新上传");
				if (Number(task.size) > 0 && meta.size !== Number(task.size)) {
					throw badRequest("云端对象大小与上传任务不一致");
				}
				const object = await adapter.getObject(objectKey);
				const hash = createHash("sha256");
				for await (const chunk of object.stream) hash.update(chunk as Buffer);
				const checksum = hash.digest("hex");
				const nodeId = newId("node");
				const now = new Date();
				await context.db.transaction(async (tx) => {
					await tx.insert(driveNodes).values({
						id: nodeId,
						parentId: task.parentId,
						parentKey: task.parentId ?? "root",
						name: task.name,
						nameNormalized: task.nameNormalized,
						type: "file",
						size: meta.size,
						mimeType: task.mimeType ?? guessMimeType(task.name),
						extension: extensionOf(task.name),
						checksum,
						createdById: context.user?.id ?? null,
						createdByName: context.user?.name ?? null,
						updatedById: context.user?.id ?? null,
						updatedByName: context.user?.name ?? null,
						createdAt: now,
						updatedAt: now,
					});
					await tx.insert(objectPlacements).values({
						id: newId("plc"),
						nodeId,
						connectionId: connection.id,
						objectKey,
						size: meta.size,
						checksum,
						status: "active",
						createdAt: now,
						updatedAt: now,
					});
					await tx
						.update(uploadTasks)
						.set({
							status: "completed",
							uploadedBytes: meta.size,
							checksum,
							completedAt: now,
							leaseId: null,
							leaseExpiresAt: null,
							updatedAt: now,
						})
						.where(eq(uploadTasks.id, task.id));
				});
				const node = await getNodeById(context.db, nodeId);
				if (!node) throw notFound("文件创建失败");
				await writeAudit(context, {
					action: "file.upload",
					resourceType: "node",
					resourceId: nodeId,
					metadata: { name: task.name, size: meta.size, mode: "cloud" },
				});
				await context.queue
					.enqueue("thumbnail.generate", { nodeId })
					.catch(() => undefined);
				return { node: toFileNode(node) };
			} catch (error) {
				await adapter
					.abortMultipart(objectKey, task.storageUploadId)
					.catch(() => undefined);
				await context.db
					.update(uploadTasks)
					.set({
						status: "failed",
						error: (error as Error).message,
						updatedAt: new Date(),
					})
					.where(eq(uploadTasks.id, task.id));
				throw error;
			}
		}),
};

export { sha256File, sha256Hex, tempUploadPath };
