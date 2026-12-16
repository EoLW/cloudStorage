import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { Transform } from "node:stream";

import {
	type Database,
	eq,
	type StorageConnectionRow,
	storageConnections,
} from "@cloudstorage/db";
import {
	type ByteSource,
	type GetObjectResult,
	type ObjectRange,
	type ObjectStat,
	sha256Hex,
} from "@cloudstorage/storage";

import type { StorageService } from "../context";
import { isObjectError, ObjectError } from "./errors";
import { resolveFile } from "./placement";

function wrapReadError(error: unknown): ObjectError {
	if (isObjectError(error)) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new ObjectError("object_read_failed", `对象读取失败：${message}`);
}

function wrapWriteError(error: unknown): ObjectError {
	if (isObjectError(error)) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new ObjectError("object_write_failed", `对象写入失败：${message}`);
}

async function requireConnection(
	db: Database,
	connectionId: string,
	code: "object_read_failed" | "object_write_failed",
): Promise<StorageConnectionRow> {
	const rows = await db
		.select()
		.from(storageConnections)
		.where(eq(storageConnections.id, connectionId))
		.limit(1);
	const connection = rows[0];
	if (!connection) {
		throw new ObjectError(code, `存储连接不存在：${connectionId}`);
	}
	return connection;
}

/** 解析文件并读取对象元数据；存储 stat 异常包装为 object_read_failed，对象不存在时 stat 为 null。 */
export async function statFile(
	db: Database,
	storage: StorageService,
	nodeId: string,
) {
	const resolved = await resolveFile(db, nodeId);
	const adapter = storage.adapterFor(resolved.connection);
	let stat: ObjectStat | null;
	try {
		stat = await adapter.statObject(resolved.placement.objectKey);
	} catch (error) {
		throw wrapReadError(error);
	}
	return { ...resolved, stat };
}

/** 解析文件并读取对象内容，可按 Range 读取；适配器异常包装为 object_read_failed。 */
export async function readObject(
	db: Database,
	storage: StorageService,
	nodeId: string,
	range?: ObjectRange,
) {
	const resolved = await resolveFile(db, nodeId);
	const adapter = storage.adapterFor(resolved.connection);
	let object: GetObjectResult;
	try {
		object = await adapter.getObject(resolved.placement.objectKey, range);
	} catch (error) {
		throw wrapReadError(error);
	}
	return { ...resolved, object };
}

/** 按存储连接与对象键读取对象元数据；对象不存在返回 null。 */
export async function statObjectByKey(
	db: Database,
	storage: StorageService,
	connectionId: string,
	objectKey: string,
): Promise<ObjectStat | null> {
	const connection = await requireConnection(
		db,
		connectionId,
		"object_read_failed",
	);
	const adapter = storage.adapterFor(connection);
	try {
		return await adapter.statObject(objectKey);
	} catch (error) {
		throw wrapReadError(error);
	}
}

/** 按存储连接与对象键读取对象内容，可按 Range 读取。 */
export async function readObjectByKey(
	db: Database,
	storage: StorageService,
	connectionId: string,
	objectKey: string,
	range?: ObjectRange,
): Promise<GetObjectResult> {
	const connection = await requireConnection(
		db,
		connectionId,
		"object_read_failed",
	);
	const adapter = storage.adapterFor(connection);
	try {
		return await adapter.getObject(objectKey, range);
	} catch (error) {
		throw wrapReadError(error);
	}
}

export type WriteObjectInput = {
	connectionId: string;
	objectKey: string;
	body: ByteSource;
	contentType?: string | null;
	contentLength?: number | null;
};

export type WriteObjectResult = { size: number; checksum: string };

/**
 * 流式写入对象并同时计算 SHA-256：写入与哈希只有这一份实现。
 * 写入失败包装为 object_write_failed；成功返回实际写入字节数与十六进制校验和。
 */
export async function writeObject(
	db: Database,
	storage: StorageService,
	input: WriteObjectInput,
): Promise<WriteObjectResult> {
	const connection = await requireConnection(
		db,
		input.connectionId,
		"object_write_failed",
	);
	const adapter = storage.adapterFor(connection);
	const contentType = input.contentType ?? null;

	if (Buffer.isBuffer(input.body) || input.body instanceof Uint8Array) {
		const buffer = Buffer.isBuffer(input.body)
			? input.body
			: Buffer.from(input.body);
		const checksum = sha256Hex(buffer);
		try {
			await adapter.putObject(input.objectKey, buffer, {
				contentType,
				contentLength: input.contentLength ?? buffer.length,
			});
		} catch (error) {
			throw wrapWriteError(error);
		}
		return { size: buffer.length, checksum };
	}

	const source = input.body;
	const hash = createHash("sha256");
	let size = 0;
	const meter = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			hash.update(buffer);
			size += buffer.length;
			callback(null, buffer);
		},
	});
	// 源流报错时转发给计量流：pipe 自身不转发 error，否则下游会等待到永不结束。
	source.on("error", (error) => {
		meter.destroy(error instanceof Error ? error : new Error(String(error)));
	});
	const metered = source.pipe(meter);
	try {
		await adapter.putObject(input.objectKey, metered, {
			contentType,
			contentLength: input.contentLength ?? null,
		});
	} catch (error) {
		source.destroy();
		throw wrapWriteError(error);
	}
	return { size, checksum: hash.digest("hex") };
}

/** 流式读取并计算 SHA-256（十六进制）；不缓存整段内容，流报错包装为 object_read_failed。 */
export async function hashStream(stream: Readable): Promise<string> {
	const hash = createHash("sha256");
	try {
		for await (const chunk of stream) {
			hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
	} catch (error) {
		throw wrapReadError(error);
	}
	return hash.digest("hex");
}
