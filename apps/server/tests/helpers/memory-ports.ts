import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";

import type {
	QueueJobName,
	QueuePort,
	StorageService,
} from "@cloudstorage/api/context";
import type { StorageConnectionRow } from "@cloudstorage/db";
import type {
	ByteSource,
	ConnectionType,
	GetObjectResult,
	MultipartPart,
	ObjectRange,
	ObjectStat,
	StorageAdapter,
	StorageTestResult,
} from "@cloudstorage/storage";

type StoredEntry = {
	data: Buffer;
	contentType?: string;
	etag: string;
	lastModified: Date;
};

type MultipartSession = {
	key: string;
	contentType?: string;
	parts: Map<number, Buffer>;
};

async function collectBytes(body: ByteSource): Promise<Buffer> {
	if (Buffer.isBuffer(body)) return Buffer.from(body);
	if (body instanceof Uint8Array) return Buffer.from(body);
	const chunks: Buffer[] = [];
	for await (const chunk of body) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

function computeEtag(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex").slice(0, 32);
}

class MemoryStorageAdapter implements StorageAdapter {
	readonly type: ConnectionType;
	readonly basePath: string;

	constructor(
		type: ConnectionType,
		basePath: string,
		private readonly objects: Map<string, StoredEntry>,
		private readonly multiparts: Map<string, MultipartSession>,
	) {
		this.type = type;
		this.basePath = basePath;
	}

	async putObject(
		key: string,
		body: ByteSource,
		options?: { contentType?: string | null; contentLength?: number | null },
	): Promise<{ etag?: string }> {
		const data = await collectBytes(body);
		const etag = computeEtag(data);
		this.objects.set(key, {
			data,
			contentType: options?.contentType ?? undefined,
			etag,
			lastModified: new Date(),
		});
		return { etag };
	}

	async getObject(key: string, range?: ObjectRange): Promise<GetObjectResult> {
		const entry = this.objects.get(key);
		if (!entry) {
			throw new Error(`对象不存在: ${key}`);
		}
		const total = entry.data.length;
		if (range) {
			const start = Math.max(0, range.start);
			const end = Math.min(total - 1, range.end);
			const slice =
				start <= end && total > 0
					? Buffer.from(entry.data.subarray(start, end + 1))
					: Buffer.alloc(0);
			return {
				stream: Readable.from([slice]),
				size: total,
				contentLength: slice.length,
				range: { start, end, total },
				contentType: entry.contentType,
				etag: entry.etag,
				lastModified: entry.lastModified,
			};
		}
		const copy = Buffer.from(entry.data);
		return {
			stream: Readable.from([copy]),
			size: total,
			contentLength: total,
			contentType: entry.contentType,
			etag: entry.etag,
			lastModified: entry.lastModified,
		};
	}

	async statObject(key: string): Promise<ObjectStat | null> {
		const entry = this.objects.get(key);
		if (!entry) return null;
		return {
			size: entry.data.length,
			etag: entry.etag,
			contentType: entry.contentType,
			lastModified: entry.lastModified,
		};
	}

	async deleteObject(key: string): Promise<void> {
		this.objects.delete(key);
	}

	async copyObject(sourceKey: string, destinationKey: string): Promise<void> {
		const entry = this.objects.get(sourceKey);
		if (!entry) {
			throw new Error(`源对象不存在: ${sourceKey}`);
		}
		const copied = Buffer.from(entry.data);
		this.objects.set(destinationKey, {
			data: copied,
			contentType: entry.contentType,
			etag: computeEtag(copied),
			lastModified: new Date(),
		});
	}

	async *listObjects(
		prefix = "",
	): AsyncGenerator<{ key: string; size: number }> {
		for (const [key, entry] of this.objects.entries()) {
			if (!prefix || key.startsWith(prefix)) {
				yield { key, size: entry.data.length };
			}
		}
	}

	async createMultipart(
		key: string,
		contentType?: string | null,
	): Promise<{ uploadId: string }> {
		const uploadId = `mem-upload-${randomUUID()}`;
		this.multiparts.set(uploadId, {
			key,
			contentType: contentType ?? undefined,
			parts: new Map(),
		});
		return { uploadId };
	}

	async presignUploadPart(
		key: string,
		uploadId: string,
		partNumber: number,
	): Promise<string> {
		if (!this.multiparts.has(uploadId)) {
			throw new Error(`分片上传会话不存在: ${uploadId}`);
		}
		return `memory://upload/${encodeURIComponent(key)}?uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`;
	}

	async completeMultipart(
		key: string,
		uploadId: string,
		parts: MultipartPart[],
	): Promise<void> {
		const session = this.multiparts.get(uploadId);
		if (!session || session.key !== key) {
			throw new Error(`分片上传会话不存在: ${uploadId}`);
		}
		const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
		const buffers = sorted.map(
			(part) => session.parts.get(part.partNumber) ?? Buffer.alloc(0),
		);
		const data = Buffer.concat(buffers);
		this.objects.set(key, {
			data,
			contentType: session.contentType,
			etag: computeEtag(data),
			lastModified: new Date(),
		});
		this.multiparts.delete(uploadId);
	}

	async abortMultipart(_key: string, uploadId: string): Promise<void> {
		this.multiparts.delete(uploadId);
	}

	async test(): Promise<StorageTestResult> {
		return {
			ok: true,
			read: true,
			write: true,
			delete: true,
			cors: true,
			message: "memory storage ok",
		};
	}
}

export type MemoryStorageService = StorageService & {
	readonly removedThumbnails: string[];
	hasObject(connectionId: string, key: string): boolean;
	readObject(connectionId: string, key: string): Buffer | null;
	listKeys(connectionId: string): string[];
	clear(): void;
};

export function createMemoryStorageService(
	rootDir = "/memory-storage",
): MemoryStorageService {
	const buckets = new Map<string, Map<string, StoredEntry>>();
	// 分段上传会话与对象一样属于存储服务，不随 adapterFor 每次新建适配器而丢失。
	const multiparts = new Map<string, MultipartSession>();
	const removedThumbnails: string[] = [];

	function bucketFor(connectionId: string): Map<string, StoredEntry> {
		let bucket = buckets.get(connectionId);
		if (!bucket) {
			bucket = new Map();
			buckets.set(connectionId, bucket);
		}
		return bucket;
	}

	return {
		rootDir,
		removedThumbnails,
		adapterFor(connection: StorageConnectionRow): StorageAdapter {
			return new MemoryStorageAdapter(
				connection.type as ConnectionType,
				connection.basePath,
				bucketFor(connection.id),
				multiparts,
			);
		},
		async removeThumbnail(nodeId: string): Promise<void> {
			removedThumbnails.push(nodeId);
		},
		hasObject(connectionId: string, key: string): boolean {
			return buckets.get(connectionId)?.has(key) ?? false;
		},
		readObject(connectionId: string, key: string): Buffer | null {
			const entry = buckets.get(connectionId)?.get(key);
			return entry ? Buffer.from(entry.data) : null;
		},
		listKeys(connectionId: string): string[] {
			return [...(buckets.get(connectionId)?.keys() ?? [])];
		},
		clear(): void {
			buckets.clear();
			multiparts.clear();
			removedThumbnails.length = 0;
		},
	};
}

export type RecordedQueueJob = {
	name: QueueJobName;
	payload: Record<string, unknown>;
	options?: { jobId?: string; delayMs?: number };
};

export type MemoryQueuePort = QueuePort & {
	readonly jobs: RecordedQueueJob[];
	failNext(error?: Error): void;
	clear(): void;
};

export function createMemoryQueuePort(): MemoryQueuePort {
	const jobs: RecordedQueueJob[] = [];
	let nextError: Error | null = null;

	return {
		jobs,
		async enqueue(name, payload, options) {
			if (nextError) {
				const err = nextError;
				nextError = null;
				throw err;
			}
			jobs.push({ name, payload, options });
			return undefined;
		},
		async health() {
			return true;
		},
		failNext(error = new Error("memory queue error")) {
			nextError = error;
		},
		clear() {
			jobs.length = 0;
			nextError = null;
		},
	};
}
