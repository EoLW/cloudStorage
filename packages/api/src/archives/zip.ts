import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ArchiveTaskRow } from "@cloudstorage/db";
import { and, archiveTasks, eq, inArray } from "@cloudstorage/db";
import { generateObjectKey } from "@cloudstorage/storage";

import { createFileSpace } from "../file-space";
import { getDefaultConnection } from "../lib/nodes";
import { createObjectModule, isObjectError } from "../objects";
import type { ArchiveTaskModuleDeps } from "./index";
import {
	ACTIVE_ARCHIVE_STATUSES,
	isActiveArchiveStatus,
	readArchiveTask,
	truncateTaskError,
} from "./state";

/**
 * 基础设施异常标记：数据库读写等底层故障需要向上抛给 BullMQ 重试，
 * 与任务内业务失败（记为 failed 并正常返回）区分。由模块自身数据库调用处打标。
 */
const INFRA_TAG: unique symbol = Symbol("archive.infrastructure");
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

/**
 * 执行 ZIP 归档任务（整任务）：打包到临时文件、上传默认连接、提交结果节点。
 *
 * - 条目边界经 shouldContinue 重读任务状态，取消在边界生效；进度由本模块单调写回。
 * - 业务失败（对象读取/打包失败、缺默认连接、提交跳过）记为 failed 并正常返回。
 * - 基础设施异常（结果对象写入失败、数据库错误等）向上抛出，交给队列重试策略。
 */
export async function executeZipTask(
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
	const workingDir = await mkdtemp(join(tmpdir(), "cloudstorage-zip-"));
	const zipPath = join(workingDir, "archive.zip");

	// 初值 5 由 queued→running 写入；running 续跑时保持既有进度且只增不减。
	let lastProgress = Math.max(5, task.progress);

	const shouldContinue = async (): Promise<boolean> => {
		try {
			const row = await readArchiveTask(db, taskId);
			return row !== null && isActiveArchiveStatus(row.status);
		} catch (error) {
			throw tagInfra(error);
		}
	};

	const onProgress = async (event: {
		processed: number;
		total: number;
	}): Promise<void> => {
		const value = Math.min(
			90,
			10 + Math.floor((event.processed / Math.max(1, event.total)) * 80),
		);
		if (value <= lastProgress) return;
		lastProgress = value;
		try {
			await db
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
	};

	try {
		const nodeIds = task.nodeIds ?? [];
		let stream: Readable;
		try {
			stream = await objects.packZip({
				roots: nodeIds.map((id) => ({ id })),
				shouldContinue,
				onProgress,
				onSkipped: () => undefined,
			});
		} catch (error) {
			if (isInfraError(error)) throw error;
			if (isObjectError(error) && error.code === "pack_aborted") {
				// 打包因任务离开非终态而中止：返回当前行，不写 failed。
				return await readArchiveTask(db, taskId);
			}
			return await markFailed(deps, taskId, error);
		}

		try {
			await pipeline(stream, createWriteStream(zipPath));
		} catch (error) {
			if (isInfraError(error)) throw error;
			if (isObjectError(error) && error.code === "pack_aborted") {
				// 取消在条目边界生效：保持 cancelled 与既有错误信息，不记失败。
				return await readArchiveTask(db, taskId);
			}
			return await markFailed(deps, taskId, error);
		}

		const connection = await getDefaultConnection(db);
		if (!connection) {
			return await markFailed(deps, taskId, "尚未配置默认存储连接");
		}
		const objectKey = generateObjectKey("zip");
		const size = await stat(zipPath).then((value) => value.size);
		// 结果对象写入属基础设施步骤：object_write_failed / 数据库错误直接上抛。
		const written = await objects.writeObject({
			connectionId: connection.id,
			objectKey,
			body: createReadStream(zipPath),
			contentType: "application/zip",
			contentLength: size,
		});

		// 提交前重读：结果上传期间任务可能已被取消，此时不提交结果节点（对象成为孤儿）。
		const beforeCommit = await readArchiveTask(db, taskId);
		if (!beforeCommit) return null;
		if (!isActiveArchiveStatus(beforeCommit.status)) return beforeCommit;

		let committed: Awaited<ReturnType<typeof fileSpace.commitFile>>;
		try {
			committed = await fileSpace.commitFile({
				parentId: beforeCommit.parentId ?? null,
				name: beforeCommit.name,
				mimeType: "application/zip",
				conflict: "keepBoth",
				source: {
					kind: "object",
					connectionId: connection.id,
					objectKey,
					size: written.size,
					checksum: written.checksum,
				},
				actorId: beforeCommit.userId,
			});
		} catch (error) {
			if (isControlPlaneRejection(error)) {
				return await markFailed(deps, taskId, error);
			}
			throw error;
		}
		if (committed.skipped) {
			return await markFailed(deps, taskId, "ZIP 文件保存被跳过");
		}

		const at = deps.now();
		const doneRows = await db
			.update(archiveTasks)
			.set({
				status: "completed",
				progress: 100,
				resultNodeId: committed.node.id,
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
		if (doneRows[0]) return doneRows[0];
		// 收尾条件未命中：任务已被取消/收尾，绝不覆盖终态。
		return await readArchiveTask(db, taskId);
	} finally {
		await rm(workingDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	}
}
