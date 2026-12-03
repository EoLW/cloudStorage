import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { Context as ApiContext } from "@cloudstorage/api/context";
import { newId } from "@cloudstorage/api/lib/audit";
import {
	appendUniqueSuffix,
	extensionOf,
	guessMimeType,
	validateNodeName,
} from "@cloudstorage/api/lib/names";
import {
	getChildren,
	getDefaultConnection,
	getNodeById,
} from "@cloudstorage/api/lib/nodes";
import {
	adapterForConnection,
	getConnection,
} from "@cloudstorage/api/lib/objects";
import { getAuditRetentionDays } from "@cloudstorage/api/lib/settings";
import { purgeNodes } from "@cloudstorage/api/lib/trash";
import { removeTempUpload, sha256File } from "@cloudstorage/api/lib/uploads";
import {
	and,
	archiveTasks,
	auditLogs,
	driveNodes,
	eq,
	inArray,
	lt,
	objectPlacements,
	storageConnections,
	syncItems,
	syncTasks,
	uploadTasks,
} from "@cloudstorage/db";
import { generateObjectKey } from "@cloudstorage/storage";
import { ZipArchive } from "archiver";
import { type Job, Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import sharp from "sharp";
import unzipper from "unzipper";

import { createServices, type Services } from "./services";

function systemContext(deps: Services): ApiContext {
	return {
		db: deps.db,
		auth: deps.auth,
		session: null,
		user: null,
		requestHeaders: new Headers(),
		setCookie: () => undefined,
		ip: "worker",
		requestId: crypto.randomUUID(),
		env: {
			APP_URL: deps.env.APP_URL,
			BETTER_AUTH_SECRET: deps.env.BETTER_AUTH_SECRET,
			STORAGE_ENCRYPTION_KEY: deps.env.STORAGE_ENCRYPTION_KEY,
			NODE_ENV: deps.env.NODE_ENV,
		},
		storage: deps.storage,
		queue: deps.queue,
		mailer: deps.mailer,
		redis: deps.redis,
		now: () => new Date(),
	};
}

async function createFolderPath(
	context: ApiContext,
	rootId: string | null,
	segments: string[],
): Promise<string | null> {
	let parentId = rootId;
	for (const segment of segments) {
		const { name, normalized } = validateNodeName(segment);
		const children = await getChildren(context.db, parentId);
		const existing = children.find(
			(row) => row.nameNormalized === normalized && row.type === "folder",
		);
		if (existing) {
			parentId = existing.id;
			continue;
		}
		const id = newId("node");
		const now = new Date();
		await context.db.insert(driveNodes).values({
			id,
			parentId,
			parentKey: parentId ?? "root",
			name,
			nameNormalized: normalized,
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
		parentId = id;
	}
	return parentId;
}

async function collectFiles(
	context: ApiContext,
	nodeId: string,
	prefix: string,
): Promise<{ id: string; path: string }[]> {
	const node = await getNodeById(context.db, nodeId);
	if (!node || node.deletedAt) return [];
	if (node.type === "file")
		return [
			{ id: node.id, path: prefix ? `${prefix}/${node.name}` : node.name },
		];
	const result: { id: string; path: string }[] = [];
	const children = await getChildren(context.db, node.id);
	for (const child of children) {
		const nextPrefix = prefix ? `${prefix}/${node.name}` : node.name;
		result.push(...(await collectFiles(context, child.id, nextPrefix)));
		if (result.length > 20_000) break;
	}
	return result;
}

async function placementFor(context: ApiContext, nodeId: string) {
	const rows = await context.db
		.select({ placement: objectPlacements, connection: storageConnections })
		.from(objectPlacements)
		.innerJoin(
			storageConnections,
			eq(objectPlacements.connectionId, storageConnections.id),
		)
		.where(
			and(
				eq(objectPlacements.nodeId, nodeId),
				eq(objectPlacements.status, "active"),
			),
		)
		.orderBy(objectPlacements.createdAt)
		.limit(1);
	return rows[0] ?? null;
}

async function insertFileNode(
	context: ApiContext,
	input: {
		parentId: string | null;
		name: string;
		size: number;
		checksum: string | null;
		mimeType: string | null;
		objectKey: string;
		connectionId: string;
		createdById?: string | null;
		createdByName?: string | null;
	},
): Promise<string> {
	const { name, normalized } = validateNodeName(input.name);
	const nodeId = newId("node");
	const now = new Date();
	await context.db.transaction(async (tx) => {
		await tx.insert(driveNodes).values({
			id: nodeId,
			parentId: input.parentId,
			parentKey: input.parentId ?? "root",
			name,
			nameNormalized: normalized,
			type: "file",
			size: input.size,
			mimeType: input.mimeType,
			extension: extensionOf(name),
			checksum: input.checksum,
			createdById: input.createdById ?? null,
			createdByName: input.createdByName ?? null,
			updatedById: input.createdById ?? null,
			updatedByName: input.createdByName ?? null,
			createdAt: now,
			updatedAt: now,
		});
		await tx.insert(objectPlacements).values({
			id: newId("plc"),
			nodeId,
			connectionId: input.connectionId,
			objectKey: input.objectKey,
			size: input.size,
			checksum: input.checksum,
			status: "active",
			createdAt: now,
			updatedAt: now,
		});
	});
	return nodeId;
}

async function runZipTask(deps: Services, taskId: string): Promise<void> {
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
		const nodeIds = task.nodeIds ?? [];
		const entries: { id: string; path: string }[] = [];
		for (const nodeId of nodeIds) {
			const node = await getNodeById(context.db, nodeId);
			if (!node || node.deletedAt) continue;
			entries.push(...(await collectFiles(context, node.id, "")));
		}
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
			const placement = await placementFor(context, entry.id);
			if (!placement) continue;
			const adapter = adapterForConnection(context, placement.connection);
			const object = await adapter.getObject(placement.placement.objectKey);
			archive.append(object.stream, { name: entry.path });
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
		const adapter = adapterForConnection(context, connection);
		const parentId = task.parentId ?? null;
		const siblings = await getChildren(context.db, parentId);
		const name = appendUniqueSuffix(
			task.name,
			new Set(siblings.map((row) => row.nameNormalized)),
		);
		const objectKey = generateObjectKey("zip");
		const size = await stat(zipPath).then((value) => value.size);
		const checksum = await sha256File(zipPath);
		await adapter.putObject(objectKey, createReadStream(zipPath), {
			contentType: "application/zip",
			contentLength: size,
		});
		const nodeId = await insertFileNode(context, {
			parentId,
			name,
			size,
			checksum,
			mimeType: "application/zip",
			objectKey,
			connectionId: connection.id,
			createdById: task.userId,
		});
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

async function runExtractTask(deps: Services, taskId: string): Promise<void> {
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
		const placement = await placementFor(context, task.sourceNodeId);
		if (!placement) throw new Error("ZIP 文件内容不存在");
		const adapter = adapterForConnection(context, placement.connection);
		const object = await adapter.getObject(placement.placement.objectKey);
		const connection = await getDefaultConnection(context.db);
		if (!connection) throw new Error("尚未配置默认存储连接");
		const targetAdapter = adapterForConnection(context, connection);
		const siblings = await getChildren(context.db, task.parentId ?? null);
		const rootName = appendUniqueSuffix(
			task.name.replace(/\.zip$/i, ""),
			new Set(siblings.map((row) => row.nameNormalized)),
		);
		const rootFolderId = await createFolderPath(
			context,
			task.parentId ?? null,
			[rootName],
		);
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
				await createFolderPath(context, rootFolderId, segments);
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
			const parentId = await createFolderPath(
				context,
				rootFolderId,
				folderSegments,
			);
			const objectKey = generateObjectKey(extensionOf(fileName));
			const meter = createHash("sha256");
			const transform = new Transform({
				transform(chunk: Buffer, _encoding, callback) {
					meter.update(chunk);
					callback(null, chunk);
				},
			});
			const entryStream = entry as unknown as Readable;
			await targetAdapter.putObject(objectKey, entryStream.pipe(transform), {
				contentType: guessMimeType(fileName),
				contentLength: uncompressed > 0 ? uncompressed : null,
			});
			await insertFileNode(context, {
				parentId,
				name: fileName,
				size: uncompressed,
				checksum: meter.digest("hex"),
				mimeType: guessMimeType(fileName),
				objectKey,
				connectionId: connection.id,
				createdById: task.userId,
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

async function hashStream(stream: Readable): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of stream) hash.update(chunk as Buffer);
	return hash.digest("hex");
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
	const sourceAdapter = adapterForConnection(context, source);
	const targetAdapter = adapterForConnection(context, target);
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
			const targetStat = await targetAdapter.statObject(item.objectKey);
			if (targetStat) {
				if (item.checksum) {
					const existing = await targetAdapter.getObject(item.objectKey);
					const existingHash = await hashStream(existing.stream);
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
				await ensureTargetPlacement(
					context,
					item.nodeId,
					target.id,
					item.objectKey,
					targetStat.size,
					item.checksum,
				);
				continue;
			}
			const sourceObject = await sourceAdapter.getObject(item.objectKey);
			const hash = createHash("sha256");
			const meter = new Transform({
				transform(chunk: Buffer, _encoding, callback) {
					hash.update(chunk);
					callback(null, chunk);
				},
			});
			const size = sourceObject.size;
			await targetAdapter.putObject(
				item.objectKey,
				sourceObject.stream.pipe(meter),
				{
					contentLength: size,
				},
			);
			const actualChecksum = hash.digest("hex");
			if (item.checksum && actualChecksum !== item.checksum) {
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
			await ensureTargetPlacement(
				context,
				item.nodeId,
				target.id,
				item.objectKey,
				size,
				item.checksum,
			);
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

async function ensureTargetPlacement(
	context: ApiContext,
	nodeId: string,
	connectionId: string,
	objectKey: string,
	size: number,
	checksum: string | null,
): Promise<void> {
	const existing = await context.db
		.select({ id: objectPlacements.id })
		.from(objectPlacements)
		.where(
			and(
				eq(objectPlacements.nodeId, nodeId),
				eq(objectPlacements.connectionId, connectionId),
				eq(objectPlacements.status, "active"),
			),
		)
		.limit(1);
	if (existing.length) return;
	const now = new Date();
	await context.db
		.insert(objectPlacements)
		.values({
			id: newId("plc"),
			nodeId,
			connectionId,
			objectKey,
			size,
			checksum,
			status: "active",
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoNothing();
}

async function runThumbnail(deps: Services, nodeId: string): Promise<void> {
	const context = systemContext(deps);
	const node = await getNodeById(context.db, nodeId);
	if (!node || node.deletedAt || node.type !== "file") return;
	const mime = node.mimeType ?? "";
	if (!mime.startsWith("image/") || mime === "image/svg+xml") return;
	const placement = await placementFor(context, nodeId);
	if (!placement) return;
	const adapter = adapterForConnection(context, placement.connection);
	const object = await adapter.getObject(placement.placement.objectKey);
	const thumbDir = join(context.storage.rootDir, ".thumbnails");
	await mkdir(thumbDir, { recursive: true });
	const target = join(thumbDir, `${nodeId}.webp`);
	const temporary = `${target}.tmp-${crypto.randomUUID()}`;
	try {
		await pipeline(
			object.stream,
			sharp()
				.rotate()
				.resize({ width: 320, height: 320, fit: "inside" })
				.webp({ quality: 78 }),
			createWriteStream(temporary),
		);
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

async function runTrashCleanup(deps: Services): Promise<void> {
	const context = systemContext(deps);
	const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
	const rows = await context.db
		.select()
		.from(driveNodes)
		.where(lt(driveNodes.deletedAt, cutoff));
	if (!rows.length) return;
	const ids = new Set(rows.map((row) => row.id));
	const roots = rows.filter((row) => !row.parentId || !ids.has(row.parentId));
	await purgeNodes(
		context,
		roots.map((row) => row.id),
	);
}

async function runAuditCleanup(deps: Services): Promise<void> {
	const context = systemContext(deps);
	const days = await getAuditRetentionDays(context.db);
	const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
	await context.db.delete(auditLogs).where(lt(auditLogs.createdAt, cutoff));
}

async function runUploadCleanup(deps: Services): Promise<void> {
	const context = systemContext(deps);
	const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
	const rows = await context.db
		.select()
		.from(uploadTasks)
		.where(
			and(
				inArray(uploadTasks.status, ["cancelled", "completed"]),
				lt(uploadTasks.updatedAt, cutoff),
			),
		);
	for (const row of rows) {
		await removeTempUpload(context.storage.rootDir, row.id);
		if (row.mode === "cloud" && row.storageUploadId) {
			const connection = await getConnection(context.db, row.connectionId);
			if (connection) {
				const adapter = adapterForConnection(context, connection);
				await adapter
					.abortMultipart(row.objectKey ?? "", row.storageUploadId)
					.catch(() => undefined);
			}
		}
	}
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
				case "thumbnail.generate":
					await runThumbnail(deps, String(job.data.nodeId));
					return;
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

if (import.meta.main) {
	void main();
}
