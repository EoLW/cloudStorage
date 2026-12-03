import { archiveTasks, eq } from "@cloudstorage/db";
import { z } from "zod";

import { protectedProcedure } from "../index";
import { internalError, notFound } from "../lib/errors";
import { validateNodeName } from "../lib/names";
import { getActiveNode } from "../lib/nodes";
import { assertWritable } from "../lib/objects";
import { toArchiveTaskInfo } from "../lib/serialize";

export const archivesRouter = {
	create: protectedProcedure
		.input(
			z.object({
				nodeIds: z.array(z.string().min(1)).min(1),
				name: z.string().max(255).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			await assertWritable(context);
			const nodes = [];
			for (const id of input.nodeIds) {
				nodes.push(await getActiveNode(context.db, id));
			}
			const first = nodes[0];
			if (!first) throw notFound("文件不存在");
			const parentId = first.parentId;
			let name = input.name?.trim() || `archive-${Date.now()}.zip`;
			if (!name.toLowerCase().endsWith(".zip")) name = `${name}.zip`;
			const { name: validName } = validateNodeName(name);
			const taskId = crypto.randomUUID().replace(/-/g, "");
			const now = new Date();
			await context.db.insert(archiveTasks).values({
				id: taskId,
				userId: context.user.id,
				type: "zip",
				status: "queued",
				progress: 0,
				name: validName,
				nodeIds: input.nodeIds,
				parentId,
				createdAt: now,
				updatedAt: now,
			});
			try {
				await context.queue.enqueue(
					"archive.zip",
					{ taskId },
					{ jobId: `archive_${taskId}` },
				);
			} catch {
				await context.db
					.update(archiveTasks)
					.set({
						status: "failed",
						error: "后台任务队列不可用",
						updatedAt: new Date(),
					})
					.where(eq(archiveTasks.id, taskId));
				throw internalError("后台任务队列不可用，请检查 Redis 配置");
			}
			const rows = await context.db
				.select()
				.from(archiveTasks)
				.where(eq(archiveTasks.id, taskId))
				.limit(1);
			const task = rows[0];
			if (!task) throw notFound("压缩任务创建失败");
			return { task: toArchiveTaskInfo(task) };
		}),

	extract: protectedProcedure
		.input(z.object({ nodeId: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			await assertWritable(context);
			const node = await getActiveNode(context.db, input.nodeId);
			if (node.type !== "file") throw notFound("只能解压 ZIP 文件");
			if (!node.name.toLowerCase().endsWith(".zip"))
				throw notFound("只能解压 ZIP 文件");
			const baseName = node.name.slice(0, -4) || `extract-${Date.now()}`;
			const taskId = crypto.randomUUID().replace(/-/g, "");
			const now = new Date();
			await context.db.insert(archiveTasks).values({
				id: taskId,
				userId: context.user.id,
				type: "extract",
				status: "queued",
				progress: 0,
				name: baseName,
				sourceNodeId: node.id,
				parentId: node.parentId,
				createdAt: now,
				updatedAt: now,
			});
			try {
				await context.queue.enqueue(
					"archive.extract",
					{ taskId },
					{ jobId: `extract_${taskId}` },
				);
			} catch {
				await context.db
					.update(archiveTasks)
					.set({
						status: "failed",
						error: "后台任务队列不可用",
						updatedAt: new Date(),
					})
					.where(eq(archiveTasks.id, taskId));
				throw internalError("后台任务队列不可用，请检查 Redis 配置");
			}
			const rows = await context.db
				.select()
				.from(archiveTasks)
				.where(eq(archiveTasks.id, taskId))
				.limit(1);
			const task = rows[0];
			if (!task) throw notFound("解压任务创建失败");
			return { task: toArchiveTaskInfo(task) };
		}),

	list: protectedProcedure.handler(async ({ context }) => {
		const rows = await context.db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.userId, context.user.id))
			.orderBy(archiveTasks.createdAt);
		return { items: rows.map(toArchiveTaskInfo) };
	}),

	cancel: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const rows = await context.db
				.select()
				.from(archiveTasks)
				.where(eq(archiveTasks.id, input.id))
				.limit(1);
			const task = rows[0];
			if (!task || task.userId !== context.user.id)
				throw notFound("任务不存在");
			if (["queued", "running"].includes(task.status)) {
				await context.db
					.update(archiveTasks)
					.set({
						status: "cancelled",
						error: "用户已取消",
						updatedAt: new Date(),
					})
					.where(eq(archiveTasks.id, task.id));
			}
			return { ok: true as const };
		}),

	retry: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const rows = await context.db
				.select()
				.from(archiveTasks)
				.where(eq(archiveTasks.id, input.id))
				.limit(1);
			const task = rows[0];
			if (!task || task.userId !== context.user.id)
				throw notFound("任务不存在");
			await context.db
				.update(archiveTasks)
				.set({
					status: "queued",
					progress: 0,
					error: null,
					updatedAt: new Date(),
				})
				.where(eq(archiveTasks.id, task.id));
			try {
				await context.queue.enqueue(
					task.type === "zip" ? "archive.zip" : "archive.extract",
					{ taskId: task.id },
					{ jobId: `${task.type}_${task.id}_${Date.now()}` },
				);
			} catch {
				await context.db
					.update(archiveTasks)
					.set({
						status: "failed",
						error: "后台任务队列不可用",
						updatedAt: new Date(),
					})
					.where(eq(archiveTasks.id, task.id));
				throw internalError("后台任务队列不可用，请检查 Redis 配置");
			}
			const updated = await context.db
				.select()
				.from(archiveTasks)
				.where(eq(archiveTasks.id, task.id))
				.limit(1);
			const row = updated[0] ?? task;
			return { task: toArchiveTaskInfo(row) };
		}),
};

export { eq };
