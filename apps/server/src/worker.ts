import { createReadStream, createWriteStream, realpathSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Context as ApiContext } from "@cloudstorage/api/context";
import { createFileSpace } from "@cloudstorage/api/file-space";
import {
	appendUniqueSuffix,
	extensionOf,
	guessMimeType,
} from "@cloudstorage/api/lib/names";
import { getChildren, getDefaultConnection } from "@cloudstorage/api/lib/nodes";
import { getConnection } from "@cloudstorage/api/lib/objects";
import { getAuditRetentionDays } from "@cloudstorage/api/lib/settings";
import {
	createObjectModule,
	isObjectError,
	type ObjectModule,
} from "@cloudstorage/api/objects";
import { createUploadTaskModule } from "@cloudstorage/api/uploads";
import {
	archiveTasks,
	auditLogs,
	driveNodes,
	eq,
	lt,
	syncItems,
	syncTasks,
} from "@cloudstorage/db";
import { generateObjectKey } from "@cloudstorage/storage";
import { ZipArchive } from "archiver";
import { type Job, Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import unzipper from "unzipper";

import { createServices, type Services } from "./services";
import { systemContext } from "./system-context";

function objectModule(context: ApiContext): ObjectModule {
	return createObjectModule({
		db: context.db,
		storage: context.storage,
		now: context.now,
	});
}

/** 对象模块的无活跃放置跳过语义在 01 仍由调用方保留（02 收口进 packZip）。 */
function isSkippableObjectError(error: unknown): boolean {
	return (
		isObjectError(error) &&
		(error.code === "placement_missing" ||
			error.code === "node_not_found" ||
			error.code === "node_deleted")
	);
}

export async function runZipTask(
	deps: Services,
	taskId: string,
): Promise<void> {
	const context = systemContext(deps);
	const rows = await context.db
		.select()
		.from(archiveTasks)
		.where(eq(archiveTasks.id, taskId))
		.limit(1);
	const task = rows[0];
	if (!task || task.status === "cancelled") return;
	await context.db
		.update(archiveTasks)
		.set({ status: "running", progress: 5, updatedAt: new Date() })
		.where(eq(archiveTasks.id, task.id));
	const workingDir = await mkdtemp(join(tmpdir(), "cloudstorage-zip-"));
	const zipPath = join(workingDir, "archive.zip");
	try {
		const objects = objectModule(context);
		const nodeIds = task.nodeIds ?? [];
		const entries = await objects.collectPathEntries(nodeIds);
		const stream = createWriteStream(zipPath);
		const archive = new ZipArchive({ zlib: { level: 6 } });
		archive.pipe(stream);
		let index = 0;
		for (const entry of entries) {
			const statusRows = await context.db
				.select({ status: archiveTasks.status })
				.from(archiveTasks)
				.where(eq(archiveTasks.id, task.id))
				.limit(1);
			if (statusRows[0]?.status === "cancelled") {
				archive.abort();
				throw new Error("TASK_CANCELLED");
			}
			try {
				const { object } = await objects.readObject(entry.id);
				archive.append(object.stream, { name: entry.path });
			} catch (error) {
				if (isSkippableObjectError(error)) continue;
				throw error;
			}
			index += 1;
			if (index % 10 === 0) {
				const progress = Math.min(
					90,
					10 + Math.floor((index / Math.max(1, entries.length)) * 80),
				);
				await context.db
					.update(archiveTasks)
					.set({ progress, updatedAt: new Date() })
					.where(eq(archiveTasks.id, task.id))
					.catch(() => undefined);
			}
		}
		await archive.finalize();
		await new Promise<void>((resolvePromise, reject) => {
			stream.on("close", () => resolvePromise());
			stream.on("error", reject);
		});
		const connection = await getDefaultConnection(context.db);
		if (!connection) throw new Error("尚未配置默认存储连接");
		const fileSpace = createFileSpace(context);
		const parentId = task.parentId ?? null;
		const objectKey = generateObjectKey("zip");
		const size = await stat(zipPath).then((value) => value.size);
		const written = await objects.writeObject({
			connectionId: connection.id,
			objectKey,
			body: createReadStream(zipPath),
			contentType: "application/zip",
			contentLength: size,
		});
		const committed = await fileSpace.commitFile({
			parentId,
			name: task.name,
			mimeType: "application/zip",
			conflict: "keepBoth",
			source: {
				kind: "object",
				connectionId: connection.id,
				objectKey,
				size: written.size,
				checksum: written.checksum,
			},
			actorId: task.userId,
		});
		if (committed.skipped) throw new Error("ZIP 文件保存被跳过");
		const nodeId = committed.node.id;
		await context.db
			.update(archiveTasks)
			.set({
				status: "completed",
				progress: 100,
				resultNodeId: nodeId,
				error: null,
				updatedAt: new Date(),
				finishedAt: new Date(),
			})
			.where(eq(archiveTasks.id, task.id));
	} catch (error) {
		const cancelled = (error as Error).message === "TASK_CANCELLED";
		await context.db
			.update(archiveTasks)
			.set({
				status: cancelled ? "cancelled" : "failed",
				error: cancelled
					? "用户已取消"
					: (error as Error).message.slice(0, 500),
				updatedAt: new Date(),
				finishedAt: new Date(),
			})
			.where(eq(archiveTasks.id, task.id));
	} finally {
		await rm(workingDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	}
}

const MAX_ENTRIES = 10_000;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024 * 1024;
const MAX_RATIO = 100;

export async function runExtractTask(
	deps: Services,
	taskId: string,
): Promise<void> {
	const context = systemContext(deps);
	const rows = await context.db
		.select()
		.from(archiveTasks)
		.where(eq(archiveTasks.id, taskId))
		.limit(1);
	const task = rows[0];
	if (!task || task.status === "cancelled" || !task.sourceNodeId) return;
	await context.db
		.update(archiveTasks)
		.set({ status: "running", progress: 5, updatedAt: new Date() })
		.where(eq(archiveTasks.id, task.id));
	try {
		const objects = objectModule(context);
		const placement = await objects.findActivePlacement(task.sourceNodeId);
		if (!placement) throw new Error("ZIP 文件内容不存在");
		const object = await objects.readObjectByKey(
			placement.connection.id,
			placement.placement.objectKey,
		);
		const connection = await getDefaultConnection(context.db);
		if (!connection) throw new Error("尚未配置默认存储连接");
		const fileSpace = createFileSpace(context);
		const siblings = await getChildren(context.db, task.parentId ?? null);
		const rootName = appendUniqueSuffix(
			task.name.replace(/\.zip$/i, ""),
			new Set(siblings.map((row) => row.nameNormalized)),
		);
		const { folderId: rootFolderId } = await fileSpace.ensureFolderPath({
			parentId: task.parentId ?? null,
			segments: [rootName],
			actorId: task.userId,
		});
		if (!rootFolderId) throw new Error("无法创建解压目录");

		let entries = 0;
		let totalBytes = 0;
		const parser = object.stream.pipe(unzipper.Parse({ forceStream: true }));
		for await (const entry of parser) {
			if (task.status === "cancelled") {
				entry.autodrain();
				continue;
			}
			entries += 1;
			if (entries > MAX_ENTRIES) throw new Error("ZIP 条目数超过限制");
			const entryPath = String(entry.path ?? "").replace(/\\/g, "/");
			const segments = entryPath.split("/").filter(Boolean);
			if (
				!segments.length ||
				segments.some(
					(segment) =>
						segment === ".." || segment.includes("\0") || segment.includes(":"),
				) ||
				entryPath.startsWith("/")
			) {
				entry.autodrain();
				continue;
			}
			if (entry.type === "SymbolicLink") {
				entry.autodrain();
				continue;
			}
			if (entry.type === "Directory") {
				entry.autodrain();
				await fileSpace.ensureFolderPath({
					parentId: rootFolderId,
					segments,
					actorId: task.userId,
				});
				continue;
			}
			const uncompressed = Number(entry.vars?.uncompressedSize ?? 0);
			const compressed = Number(entry.vars?.compressedSize ?? 0);
			totalBytes += uncompressed;
			if (totalBytes > MAX_TOTAL_BYTES) throw new Error("ZIP 解压总量超过限制");
			if (compressed > 0 && uncompressed / compressed > MAX_RATIO) {
				throw new Error("ZIP 压缩比异常，已拒绝解压");
			}
			const fileName = segments[segments.length - 1] ?? "";
			const folderSegments = segments.slice(0, -1);
			const { folderId: parentId } = await fileSpace.ensureFolderPath({
				parentId: rootFolderId,
				segments: folderSegments,
				actorId: task.userId,
			});
			const objectKey = generateObjectKey(extensionOf(fileName));
			const written = await objects.writeObject({
				connectionId: connection.id,
				objectKey,
				body: entry as unknown as Readable,
				contentType: guessMimeType(fileName),
				contentLength: uncompressed > 0 ? uncompressed : null,
			});
			await fileSpace.commitFile({
				parentId,
				name: fileName,
				mimeType: guessMimeType(fileName),
				conflict: "keepBoth",
				source: {
					kind: "object",
					connectionId: connection.id,
					objectKey,
					size: written.size,
					checksum: written.checksum,
				},
				actorId: task.userId,
			});
			const progress = Math.min(
				95,
				5 + Math.floor((entries / Math.max(entries, 100)) * 80),
			);
			await context.db
				.update(archiveTasks)
				.set({ progress, updatedAt: new Date() })
				.where(eq(archiveTasks.id, task.id))
				.catch(() => undefined);
		}
		await context.db
			.update(archiveTasks)
			.set({
				status: "completed",
				progress: 100,
				resultNodeId: rootFolderId,
				error: null,
				updatedAt: new Date(),
				finishedAt: new Date(),
			})
			.where(eq(archiveTasks.id, task.id));
	} catch (error) {
		await context.db
			.update(archiveTasks)
			.set({
				status: "failed",
				error: (error as Error).message.slice(0, 500),
				updatedAt: new Date(),
				finishedAt: new Date(),
			})
			.where(eq(archiveTasks.id, task.id));
	}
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

export function startWorker(deps: Services): Worker {
	const worker = new Worker(
		"cloudstorage",
		async (job: Job) => {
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
				case "archive.zip":
					await runZipTask(deps, String(job.data.taskId));
					return;
				case "archive.extract":
					await runExtractTask(deps, String(job.data.taskId));
					return;
				case "sync.run":
					await runSyncTask(deps, String(job.data.taskId));
					return;
				case "thumbnail.generate": {
					const context = systemContext(deps);
					await objectModule(context).generateThumbnail(
						String(job.data.nodeId),
					);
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
