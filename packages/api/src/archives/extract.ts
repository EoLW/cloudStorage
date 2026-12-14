import type { Readable } from "node:stream";
import type { ArchiveTaskRow } from "@cloudstorage/db";
import { and, archiveTasks, eq, inArray } from "@cloudstorage/db";
import { generateObjectKey } from "@cloudstorage/storage";
import unzipper from "unzipper";

import { createFileSpace } from "../file-space";
import { appendUniqueSuffix, extensionOf, guessMimeType } from "../lib/names";
import { getChildren, getDefaultConnection } from "../lib/nodes";
import { createObjectModule, isObjectError } from "../objects";
import type { ArchiveTaskModuleDeps } from "./index";
import {
	ACTIVE_ARCHIVE_STATUSES,
	isActiveArchiveStatus,
	readArchiveTask,
	truncateTaskError,
} from "./state";

/** 解压限制与错误文案保持旧实现不变。 */
const MAX_ENTRIES = 10_000;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024 * 1024;
const MAX_RATIO = 100;
const SOURCE_MISSING_MESSAGE = "ZIP 文件内容不存在";

/**
 * 基础设施异常标记：数据库读写等底层故障需要向上抛给 BullMQ 重试，
 * 与任务内业务失败（记为 failed 并正常返回）区分。由模块自身数据库调用处打标。
 */
const INFRA_TAG: unique symbol = Symbol("archive.extract.infrastructure");
type InfraTaggedError = Error & { [INFRA_TAG]?: true };

function tagInfra(error: unknown): Error {
	const normalized = error instanceof Error ? error : new Error(String(error));
	(normalized as InfraTaggedError)[INFRA_TAG] = true;
	return normalized;
}

function isInfraError(error: unknown): boolean {
	return (
		error instanceof Error && (error as InfraTaggedError)[INFRA_TAG] === true
	);
}

/**
 * FileSpace 的业务拒绝沿用控制面错误码；模块不依赖 oRPC，只按稳定 code 识别为业务失败。
 * 其余提交异常（数据库等）视为基础设施异常继续上抛。
 */
const CONTROL_PLANE_REJECTION_CODES = new Set([
	"BAD_REQUEST",
	"UNAUTHORIZED",
	"FORBIDDEN",
	"NOT_FOUND",
	"CONFLICT",
	"GONE",
	"TOO_MANY_REQUESTS",
]);

function isControlPlaneRejection(error: unknown): error is Error {
	if (!(error instanceof Error)) return false;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" && CONTROL_PLANE_REJECTION_CODES.has(code);
}

/** 对象模块调用：ObjectError 属业务失败原样上抛，其余（数据库等）按基础设施异常打标。 */
async function objectStep<T>(step: () => Promise<T>): Promise<T> {
	try {
		return await step();
	} catch (error) {
		if (isObjectError(error)) throw error;
		throw tagInfra(error);
	}
}

/** FileSpace 调用：控制面业务拒绝原样上抛，其余（数据库等）按基础设施异常打标。 */
async function fileSpaceStep<T>(step: () => Promise<T>): Promise<T> {
	try {
		return await step();
	} catch (error) {
		if (isControlPlaneRejection(error)) throw error;
		throw tagInfra(error);
	}
}

async function readTaskOrInfra(
	db: ArchiveTaskModuleDeps["db"],
	taskId: string,
): Promise<ArchiveTaskRow | null> {
	try {
		return await readArchiveTask(db, taskId);
	} catch (error) {
		throw tagInfra(error);
	}
}

async function getChildrenOrInfra(
	db: ArchiveTaskModuleDeps["db"],
	parentId: string | null,
): Promise<Awaited<ReturnType<typeof getChildren>>> {
	try {
		return await getChildren(db, parentId);
	} catch (error) {
		throw tagInfra(error);
	}
}

async function getDefaultConnectionOrInfra(
	db: ArchiveTaskModuleDeps["db"],
): Promise<Awaited<ReturnType<typeof getDefaultConnection>>> {
	try {
		return await getDefaultConnection(db);
	} catch (error) {
		throw tagInfra(error);
	}
}

async function markFailed(
	deps: ArchiveTaskModuleDeps,
	taskId: string,
	error: unknown,
): Promise<ArchiveTaskRow | null> {
	const at = deps.now();
	const rows = await deps.db
		.update(archiveTasks)
		.set({
			status: "failed",
			error: truncateTaskError(error),
			updatedAt: at,
			finishedAt: at,
		})
		.where(
			and(
				eq(archiveTasks.id, taskId),
				inArray(archiveTasks.status, [...ACTIVE_ARCHIVE_STATUSES]),
			),
		)
		.returning();
	if (rows[0]) return rows[0];
	// 条件未命中（被取消或已收尾）：绝不覆盖终态，重读返回当前行。
	return readArchiveTask(deps.db, taskId);
}

async function writeProgress(
	deps: ArchiveTaskModuleDeps,
	taskId: string,
	value: number,
): Promise<void> {
	try {
		await deps.db
			.update(archiveTasks)
			.set({ progress: value, updatedAt: deps.now() })
			.where(
				and(
					eq(archiveTasks.id, taskId),
					inArray(archiveTasks.status, [...ACTIVE_ARCHIVE_STATUSES]),
				),
			);
	} catch (error) {
		throw tagInfra(error);
	}
}

/**
 * 执行解压任务（整任务）：读取源 ZIP 对象，逐条创建目录/写入解压对象/提交文件节点。
 *
 * - 保持旧 runExtractTask 的解压语义：根目录命名与去 .zip 后缀、zip-slip 与符号链接跳过、
 *   条目数/总量/压缩比上限与文案、同名 keepBoth；对象读写与哈希都走对象模块。
 * - 每个条目边界重读任务状态，cancelled 时 drain 当前条目并停止；收尾一律条件更新
 *   WHERE status IN ('queued','running')，绝不覆盖 cancelled/failed/completed。
 * - 业务失败（源节点/放置缺失、读取失败、缺默认连接、解压/限制/提交类失败）条件更新为
 *   failed（错误截断 500）并正常返回；数据库等基础设施异常向上抛出交给队列重试。
 */
export async function executeExtractTask(
	deps: ArchiveTaskModuleDeps,
	task: ArchiveTaskRow,
): Promise<ArchiveTaskRow | null> {
	const { db, storage } = deps;
	const taskId = task.id;
	const objects = createObjectModule({ db, storage, now: deps.now });
	const fileSpace = createFileSpace({
		db,
		storage,
		queue: deps.queue,
		now: deps.now,
	});

	let sourceStream: Readable | undefined;
	let parser: ReturnType<typeof unzipper.Parse> | undefined;
	let onSourceError: ((error: Error) => void) | undefined;

	try {
		// 源 ZIP：节点/放置缺失或读取失败均属业务失败，不抛出到队列。
		if (!task.sourceNodeId) throw new Error(SOURCE_MISSING_MESSAGE);
		const sourceNodeId = task.sourceNodeId;
		let source: Awaited<ReturnType<typeof objects.resolveFile>>;
		try {
			source = await objectStep(() => objects.resolveFile(sourceNodeId));
		} catch (error) {
			if (isObjectError(error) && error.code === "placement_missing") {
				throw new Error(SOURCE_MISSING_MESSAGE);
			}
			throw error;
		}
		const object = await objectStep(() =>
			objects.readObjectByKey(source.connection.id, source.placement.objectKey),
		);
		sourceStream = object.stream;

		const connection = await getDefaultConnectionOrInfra(db);
		if (!connection) throw new Error("尚未配置默认存储连接");

		const siblings = await getChildrenOrInfra(db, task.parentId ?? null);
		// 手工插入的任务 name 可能仍带 .zip；根目录名必须去后缀并追加唯一后缀。
		const rootName = appendUniqueSuffix(
			task.name.replace(/\.zip$/i, ""),
			new Set(siblings.map((row) => row.nameNormalized)),
		);
		const { folderId: rootFolderId } = await fileSpaceStep(() =>
			fileSpace.ensureFolderPath({
				parentId: task.parentId ?? null,
				segments: [rootName],
				actorId: task.userId,
			}),
		);
		if (!rootFolderId) throw new Error("无法创建解压目录");

		const entryParser = sourceStream.pipe(
			unzipper.Parse({ forceStream: true }),
		);
		parser = entryParser;
		onSourceError = (error: Error) => {
			entryParser.destroy(error);
		};
		sourceStream.once("error", onSourceError);

		let entries = 0;
		let totalBytes = 0;
		let lastProgress = Math.max(5, task.progress);
		let halted = false;

		for await (const entry of entryParser) {
			// 条目边界重读任务状态：离开 queued/running 即丢弃当前条目并停止。
			const latest = await readTaskOrInfra(db, taskId);
			if (!latest || !isActiveArchiveStatus(latest.status)) {
				entry.on("error", () => undefined);
				entry.autodrain();
				halted = true;
				break;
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
				await fileSpaceStep(() =>
					fileSpace.ensureFolderPath({
						parentId: rootFolderId,
						segments,
						actorId: task.userId,
					}),
				);
				continue;
			}

			const uncompressed = Number(entry.vars?.uncompressedSize ?? 0);
			const compressed = Number(entry.vars?.compressedSize ?? 0);
			totalBytes += uncompressed;
			if (totalBytes > MAX_TOTAL_BYTES) {
				throw new Error("ZIP 解压总量超过限制");
			}
			if (compressed > 0 && uncompressed / compressed > MAX_RATIO) {
				throw new Error("ZIP 压缩比异常，已拒绝解压");
			}

			const fileName = segments[segments.length - 1] ?? "";
			const folderSegments = segments.slice(0, -1);
			const { folderId: parentId } = await fileSpaceStep(() =>
				fileSpace.ensureFolderPath({
					parentId: rootFolderId,
					segments: folderSegments,
					actorId: task.userId,
				}),
			);

			const objectKey = generateObjectKey(extensionOf(fileName));
			const written = await objectStep(() =>
				objects.writeObject({
					connectionId: connection.id,
					objectKey,
					body: entry as unknown as Readable,
					contentType: guessMimeType(fileName),
					contentLength: uncompressed > 0 ? uncompressed : null,
				}),
			);
			await fileSpaceStep(() =>
				fileSpace.commitFile({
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
				}),
			);

			const progress = Math.min(
				95,
				5 + Math.floor((entries / Math.max(entries, 100)) * 80),
			);
			if (progress > lastProgress) {
				lastProgress = progress;
				await writeProgress(deps, taskId, progress);
			}
		}

		if (halted) return await readTaskOrInfra(db, taskId);

		const at = deps.now();
		let doneRows: ArchiveTaskRow[];
		try {
			doneRows = await db
				.update(archiveTasks)
				.set({
					status: "completed",
					progress: 100,
					resultNodeId: rootFolderId,
					error: null,
					updatedAt: at,
					finishedAt: at,
				})
				.where(
					and(
						eq(archiveTasks.id, taskId),
						inArray(archiveTasks.status, [...ACTIVE_ARCHIVE_STATUSES]),
					),
				)
				.returning();
		} catch (error) {
			throw tagInfra(error);
		}
		if (doneRows[0]) return doneRows[0];
		// 收尾条件未命中：任务已被取消/收尾，绝不覆盖终态。
		return await readTaskOrInfra(db, taskId);
	} catch (error) {
		if (isInfraError(error)) throw error;
		return await markFailed(deps, taskId, error);
	} finally {
		if (sourceStream) {
			if (onSourceError) sourceStream.off("error", onSourceError);
			// 收尾阶段释放源流；之后到达的流错误不再影响已结束的任务。
			sourceStream.on("error", () => undefined);
		}
		if (parser) {
			parser.on("error", () => undefined);
			parser.destroy();
		}
		sourceStream?.destroy();
	}
}
