import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createArchiveTaskModule } from "@cloudstorage/api/archives";
import type { Context as ApiContext } from "@cloudstorage/api/context";
import { createFileSpace } from "@cloudstorage/api/file-space";
import { getConnection } from "@cloudstorage/api/lib/objects";
import { getAuditRetentionDays } from "@cloudstorage/api/lib/settings";
import {
	createObjectModule,
	type ObjectModule,
} from "@cloudstorage/api/objects";
import { createUploadTaskModule } from "@cloudstorage/api/uploads";
import {
	auditLogs,
	driveNodes,
	eq,
	lt,
	syncItems,
	syncTasks,
} from "@cloudstorage/db";
import { type Job, Queue, Worker } from "bullmq";
import { Redis } from "ioredis";

import { createServices, type Services } from "./services";
import { systemContext } from "./system-context";

function objectModule(context: ApiContext): ObjectModule {
	return createObjectModule({
		db: context.db,
		storage: context.storage,
		now: context.now,
	});
}

function archiveTaskModule(context: ApiContext) {
	return createArchiveTaskModule({
		db: context.db,
		storage: context.storage,
		queue: context.queue,
		now: context.now,
	});
}

async function runSyncTask(deps: Services, taskId: string): Promise<void> {
	const context = systemContext(deps);
	const rows = await context.db
		.select()
		.from(syncTasks)
		.where(eq(syncTasks.id, taskId))
		.limit(1);
	const task = rows[0];
	if (!task || ["cancelled", "completed"].includes(task.status)) return;
	await context.db
		.update(syncTasks)
		.set({ status: "running", updatedAt: new Date() })
		.where(eq(syncTasks.id, task.id));
	const source = await getConnection(context.db, task.sourceConnectionId);
	const target = await getConnection(context.db, task.targetConnectionId);
	if (!source || !target) {
		await context.db
			.update(syncTasks)
			.set({
				status: "failed",
				error: "同步连接不存在",
				updatedAt: new Date(),
				finishedAt: new Date(),
			})
			.where(eq(syncTasks.id, task.id));
		return;
	}
	const objects = objectModule(context);
	const items = await context.db
		.select()
		.from(syncItems)
		.where(eq(syncItems.taskId, task.id));
	let completed = task.completed;
	let failed = task.failed;
	let conflicts = task.conflicts;

	for (const item of items) {
		if (item.status !== "pending") continue;
		const latest = await context.db
			.select({ status: syncTasks.status })
			.from(syncTasks)
			.where(eq(syncTasks.id, task.id))
			.limit(1);
		const status = latest[0]?.status;
		if (status === "paused" || status === "cancelled") break;
		try {
			const targetStat = await objects.statObjectByKey(
				target.id,
				item.objectKey,
			);
			if (targetStat) {
				if (item.checksum) {
					const existing = await objects.readObjectByKey(
						target.id,
						item.objectKey,
					);
					const existingHash = await objects.hashStream(existing.stream);
					if (existingHash !== item.checksum) {
						conflicts += 1;
						await context.db
							.update(syncItems)
							.set({
								status: "conflict",
								error: "目标对象校验和不一致，未自动覆盖",
								updatedAt: new Date(),
							})
							.where(eq(syncItems.id, item.id));
						continue;
					}
				}
				completed += 1;
				await context.db
					.update(syncItems)
					.set({ status: "copied", error: null, updatedAt: new Date() })
					.where(eq(syncItems.id, item.id));
				await objects.ensureTargetPlacement({
					nodeId: item.nodeId,
					connectionId: target.id,
					objectKey: item.objectKey,
					size: targetStat.size,
					checksum: item.checksum,
				});
				continue;
			}
			const sourceObject = await objects.readObjectByKey(
				source.id,
				item.objectKey,
			);
			const written = await objects.writeObject({
				connectionId: target.id,
				objectKey: item.objectKey,
				body: sourceObject.stream,
				contentLength: sourceObject.size,
			});
			if (item.checksum && written.checksum !== item.checksum) {
				conflicts += 1;
				await context.db
					.update(syncItems)
					.set({
						status: "conflict",
						error: "复制后校验和不一致",
						updatedAt: new Date(),
					})
					.where(eq(syncItems.id, item.id));
				continue;
			}
			completed += 1;
			await objects.ensureTargetPlacement({
				nodeId: item.nodeId,
				connectionId: target.id,
				objectKey: item.objectKey,
				size: written.size,
				checksum: item.checksum,
			});
			await context.db
				.update(syncItems)
				.set({ status: "copied", error: null, updatedAt: new Date() })
				.where(eq(syncItems.id, item.id));
		} catch (error) {
			failed += 1;
			await context.db
				.update(syncItems)
				.set({
					status: "failed",
					error: (error as Error).message.slice(0, 500),
					updatedAt: new Date(),
				})
				.where(eq(syncItems.id, item.id));
		} finally {
			const total = Math.max(1, task.total);
			const progress = Math.min(
				99,
				Math.floor(((completed + failed + conflicts) / total) * 100),
			);
			await context.db
				.update(syncTasks)
				.set({ completed, failed, conflicts, progress, updatedAt: new Date() })
				.where(eq(syncTasks.id, task.id))
				.catch(() => undefined);
		}
	}

	const latest = await context.db
		.select({ status: syncTasks.status })
		.from(syncTasks)
		.where(eq(syncTasks.id, task.id))
		.limit(1);
	const statusNow = latest[0]?.status;
	const finalStatus =
		statusNow === "paused" || statusNow === "cancelled"
			? statusNow
			: failed > 0
				? "failed"
				: "completed";
	await context.db
		.update(syncTasks)
		.set({
			status: finalStatus,
			completed,
			failed,
			conflicts,
			progress: finalStatus === "completed" ? 100 : Math.min(99, task.progress),
			error:
				finalStatus === "failed" ? "部分文件同步失败，请查看逐项诊断" : null,
			updatedAt: new Date(),
			finishedAt: finalStatus === "paused" ? null : new Date(),
		})
		.where(eq(syncTasks.id, task.id));
}

export async function runTrashCleanup(deps: Services): Promise<void> {
	const context = systemContext(deps);
	const fileSpace = createFileSpace(context);
	if (!(await fileSpace.isWritable())) {
		console.info("[worker] 文件空间正在同步，跳过本次回收站过期清理");
		return;
	}
	const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
	const rows = await context.db
		.select()
		.from(driveNodes)
		.where(lt(driveNodes.deletedAt, cutoff));
	if (!rows.length) return;
	const ids = new Set(rows.map((row) => row.id));
	const roots = rows.filter((row) => !row.parentId || !ids.has(row.parentId));
	await fileSpace.purge({
		nodeIds: roots.map((row) => row.id),
	});
}

async function runAuditCleanup(deps: Services): Promise<void> {
	const context = systemContext(deps);
	const days = await getAuditRetentionDays(context.db);
	const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
	await context.db.delete(auditLogs).where(lt(auditLogs.createdAt, cutoff));
}

/** 后台清理只做委托：四类回收窗口与删除逻辑都在上传任务模块里。 */
async function runUploadCleanup(deps: Services): Promise<void> {
	const report = await createUploadTaskModule(systemContext(deps)).cleanup();
	console.info("[worker] 上传临时分片回收完成", report);
}

/**
 * 后台任务唯一分发入口：只按任务名构造模块并调用，不直接写任务表、不判断状态、不读对象。
 * 模块抛出的基础设施异常冒泡给 BullMQ；任务内业务失败由模块记录并正常返回。
 */
export async function handleWorkerJob(
	deps: Services,
	job: { name: string; data?: unknown },
): Promise<void> {
	const data = job.data as { taskId?: unknown; nodeId?: unknown } | undefined;
	switch (job.name) {
		case "mail.send":
			await deps.mailer.send(
				job.data as {
					to: string;
					subject: string;
					text?: string;
					html?: string;
				},
			);
			return;
		case "archive.zip": {
			await archiveTaskModule(systemContext(deps)).execute(
				String(data?.taskId),
			);
			return;
		}
		case "archive.extract": {
			await archiveTaskModule(systemContext(deps)).execute(
				String(data?.taskId),
			);
			return;
		}
		case "sync.run":
			// 同步执行由工单 05 迁入同步模块；当前暂留旧执行函数。
			await runSyncTask(deps, String(data?.taskId));
			return;
		case "thumbnail.generate": {
			const context = systemContext(deps);
			await objectModule(context).generateThumbnail(String(data?.nodeId));
			return;
		}
		case "cleanup.trash":
			await runTrashCleanup(deps);
			return;
		case "cleanup.audit":
			await runAuditCleanup(deps);
			return;
		case "cleanup.uploads":
			await runUploadCleanup(deps);
			return;
		default:
			console.warn(`[worker] 未知任务 ${job.name}`);
	}
}

export function startWorker(deps: Services): Worker {
	const worker = new Worker(
		"cloudstorage",
		async (job: Job) => {
			await handleWorkerJob(deps, { name: job.name, data: job.data });
		},
		{
			connection: new Redis(deps.env.REDIS_URL, { maxRetriesPerRequest: null }),
			concurrency: 4,
		},
	);
	worker.on("failed", (job, error) => {
		console.error(
			`[worker] 任务失败 ${job?.name ?? "-"} jobId=${job?.id ?? "-"}`,
			error.message,
		);
	});
	worker.on("error", (error) => {
		console.error("[worker] 错误", error.message);
	});
	return worker;
}

export async function scheduleCleanups(deps: Services): Promise<void> {
	const connection = new Redis(deps.env.REDIS_URL, {
		maxRetriesPerRequest: null,
	});
	const queue = new Queue("cloudstorage", { connection });
	await queue.upsertJobScheduler(
		"cleanup-trash",
		{ pattern: "0 */6 * * *" },
		{ name: "cleanup.trash", data: {} },
	);
	await queue.upsertJobScheduler(
		"cleanup-audit",
		{ pattern: "15 3 * * *" },
		{ name: "cleanup.audit", data: {} },
	);
	await queue.upsertJobScheduler(
		"cleanup-uploads",
		{ pattern: "30 3 * * *" },
		{ name: "cleanup.uploads", data: {} },
	);
}

async function main(): Promise<void> {
	const deps = createServices();
	const worker = startWorker(deps);
	await scheduleCleanups(deps).catch((error) => {
		console.error("[worker] 无法注册定时清理任务", (error as Error).message);
	});
	console.log("BullMQ Worker 已启动，等待后台任务");

	const shutdown = async () => {
		await worker.close();
		await deps.close();
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

function toComparableFileUrl(targetPath: string): string {
	let resolvedPath = resolve(targetPath);
	try {
		resolvedPath = realpathSync(resolvedPath);
	} catch {
		// 测试或未落盘路径回退使用 resolve 结果
	}
	const href = pathToFileURL(resolvedPath).href;
	return process.platform === "win32" ? href.toLowerCase() : href;
}

/**
 * 判断当前模块是否作为进程入口执行（兼容直接运行与 PM2 fork 容器动态 import）
 */
export function isWorkerEntrypoint({
	isMain = import.meta.main,
	metaUrl = import.meta.url,
	argv1 = process.argv[1],
	pmExecPath = process.env.pm_exec_path,
}: {
	isMain?: boolean;
	metaUrl?: string;
	argv1?: string;
	pmExecPath?: string;
} = {}): boolean {
	if (isMain) {
		return true;
	}
	const modulePath = metaUrl.startsWith("file://")
		? fileURLToPath(metaUrl)
		: resolve(metaUrl);
	const targetUrl = toComparableFileUrl(modulePath);
	if (argv1 && toComparableFileUrl(argv1) === targetUrl) {
		return true;
	}
	// PM2 fork 模式通过 ProcessContainerFork.js 动态 import() 目标脚本，argv[1] 为 PM2 容器而非脚本本身
	if (pmExecPath && toComparableFileUrl(pmExecPath) === targetUrl) {
		return true;
	}
	return false;
}

if (isWorkerEntrypoint()) {
	void main();
}
