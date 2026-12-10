import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { open, rm, stat, truncate } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
	and,
	type Database,
	eq,
	gt,
	type UploadTaskRow,
	uploadParts,
	uploadTasks,
} from "@cloudstorage/db";

import { newId } from "../lib/audit";
import { isWriteBlocked } from "../lib/objects";
import { ensureUploadsDir, fileSize, tempUploadPath } from "../lib/uploads";
import { UploadError } from "./errors";
import {
	assertUploadLease,
	hasValidUploadLease,
	leaseLostError,
} from "./lease";
import { assertWritableStatus, notWritableError } from "./state";

/** 数据面转发的请求体：Web 流或任意可异步迭代的字节块。 */
export type PartBody = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

export type AppendPartInput = {
	offset: number;
	/** 请求声明的分片长度（Content-Length）；缺失时为 null，靠流长度兜底。 */
	contentLength: number | null;
	/** 客户端上报的分片校验和；只用于与内容比对，不落库。 */
	checksum: string | null;
	/** 数据面转发过来的租约标识（`x-upload-lease`）；没有它就不是合法写入者。 */
	leaseId: string | null;
	body: PartBody;
};

export type AppendPartResult = {
	uploadedBytes: number;
	completed: boolean;
};

export type PartAppenderDeps = {
	db: Database;
	rootDir: string;
	now: () => Date;
};

function toNodeStream(body: PartBody): Readable {
	const candidate = body as ReadableStream<Uint8Array>;
	if (typeof candidate.getReader === "function") {
		return Readable.fromWeb(candidate as never);
	}
	return Readable.from(body as AsyncIterable<Uint8Array>);
}

/**
 * 同一任务的分片写在进程内串行执行：临时分片是进程内资源，
 * 两个请求同时写同一偏移会互相覆盖，进度与字节就会对不上。
 * 每个请求都会新建一次 appender，所以锁必须挂在模块作用域才真的生效；
 * 跨进程仍靠「任务 + 租约 + 已写入字节」的条件更新兜底（不引入行锁）。
 */
const writeLocks = new Map<string, Promise<void>>();

async function withTaskLock<T>(
	taskId: string,
	operation: () => Promise<T>,
): Promise<T> {
	const previous = writeLocks.get(taskId) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = previous.then(() => current);
	writeLocks.set(taskId, tail);
	await previous;
	try {
		return await operation();
	} finally {
		release();
		if (writeLocks.get(taskId) === tail) {
			writeLocks.delete(taskId);
		}
	}
}

/**
 * 分片写入的唯一入口：租约、状态、只读窗口、声明大小与偏移都在落盘之前判断。
 * 进度推进是一条「任务 + 租约 + 已写入字节」的条件更新，影响 0 行即视为冲突；
 * 数据面只负责鉴权与转发请求体，不再自己判断该不该写。
 */
export function createPartAppender(deps: PartAppenderDeps) {
	const { db, rootDir, now } = deps;

	async function append(
		task: UploadTaskRow,
		input: AppendPartInput,
	): Promise<AppendPartResult> {
		if (task.mode !== "local") {
			throw new UploadError("invalid_part", "该任务不支持本地上传分片");
		}
		if (!Number.isInteger(input.offset) || input.offset < 0) {
			throw new UploadError("invalid_part", "上传偏移量不合法");
		}
		const offset = input.offset;
		const entryAt = now();
		const snapshotBytes = Number(task.uploadedBytes);
		const declaredSize = Number(task.size);

		assertWritableStatus(task.status);
		const leaseId = input.leaseId;
		if (!leaseId) {
			throw new UploadError("lease_lost", "分片请求缺少上传租约，请先取得租约");
		}
		assertUploadLease(task, leaseId, entryAt);
		// 幂等重发：偏移落后于已写入字节时只回报当前进度，不再写盘。
		if (offset < snapshotBytes) {
			return {
				uploadedBytes: snapshotBytes,
				completed: snapshotBytes >= declaredSize,
			};
		}
		if (offset > snapshotBytes) {
			throw new UploadError("offset_conflict", "上传偏移量与服务器记录不一致");
		}
		if (await isWriteBlocked(db)) {
			throw new UploadError("read_only", "文件空间正在同步，暂时处于只读状态");
		}

		const contentLength =
			input.contentLength && input.contentLength > 0
				? input.contentLength
				: null;
		if (contentLength !== null && offset + contentLength > declaredSize) {
			throw new UploadError("invalid_part", "分片超过上传任务声明的大小");
		}

		return withTaskLock(task.id, () =>
			writeLocked(
				task.id,
				offset,
				leaseId,
				contentLength,
				input.checksum,
				input.body,
			),
		);
	}

	async function writeLocked(
		taskId: string,
		offset: number,
		leaseId: string,
		contentLength: number | null,
		checksum: string | null,
		body: PartBody,
	): Promise<AppendPartResult> {
		const at = now();
		const task = await loadTask(taskId);
		if (!task) {
			throw new UploadError("task_not_found", "上传任务不存在");
		}
		// 等锁期间状态、租约与进度都可能被别的请求改掉，锁内按最新行再判一次。
		assertWritableStatus(task.status);
		assertUploadLease(task, leaseId, at);
		const uploaded = Number(task.uploadedBytes);
		if (uploaded !== offset) {
			// 快照之后进度被别的请求推进了：不覆盖他的字节，让客户端先对齐游标。
			throw new UploadError(
				"offset_conflict",
				"上传进度已被其他写入者推进，请重新对齐后继续",
			);
		}
		const declaredSize = Number(task.size);
		if (await isWriteBlocked(db)) {
			throw new UploadError("read_only", "文件空间正在同步，暂时处于只读状态");
		}

		const path = tempUploadPath(rootDir, taskId);
		await ensureUploadsDir(rootDir);
		const present = await stat(path)
			.then((value) => value.isFile())
			.catch(() => false);
		const onDisk = present ? await fileSize(path) : 0;
		if (onDisk < uploaded) {
			// 临时数据丢了：进度与账本一起归零，下一次从 0 重传才能真的继续。
			await resetTemporaryProgress(taskId, leaseId, uploaded, at);
			// 进度已归零，旧临时分片一并删掉，从 0 重传时不会留下旧尾巴。
			await rm(path, { force: true });
			throw new UploadError(
				"temp_missing",
				"服务器临时分片已丢失，请重新开始上传",
			);
		}
		if (!present) {
			const handle = await open(path, "w");
			await handle.close();
		}

		const limit = declaredSize - offset;
		const hash = createHash("sha256");
		let written = 0;
		const meter = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				written += chunk.length;
				if (written > limit) {
					callback(
						new UploadError("invalid_part", "分片超过上传任务声明的大小"),
					);
					return;
				}
				hash.update(chunk);
				callback(null, chunk);
			},
		});
		const target = createWriteStream(path, { flags: "r+", start: offset });
		try {
			await pipeline(toNodeStream(body), meter, target);
		} catch (error) {
			// 写到一半失败时把文件退回到本次写入之前，拒绝不留半截字节。
			// 模块错误原样上抛，其余交给适配器映射成 500。
			await rollback(path, offset);
			throw error;
		}
		if (written === 0) {
			await rollback(path, offset);
			throw new UploadError("invalid_part", "分片内容为空");
		}
		if (contentLength !== null && written !== contentLength) {
			await rollback(path, offset);
			throw new UploadError("invalid_part", "分片长度与 Content-Length 不一致");
		}
		const digest = hash.digest("hex");
		if (checksum && digest !== checksum.trim().toLowerCase()) {
			await rollback(path, offset);
			throw new UploadError("invalid_part", "分片校验失败，请重试");
		}

		const uploadedBytes = offset + written;
		const completed = uploadedBytes >= declaredSize;
		// 用落盘之后的时刻判定租约：写大分片可能跨越整个有效期。
		const commitAt = now();
		const advanced = await db
			.update(uploadTasks)
			.set({ uploadedBytes, updatedAt: commitAt })
			.where(
				and(
					eq(uploadTasks.id, taskId),
					eq(uploadTasks.status, "uploading"),
					eq(uploadTasks.leaseId, leaseId),
					gt(uploadTasks.leaseExpiresAt, commitAt),
					eq(uploadTasks.uploadedBytes, offset),
				),
			)
			.returning({ id: uploadTasks.id });
		if (advanced.length === 0) {
			// 条件更新落空：写入权或偏移在写入期间变了，不删可能的他人字节。
			throw await writeConflict(taskId, leaseId, commitAt);
		}

		await recordPart(task, offset, written, digest);
		return { uploadedBytes, completed };
	}

	async function loadTask(taskId: string): Promise<UploadTaskRow | undefined> {
		const rows = await db
			.select()
			.from(uploadTasks)
			.where(eq(uploadTasks.id, taskId))
			.limit(1);
		return rows[0];
	}

	/** 条件更新落空时回读一次，给出可区分的错误：租约失效、状态变化或偏移错位。 */
	async function writeConflict(
		taskId: string,
		leaseId: string,
		at: Date,
	): Promise<UploadError> {
		const row = await loadTask(taskId);
		if (!row) {
			return new UploadError("task_not_found", "上传任务不存在");
		}
		if (!hasValidUploadLease(row, leaseId, at)) {
			return leaseLostError();
		}
		if (row.status !== "uploading") {
			return notWritableError(row.status);
		}
		return new UploadError(
			"offset_conflict",
			"上传进度已被其他写入者推进，请重新对齐后继续",
		);
	}

	async function resetTemporaryProgress(
		taskId: string,
		leaseId: string,
		expectedBytes: number,
		at: Date,
	): Promise<void> {
		const reset = await db
			.update(uploadTasks)
			.set({ uploadedBytes: 0, updatedAt: at })
			.where(
				and(
					eq(uploadTasks.id, taskId),
					eq(uploadTasks.status, "uploading"),
					eq(uploadTasks.leaseId, leaseId),
					gt(uploadTasks.leaseExpiresAt, at),
					eq(uploadTasks.uploadedBytes, expectedBytes),
				),
			)
			.returning({ id: uploadTasks.id });
		if (reset.length === 0) {
			// 写入权已经不在了：不动别人的账本，交给调用方按冲突处理。
			throw await writeConflict(taskId, leaseId, at);
		}
		await db.delete(uploadParts).where(eq(uploadParts.taskId, taskId));
	}

	async function recordPart(
		task: UploadTaskRow,
		offset: number,
		size: number,
		checksum: string,
	): Promise<void> {
		const partNumber = Math.floor(offset / Math.max(1, task.chunkSize)) + 1;
		const completedAt = now();
		await db
			.insert(uploadParts)
			.values({
				id: newId("part"),
				taskId: task.id,
				partNumber,
				offset,
				size,
				checksum,
				completedAt,
			})
			.onConflictDoUpdate({
				target: [uploadParts.taskId, uploadParts.partNumber],
				set: { offset, size, checksum, completedAt },
			});
	}

	return { append };
}

async function rollback(path: string, offset: number): Promise<void> {
	await truncate(path, offset).catch(() => undefined);
}
