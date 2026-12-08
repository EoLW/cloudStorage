import type { Dirent } from "node:fs";
import { createReadStream, createWriteStream } from "node:fs";
import {
	copyFile,
	mkdir,
	readdir,
	rm,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type {
	ByteSource,
	GetObjectResult,
	ObjectRange,
	ObjectStat,
	StorageAdapter,
	StorageTestResult,
} from "./types";

export type LocalAdapterOptions = {
	rootDir: string;
};

function isInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export class LocalStorageAdapter implements StorageAdapter {
	readonly type = "local" as const;
	readonly basePath = "";
	readonly rootDir: string;

	constructor(options: LocalAdapterOptions) {
		this.rootDir = resolve(options.rootDir);
	}

	private fullPath(key: string): string {
		const normalized = key.replace(/\\/g, "/").replace(/^\/+/, "");
		if (!normalized || normalized.includes("\0")) {
			throw new Error("对象键不合法");
		}
		const candidate = resolve(this.rootDir, normalized);
		if (!isInside(this.rootDir, candidate) || candidate === this.rootDir) {
			throw new Error("对象键越界");
		}
		return candidate;
	}

	async ensureRoot(): Promise<void> {
		await mkdir(this.rootDir, { recursive: true });
	}

	async putObject(
		key: string,
		body: ByteSource,
		_options?: { contentType?: string | null; contentLength?: number | null },
	): Promise<{ etag?: string }> {
		const target = this.fullPath(key);
		await mkdir(dirname(target), { recursive: true });
		if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
			await writeFile(target, body);
			return {};
		}
		await pipeline(body as NodeJS.ReadableStream, createWriteStream(target));
		return {};
	}

	async getObject(key: string, range?: ObjectRange): Promise<GetObjectResult> {
		const target = this.fullPath(key);
		const info = await stat(target);
		let start = 0;
		let end = info.size - 1;
		if (range) {
			start = Math.max(0, range.start);
			end = Math.min(info.size - 1, range.end);
		}
		const stream = createReadStream(target, { start, end });
		const contentLength = info.size === 0 ? 0 : end - start + 1;
		return {
			stream,
			size: info.size,
			contentLength,
			range: range ? { start, end, total: info.size } : undefined,
			etag: `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`,
		};
	}

	async statObject(key: string): Promise<ObjectStat | null> {
		try {
			const info = await stat(this.fullPath(key));
			if (!info.isFile()) return null;
			return {
				size: info.size,
				etag: `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`,
				lastModified: info.mtime,
			};
		} catch {
			return null;
		}
	}

	async deleteObject(key: string): Promise<void> {
		try {
			await unlink(this.fullPath(key));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	async copyObject(sourceKey: string, destinationKey: string): Promise<void> {
		const source = this.fullPath(sourceKey);
		const destination = this.fullPath(destinationKey);
		await mkdir(dirname(destination), { recursive: true });
		await copyFile(source, destination);
	}

	async *listObjects(
		prefix = "",
	): AsyncGenerator<{ key: string; size: number }> {
		const start = this.fullPath(prefix || ".cloudstorage-root-probe");
		const directory = prefix ? start : this.rootDir;
		yield* this.walk(directory, prefix);
	}

	private async *walk(
		directory: string,
		prefix: string,
	): AsyncGenerator<{ key: string; size: number }> {
		let entries: Dirent[];
		try {
			entries = await readdir(directory, {
				withFileTypes: true,
				encoding: "utf8",
			});
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".") && !prefix) continue;
			const full = join(directory, entry.name);
			const key = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				yield* this.walk(full, key);
			} else if (entry.isFile()) {
				const info = await stat(full);
				yield { key: key.split(sep).join("/"), size: info.size };
			}
		}
	}

	async createMultipart(): Promise<{ uploadId: string }> {
		throw new Error("本地存储不支持云端分片上传");
	}

	async presignUploadPart(): Promise<string> {
		throw new Error("本地存储不支持云端分片上传");
	}

	async completeMultipart(): Promise<void> {
		throw new Error("本地存储不支持云端分片上传");
	}

	async abortMultipart(): Promise<void> {
		throw new Error("本地存储不支持云端分片上传");
	}

	async test(): Promise<StorageTestResult> {
		const probeKey = `.probe-${Date.now()}-${Math.random().toString(16).slice(2)}`;
		try {
			await this.putObject(probeKey, Buffer.from("ok"));
			const read = await this.getObject(probeKey);
			const chunks: Buffer[] = [];
			for await (const chunk of read.stream as Readable)
				chunks.push(Buffer.from(chunk));
			await this.deleteObject(probeKey);
			const ok = Buffer.concat(chunks).toString() === "ok";
			return {
				ok,
				read: ok,
				write: true,
				delete: true,
				cors: true,
				message: ok ? "本地存储连接正常" : "本地存储读写校验失败",
			};
		} catch (error) {
			await rm(this.fullPath(probeKey), { force: true }).catch(() => undefined);
			return {
				ok: false,
				read: false,
				write: false,
				delete: false,
				cors: true,
				message: `本地存储不可用：${(error as Error).message}`,
			};
		}
	}
}
