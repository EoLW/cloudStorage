import { archiveTasks, eq } from "@cloudstorage/db";
import { z } from "zod";

import {
	type ArchiveError,
	type ArchiveTaskModule,
	createArchiveTaskModule,
	isArchiveError,
} from "../archives";
import type { Context } from "../context";
import { protectedProcedure } from "../index";
import {
	badRequest,
	conflict as conflictError,
	forbidden,
	internalError,
	notFound,
} from "../lib/errors";
import { toArchiveTaskInfo } from "../lib/serialize";

function archiveTaskModule(context: Context): ArchiveTaskModule {
	return createArchiveTaskModule({
		db: context.db,
		storage: context.storage,
		queue: context.queue,
		now: context.now,
	});
}

/** 归档任务模块的稳定领域码在此一处映射为控制面错误，其余错误原样上抛。 */
function mapArchiveError(error: ArchiveError) {
	switch (error.code) {
		case "task_not_found":
		case "node_not_found":
		case "invalid_source":
			return notFound(error.message);
		case "invalid_name":
			return badRequest(error.message);
		case "read_only":
			return forbidden(error.message);
		case "status_not_allowed":
			return conflictError(error.message);
		case "queue_unavailable":
		case "create_failed":
			return internalError(error.message);
	}
}

async function delegateArchive<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (isArchiveError(error)) throw mapArchiveError(error);
		throw error;
	}
}

export const archivesRouter = {
	create: protectedProcedure
		.input(
			z.object({
				nodeIds: z.array(z.string().min(1)).min(1),
				name: z.string().max(255).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const task = await delegateArchive(() =>
				archiveTaskModule(context).createZip({
					userId: context.user.id,
					nodeIds: input.nodeIds,
					name: input.name,
				}),
			);
			return { task: toArchiveTaskInfo(task) };
		}),

	extract: protectedProcedure
		.input(z.object({ nodeId: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const task = await delegateArchive(() =>
				archiveTaskModule(context).createExtract({
					userId: context.user.id,
					nodeId: input.nodeId,
				}),
			);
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
			await delegateArchive(() =>
				archiveTaskModule(context).cancel({
					taskId: input.id,
					userId: context.user.id,
				}),
			);
			return { ok: true as const };
		}),

	retry: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const task = await delegateArchive(() =>
				archiveTaskModule(context).retry({
					taskId: input.id,
					userId: context.user.id,
				}),
			);
			return { task: toArchiveTaskInfo(task) };
		}),
};
