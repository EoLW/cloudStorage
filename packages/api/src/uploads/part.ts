import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { open, stat, truncate } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
	and,
	type Database,
	eq,
	type UploadTaskRow,
	uploadParts,
	uploadTasks,
} from "@cloudstorage/db";

import { newId } from "../lib/audit";
import { isWriteBlocked } from "../lib/objects";
import { ensureUploadsDir, fileSize, tempUploadPath } from "../lib/uploads";
import { UploadError } from "./errors";
import { assertWritableStatus } from "./state";

/** 数据面转发的请求体：Web 流或任意可异步迭代的字节块。 */
export type PartBody = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

export type AppendPartInput = {
	offset: number;
	/** 请求声明的分片长度（Content-Length）；缺失时为 null，靠流长度兜底。 */
	contentLength: number | null;
	/** 客户端上报的分片校验和；只用于与内容比对，不落库。 */
	checksum: string | null;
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
 * 分片写入的唯一入口：状态、只读窗口、声明大小与偏移都在落盘之前判断。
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
		assertWritableStatus(task.status);
		if (await isWriteBlocked(db)) {
			throw new UploadError("read_only", "文件空间正在同步，暂时处于只读状态");
		}

		const offset = input.offset;
		const uploaded = Number(task.uploadedBytes);
		const declaredSize = Number(task.size);
		// 幂等重发：偏移落后于已写入字节时只回报当前进度，不再写盘。
		if (offset < uploaded) {
			return {
				uploadedBytes: uploaded,
				completed: uploaded >= declaredSize,
			};
		}
		if (offset > uploaded) {
			throw new UploadError("offset_conflict", "上传偏移量与服务器记录不一致");
		}

		const contentLength =
			input.contentLength && input.contentLength > 0
				? input.contentLength
				: null;
		if (contentLength !== null && offset + contentLength > declaredSize) {
			throw new UploadError("invalid_part", "分片超过上传任务声明的大小");
		}

		const path = tempUploadPath(rootDir, task.id);
		await ensureUploadsDir(rootDir);
		const present = await stat(path)
			.then((value) => value.isFile())
			.catch(() => false);
		if (!present) {
			if (uploaded > 0) {
				throw new UploadError(
					"temp_missing",
					"服务器临时分片已丢失，请重新开始上传",
				);
			}
			const handle = await open(path, "w");
			await handle.close();
		}
		const onDisk = await fileSize(path);
		if (onDisk < uploaded) {
			throw new UploadError(
				"temp_missing",
				"服务器临时分片不完整，请重新开始上传",
			);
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
			await pipeline(toNodeStream(input.body), meter, target);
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
		if (input.checksum && digest !== input.checksum.trim().toLowerCase()) {
			await rollback(path, offset);
			throw new UploadError("invalid_part", "分片校验失败，请重试");
		}

		const uploadedBytes = offset + written;
		const completed = uploadedBytes >= declaredSize;
		const advanced = await db
			.update(uploadTasks)
			.set({ uploadedBytes, updatedAt: now() })
			.where(
				and(
					eq(uploadTasks.id, task.id),
					eq(uploadTasks.status, "uploading"),
					eq(uploadTasks.uploadedBytes, offset),
				),
			)
			.returning({ id: uploadTasks.id });
		if (advanced.length === 0) {
			// 进度已被其他请求推进，或任务在写入期间离开上传中；不删可能的他人字节。
			throw new UploadError(
				"offset_conflict",
				"上传进度已被其他请求推进，请重新对齐后继续",
			);
		}

		await recordPart(task, offset, written, digest);
		return { uploadedBytes, completed };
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
