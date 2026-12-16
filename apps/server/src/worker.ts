import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createAiModule } from "@cloudstorage/api/ai";
import { createArchiveTaskModule } from "@cloudstorage/api/archives";
import type { Context as ApiContext } from "@cloudstorage/api/context";
import { createFileSpace } from "@cloudstorage/api/file-space";
import { getAuditRetentionDays } from "@cloudstorage/api/lib/settings";
import {
	createObjectModule,
	type ObjectModule,
} from "@cloudstorage/api/objects";
import { createSyncTaskModule } from "@cloudstorage/api/sync";
import { createUploadTaskModule } from "@cloudstorage/api/uploads";
import { auditLogs, driveNodes, lt } from "@cloudstorage/db";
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

function aiModule(context: ApiContext) {
	return createAiModule({
		db: context.db,
		encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
		storage: context.storage,
		queue: context.queue,
		fetch: context.aiFetch,
		now: context.now,
	});
}

export async function recoverStaleAiIndexes(deps: Services): Promise<string[]> {
	const result = await aiModule(systemContext(deps)).recoverStaleIndexing();
	if (result.recoveredNodeIds.length > 0) {
		console.info(
			`[worker:ai] 已回收 ${result.recoveredNodeIds.length} 条超时 indexing 记录`,
		);
	}
	return result.recoveredNodeIds;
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
		case "sync.run": {
			const context = systemContext(deps);
			await createSyncTaskModule({
				db: context.db,
				storage: context.storage,
				queue: context.queue,
				now: context.now,
			}).execute(String(data?.taskId));
			return;
		}
		case "thumbnail.generate": {
			const context = systemContext(deps);
			await objectModule(context).generateThumbnail(String(data?.nodeId));
			return;
		}
		case "ai.index":
		case "ai.reindex": {
			const context = systemContext(deps);
			const force = Boolean(
				job.name === "ai.reindex" &&
					(job.data as { force?: unknown } | undefined)?.force,
			);
			await aiModule(context).indexNode({
				nodeId: String(data?.nodeId ?? ""),
				force,
			});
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

export const MAIN_WORKER_CONCURRENCY = 4;
export const AI_WORKER_CONCURRENCY = 1;

export function startWorker(deps: Services): Worker {
	const worker = new Worker(
		"cloudstorage",
		async (job: Job) => {
			await handleWorkerJob(deps, { name: job.name, data: job.data });
		},
		{
			connection: new Redis(deps.env.REDIS_URL, { maxRetriesPerRequest: null }),
			concurrency: MAIN_WORKER_CONCURRENCY,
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

export function startAiWorker(deps: Services): Worker {
	const worker = new Worker(
		"cloudstorage-ai",
		async (job: Job) => {
			await handleWorkerJob(deps, { name: job.name, data: job.data });
		},
		{
			connection: new Redis(deps.env.REDIS_URL, { maxRetriesPerRequest: null }),
			concurrency: AI_WORKER_CONCURRENCY,
		},
	);
	worker.on("failed", (job, error) => {
		console.error(
			`[worker:ai] 任务失败 ${job?.name ?? "-"} jobId=${job?.id ?? "-"}`,
			error.message,
		);
	});
	worker.on("error", (error) => {
		console.error("[worker:ai] 错误", error.message);
	});
	return worker;
}

export function startWorkers(deps: Services): {
	mainWorker: Worker;
	aiWorker: Worker;
} {
	return {
		mainWorker: startWorker(deps),
		aiWorker: startAiWorker(deps),
	};
}

export function shutdownWorkers(targets: {
	mainWorker: { close(): Promise<void> };
	aiWorker: { close(): Promise<void> };
	closeServices: () => Promise<void>;
}): () => Promise<void> {
	let shuttingDown: Promise<void> | null = null;
	return () => {
		if (!shuttingDown) {
			shuttingDown = (async () => {
				await Promise.all([
					targets.mainWorker.close(),
					targets.aiWorker.close(),
				]);
				await targets.closeServices();
			})();
		}
		return shuttingDown;
	};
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
	const { mainWorker, aiWorker } = startWorkers(deps);
	await scheduleCleanups(deps).catch((error) => {
		console.error("[worker] 无法注册定时清理任务", (error as Error).message);
	});
	await recoverStaleAiIndexes(deps).catch((error) => {
		console.error("[worker:ai] 无法回收超时索引记录", (error as Error).message);
	});
	console.log("BullMQ Worker 已启动（主队列 + cloudstorage-ai），等待后台任务");

	const closeAll = shutdownWorkers({
		mainWorker,
		aiWorker,
		closeServices: () => deps.close(),
	});
	const shutdown = async () => {
		await closeAll();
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
