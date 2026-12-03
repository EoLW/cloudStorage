import {
	and,
	driveNodes,
	eq,
	inArray,
	isNull,
	objectPlacements,
	storageConnections,
	syncItems,
	syncTasks,
	uploadTasks,
} from "@cloudstorage/db";
import {
	createStorageAdapter,
	encryptSecret,
	maskAccessKey,
	type StorageTestResult,
	sanitizeBasePath,
} from "@cloudstorage/storage";
import { z } from "zod";

import type { Context } from "../context";
import { founderProcedure, protectedProcedure } from "../index";
import { newId, writeAudit } from "../lib/audit";
import { badRequest, conflict, internalError, notFound } from "../lib/errors";
import { getStorageUsage } from "../lib/nodes";
import { getConnection, isWriteBlocked } from "../lib/objects";
import { toStorageConnectionInfo, toSyncTaskInfo } from "../lib/serialize";

const connectionInputSchema = z.object({
	name: z.string().trim().min(1).max(100),
	type: z.enum(["local", "s3", "cos", "oss"]),
	basePath: z.string().max(1024).optional(),
	bucket: z.string().max(255).nullable().optional(),
	region: z.string().max(100).nullable().optional(),
	endpoint: z.string().max(500).nullable().optional(),
	accessKeyId: z.string().max(500).nullable().optional(),
	secretAccessKey: z.string().max(1000).nullable().optional(),
	forcePathStyle: z.boolean().optional(),
	quotaBytes: z.number().int().min(0).nullable().optional(),
	enabled: z.boolean().optional(),
});

function validateCloudInput(
	input: z.infer<typeof connectionInputSchema>,
): void {
	if (input.type === "local") return;
	if (!input.bucket) throw badRequest("云连接必须填写 Bucket");
	if (!input.endpoint) throw badRequest("云连接必须填写 Endpoint");
	if (!input.accessKeyId || !input.secretAccessKey) {
		throw badRequest("云连接必须填写 Access Key 和 Secret Key");
	}
}

function buildTestConfig(
	context: Context,
	input: z.infer<typeof connectionInputSchema>,
) {
	if (input.type === "local") {
		return {
			type: "local" as const,
			basePath: "",
			rootDir: context.storage.rootDir,
		};
	}
	return {
		type: input.type,
		basePath: sanitizeBasePath(input.basePath),
		bucket: input.bucket,
		region: input.region,
		endpoint: input.endpoint,
		accessKeyId: input.accessKeyId,
		secretAccessKey: input.secretAccessKey,
		forcePathStyle: input.forcePathStyle ?? false,
	};
}

async function enqueueSync(context: Context, taskId: string): Promise<void> {
	try {
		await context.queue.enqueue(
			"sync.run",
			{ taskId },
			{ jobId: `sync_${taskId}` },
		);
	} catch {
		await context.db
			.update(syncTasks)
			.set({
				status: "failed",
				error: "后台任务队列不可用，请检查 Redis",
				updatedAt: new Date(),
				finishedAt: new Date(),
			})
			.where(eq(syncTasks.id, taskId));
		throw internalError("后台任务队列不可用，请检查 Redis 配置");
	}
}

export const storageRouter = {
	list: protectedProcedure.handler(async ({ context }) => {
		const rows = await context.db.select().from(storageConnections);
		const usage = await getStorageUsage(context.db);
		return {
			items: rows.map(toStorageConnectionInfo),
			usage,
		};
	}),

	create: founderProcedure
		.input(connectionInputSchema)
		.handler(async ({ input, context }) => {
			validateCloudInput(input);
			const existing = await context.db.select().from(storageConnections);
			if (
				input.type === "local" &&
				existing.some((row) => row.type === "local")
			) {
				throw conflict("本地存储连接已存在，且只允许一个本地连接");
			}
			if (existing.some((row) => row.name === input.name)) {
				throw conflict("连接名称已存在");
			}
			const isFirst = existing.length === 0;
			const credentialsEncrypted =
				input.type === "local" || !input.accessKeyId || !input.secretAccessKey
					? null
					: encryptSecret(
							JSON.stringify({
								accessKeyId: input.accessKeyId,
								secretAccessKey: input.secretAccessKey,
							}),
							context.env.STORAGE_ENCRYPTION_KEY,
						);
			const now = new Date();
			const id = newId("conn");
			await context.db.insert(storageConnections).values({
				id,
				name: input.name,
				type: input.type,
				isDefault: isFirst,
				basePath:
					input.type === "local" ? "storage" : sanitizeBasePath(input.basePath),
				bucket: input.type === "local" ? null : (input.bucket ?? null),
				region: input.type === "local" ? null : (input.region ?? null),
				endpoint: input.type === "local" ? null : (input.endpoint ?? null),
				accessKeyMasked:
					input.type === "local"
						? null
						: maskAccessKey(input.accessKeyId ?? null),
				credentialsEncrypted,
				forcePathStyle: input.forcePathStyle ?? false,
				quotaBytes: input.quotaBytes ?? null,
				enabled: input.enabled ?? true,
				createdAt: now,
				updatedAt: now,
			});
			await writeAudit(context, {
				action: "storage.create",
				resourceType: "storage_connection",
				resourceId: id,
				metadata: { name: input.name, type: input.type },
			});
			const row = await getConnection(context.db, id);
			if (!row) throw notFound("连接创建失败");
			return { connection: toStorageConnectionInfo(row) };
		}),

	update: founderProcedure
		.input(connectionInputSchema.partial().extend({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const existing = await getConnection(context.db, input.id);
			if (!existing) throw notFound("存储连接不存在");
			const update: Partial<typeof storageConnections.$inferInsert> = {
				updatedAt: new Date(),
			};
			if (input.name !== undefined) update.name = input.name;
			if (input.basePath !== undefined) {
				update.basePath =
					existing.type === "local"
						? "storage"
						: sanitizeBasePath(input.basePath);
			}
			if (input.bucket !== undefined) update.bucket = input.bucket;
			if (input.region !== undefined) update.region = input.region;
			if (input.endpoint !== undefined) update.endpoint = input.endpoint;
			if (input.forcePathStyle !== undefined)
				update.forcePathStyle = input.forcePathStyle;
			if (input.quotaBytes !== undefined) update.quotaBytes = input.quotaBytes;
			if (input.enabled !== undefined) update.enabled = input.enabled;
			if (
				input.accessKeyId !== undefined ||
				input.secretAccessKey !== undefined
			) {
				if (existing.type === "local")
					throw badRequest("本地连接不需要访问密钥");
				const accessKeyId = input.accessKeyId ?? "";
				const secret = input.secretAccessKey ?? "";
				if (!accessKeyId || !secret) {
					throw badRequest("更新云凭据时必须同时提供 Access Key 和 Secret Key");
				}
				update.accessKeyMasked = maskAccessKey(accessKeyId);
				update.credentialsEncrypted = encryptSecret(
					JSON.stringify({ accessKeyId, secretAccessKey: secret }),
					context.env.STORAGE_ENCRYPTION_KEY,
				);
			}
			await context.db
				.update(storageConnections)
				.set(update)
				.where(eq(storageConnections.id, existing.id));
			await writeAudit(context, {
				action: "storage.update",
				resourceType: "storage_connection",
				resourceId: existing.id,
				metadata: { name: input.name, fields: Object.keys(input) },
			});
			const row = await getConnection(context.db, existing.id);
			if (!row) throw notFound("存储连接不存在");
			return { connection: toStorageConnectionInfo(row) };
		}),

	test: founderProcedure
		.input(connectionInputSchema)
		.handler(
			async ({
				input,
				context,
			}): Promise<StorageTestResult & { ok: boolean }> => {
				if (input.type !== "local") validateCloudInput(input);
				const adapter = createStorageAdapter(buildTestConfig(context, input));
				return adapter.test();
			},
		),

	setDefault: founderProcedure
		.input(z.object({ id: z.string().min(1), sync: z.boolean().optional() }))
		.handler(async ({ input, context }) => {
			const target = await getConnection(context.db, input.id);
			if (!target) throw notFound("存储连接不存在");
			if (!target.enabled) throw badRequest("该连接已停用，不能设为默认连接");
			const previousRows = await context.db
				.select()
				.from(storageConnections)
				.where(eq(storageConnections.isDefault, true))
				.limit(1);
			const previous = previousRows[0] ?? null;
			if (previous?.id === target.id) {
				const row = await getConnection(context.db, target.id);
				if (!row) throw notFound("存储连接不存在");
				return {
					connection: toStorageConnectionInfo(row),
					syncTask: undefined,
				};
			}
			const now = new Date();
			await context.db.transaction(async (tx) => {
				await tx
					.update(storageConnections)
					.set({ isDefault: false, updatedAt: now })
					.where(eq(storageConnections.isDefault, true));
				await tx
					.update(storageConnections)
					.set({ isDefault: true, updatedAt: now })
					.where(eq(storageConnections.id, target.id));
			});
			let syncTaskInfo: ReturnType<typeof toSyncTaskInfo> | undefined;
			if (input.sync && previous) {
				const task = await createSyncTask(context, previous.id, target.id);
				syncTaskInfo = toSyncTaskInfo(task);
				await enqueueSync(context, task.id);
			}
			await writeAudit(context, {
				action: "storage.set_default",
				resourceType: "storage_connection",
				resourceId: target.id,
				metadata: { previous: previous?.id ?? null, sync: Boolean(input.sync) },
			});
			const row = await getConnection(context.db, target.id);
			if (!row) throw notFound("存储连接不存在");
			return {
				connection: toStorageConnectionInfo(row),
				syncTask: syncTaskInfo,
			};
		}),

	delete: founderProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const connection = await getConnection(context.db, input.id);
			if (!connection) throw notFound("存储连接不存在");
			if (connection.isDefault) throw conflict("不能删除默认连接");
			const all = await context.db.select().from(storageConnections);
			if (all.length <= 1) throw conflict("不能删除最后一个存储连接");
			const references = await context.db
				.select({ id: objectPlacements.id })
				.from(objectPlacements)
				.where(eq(objectPlacements.connectionId, connection.id))
				.limit(1);
			if (references.length) {
				throw conflict("该连接仍被文件或回收站内容引用，不能删除");
			}
			const uploadReferences = await context.db
				.select({ id: uploadTasks.id })
				.from(uploadTasks)
				.where(
					and(
						eq(uploadTasks.connectionId, connection.id),
						inArray(uploadTasks.status, [
							"queued",
							"uploading",
							"paused",
							"resuming",
							"processing",
							"failed",
						]),
					),
				)
				.limit(1);
			if (uploadReferences.length) {
				throw conflict("该连接仍存在上传任务记录，请稍后重试");
			}
			await context.db
				.delete(storageConnections)
				.where(eq(storageConnections.id, connection.id));
			await writeAudit(context, {
				action: "storage.delete",
				resourceType: "storage_connection",
				resourceId: connection.id,
				metadata: { name: connection.name, type: connection.type },
			});
			return { ok: true as const };
		}),

	status: protectedProcedure.handler(async ({ context }) => {
		const readOnly = await isWriteBlocked(context.db);
		const rows = await context.db
			.select()
			.from(syncTasks)
			.orderBy(syncTasks.createdAt)
			.limit(20);
		const active = rows.find((row) =>
			["queued", "running", "paused"].includes(row.status),
		);
		return {
			readOnly,
			syncTask: active ? toSyncTaskInfo(active) : null,
		};
	}),

	sync: {
		list: protectedProcedure.handler(async ({ context }) => {
			const rows = await context.db
				.select()
				.from(syncTasks)
				.orderBy(syncTasks.createdAt);
			return { items: rows.map(toSyncTaskInfo) };
		}),

		get: protectedProcedure
			.input(z.object({ id: z.string().min(1) }))
			.handler(async ({ input, context }) => {
				const rows = await context.db
					.select()
					.from(syncTasks)
					.where(eq(syncTasks.id, input.id))
					.limit(1);
				const task = rows[0];
				if (!task) throw notFound("同步任务不存在");
				const items = await context.db
					.select()
					.from(syncItems)
					.where(eq(syncItems.taskId, task.id));
				return {
					task: toSyncTaskInfo(task),
					items: items.map((item) => ({
						nodeId: item.nodeId,
						name: item.name,
						status: item.status,
						error: item.error,
					})),
				};
			}),

		start: founderProcedure
			.input(
				z.object({
					sourceConnectionId: z.string().min(1),
					targetConnectionId: z.string().min(1),
				}),
			)
			.handler(async ({ input, context }) => {
				if (input.sourceConnectionId === input.targetConnectionId) {
					throw badRequest("源连接和目标连接不能相同");
				}
				const task = await createSyncTask(
					context,
					input.sourceConnectionId,
					input.targetConnectionId,
				);
				await enqueueSync(context, task.id);
				await writeAudit(context, {
					action: "sync.start",
					resourceType: "sync_task",
					resourceId: task.id,
					metadata: {
						sourceConnectionId: input.sourceConnectionId,
						targetConnectionId: input.targetConnectionId,
					},
				});
				return { task: toSyncTaskInfo(task) };
			}),

		pause: founderProcedure
			.input(z.object({ id: z.string().min(1) }))
			.handler(async ({ input, context }) => {
				const task = await requireSyncTask(context, input.id);
				const rows = await context.db
					.update(syncTasks)
					.set({ status: "paused", updatedAt: new Date() })
					.where(eq(syncTasks.id, task.id))
					.returning();
				const updated = rows[0] ?? { ...task, status: "paused" };
				return { task: toSyncTaskInfo(updated) };
			}),

		resume: founderProcedure
			.input(z.object({ id: z.string().min(1) }))
			.handler(async ({ input, context }) => {
				const task = await requireSyncTask(context, input.id);
				const rows = await context.db
					.update(syncTasks)
					.set({ status: "queued", error: null, updatedAt: new Date() })
					.where(eq(syncTasks.id, task.id))
					.returning();
				await enqueueSync(context, task.id);
				const updated = rows[0] ?? { ...task, status: "queued" };
				return { task: toSyncTaskInfo(updated) };
			}),

		cancel: founderProcedure
			.input(z.object({ id: z.string().min(1) }))
			.handler(async ({ input, context }) => {
				const task = await requireSyncTask(context, input.id);
				const rows = await context.db
					.update(syncTasks)
					.set({
						status: "cancelled",
						updatedAt: new Date(),
						finishedAt: new Date(),
					})
					.where(eq(syncTasks.id, task.id))
					.returning();
				const updated = rows[0] ?? { ...task, status: "cancelled" };
				return { task: toSyncTaskInfo(updated) };
			}),

		retryFailed: founderProcedure
			.input(z.object({ id: z.string().min(1) }))
			.handler(async ({ input, context }) => {
				const task = await requireSyncTask(context, input.id);
				await context.db
					.update(syncItems)
					.set({ status: "pending", error: null, updatedAt: new Date() })
					.where(
						and(eq(syncItems.taskId, task.id), eq(syncItems.status, "failed")),
					);
				const rows = await context.db
					.update(syncTasks)
					.set({ status: "queued", error: null, updatedAt: new Date() })
					.where(eq(syncTasks.id, task.id))
					.returning();
				await enqueueSync(context, task.id);
				const updated = rows[0] ?? { ...task, status: "queued" };
				return { task: toSyncTaskInfo(updated) };
			}),
	},
};

async function requireSyncTask(context: Context, id: string) {
	const rows = await context.db
		.select()
		.from(syncTasks)
		.where(eq(syncTasks.id, id))
		.limit(1);
	const task = rows[0];
	if (!task) throw notFound("同步任务不存在");
	return task;
}

async function createSyncTask(
	context: Context,
	sourceId: string,
	targetId: string,
) {
	const source = await getConnection(context.db, sourceId);
	const target = await getConnection(context.db, targetId);
	if (!source) throw notFound("源连接不存在");
	if (!target) throw notFound("目标连接不存在");
	const taskId = newId("sync");
	const now = new Date();
	const rows = await context.db
		.select({ node: driveNodes, placement: objectPlacements })
		.from(objectPlacements)
		.innerJoin(driveNodes, eq(objectPlacements.nodeId, driveNodes.id))
		.where(
			and(
				eq(objectPlacements.connectionId, sourceId),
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
	const total = unique.size;
	await context.db.transaction(async (tx) => {
		await tx.insert(syncTasks).values({
			id: taskId,
			sourceConnectionId: sourceId,
			targetConnectionId: targetId,
			status: "queued",
			total,
			completed: 0,
			failed: 0,
			conflicts: 0,
			progress: 0,
			createdById: context.user?.id ?? null,
			createdAt: now,
			updatedAt: now,
		});
		if (total > 0) {
			await tx.insert(syncItems).values(
				[...unique.values()].map((item) => ({
					id: newId("synci"),
					taskId,
					nodeId: item.nodeId,
					name: item.name,
					objectKey: item.objectKey,
					checksum: item.checksum,
					status: "pending",
					createdAt: now,
					updatedAt: now,
				})),
			);
		}
	});
	const created = await context.db
		.select()
		.from(syncTasks)
		.where(eq(syncTasks.id, taskId))
		.limit(1);
	const task = created[0];
	if (!task) throw internalError("同步任务创建失败");
	return task;
}

export { inArray };
