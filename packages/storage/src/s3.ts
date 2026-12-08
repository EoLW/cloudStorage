import type { Readable } from "node:stream";
import {
	AbortMultipartUploadCommand,
	CompleteMultipartUploadCommand,
	CopyObjectCommand,
	CreateMultipartUploadCommand,
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
	UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { joinObjectKey, sanitizeBasePath } from "./keys";
import type {
	ByteSource,
	ConnectionType,
	GetObjectResult,
	MultipartPart,
	ObjectRange,
	ObjectStat,
	StorageAdapter,
	StorageConnectionConfig,
	StorageTestResult,
} from "./types";

export class S3StorageAdapter implements StorageAdapter {
	readonly type: ConnectionType;
	readonly basePath: string;
	private readonly client: S3Client;
	private readonly bucket: string;
	private readonly endpoint: string | null;

	constructor(config: StorageConnectionConfig) {
		if (!config.bucket) throw new Error("缺少 Bucket 配置");
		this.type = config.type;
		this.basePath = sanitizeBasePath(config.basePath);
		this.bucket = config.bucket;
		this.endpoint = config.endpoint?.trim() || null;
		this.client = new S3Client({
			region: config.region?.trim() || "us-east-1",
			endpoint: this.endpoint ?? undefined,
			forcePathStyle: config.forcePathStyle ?? false,
			credentials: {
				accessKeyId: config.accessKeyId ?? "",
				secretAccessKey: config.secretAccessKey ?? "",
			},
			requestHandler: { requestTimeout: 30_000, connectionTimeout: 10_000 },
			maxAttempts: 2,
		});
	}

	private fullKey(key: string): string {
		return joinObjectKey(this.basePath, key);
	}

	async putObject(
		key: string,
		body: ByteSource,
		options?: { contentType?: string | null; contentLength?: number | null },
	): Promise<{ etag?: string }> {
		if (body instanceof Uint8Array) {
			const result = await this.client.send(
				new PutObjectCommand({
					Bucket: this.bucket,
					Key: this.fullKey(key),
					Body: body,
					ContentType: options?.contentType ?? undefined,
					ContentLength: body.byteLength,
				}),
			);
			return { etag: result.ETag };
		}
		const length = options?.contentLength ?? null;
		if (length === null) {
			const chunks: Buffer[] = [];
			for await (const chunk of body as Readable)
				chunks.push(Buffer.from(chunk));
			const buffer = Buffer.concat(chunks);
			return this.putObject(key, buffer, {
				...options,
				contentLength: buffer.length,
			});
		}
		const result = await this.client.send(
			new PutObjectCommand({
				Bucket: this.bucket,
				Key: this.fullKey(key),
				Body: body as Readable,
				ContentType: options?.contentType ?? undefined,
				ContentLength: length,
			}),
		);
		return { etag: result.ETag };
	}

	async getObject(key: string, range?: ObjectRange): Promise<GetObjectResult> {
		const result = await this.client.send(
			new GetObjectCommand({
				Bucket: this.bucket,
				Key: this.fullKey(key),
				Range: range ? `bytes=${range.start}-${range.end}` : undefined,
			}),
		);
		const contentLength = Number(result.ContentLength ?? 0);
		const contentRange = result.ContentRange?.match(/bytes (\d+)-(\d+)\/(\d+)/);
		const size = contentRange ? Number(contentRange[3]) : contentLength;
		return {
			stream: result.Body as unknown as Readable,
			size,
			contentLength,
			range: range
				? { start: range.start, end: range.end, total: size }
				: undefined,
			contentType: result.ContentType,
			etag: result.ETag,
			lastModified: result.LastModified,
		};
	}

	async statObject(key: string): Promise<ObjectStat | null> {
		try {
			const result = await this.client.send(
				new HeadObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }),
			);
			return {
				size: Number(result.ContentLength ?? 0),
				etag: result.ETag,
				contentType: result.ContentType,
				lastModified: result.LastModified,
			};
		} catch (error) {
			const name = (error as { name?: string }).name;
			if (name === "NotFound" || name === "NoSuchKey" || name === "404")
				return null;
			throw error;
		}
	}

	async deleteObject(key: string): Promise<void> {
		await this.client.send(
			new DeleteObjectCommand({ Bucket: this.bucket, Key: this.fullKey(key) }),
		);
	}

	async copyObject(sourceKey: string, destinationKey: string): Promise<void> {
		await this.client.send(
			new CopyObjectCommand({
				Bucket: this.bucket,
				CopySource: `${this.bucket}/${this.fullKey(sourceKey)}`,
				Key: this.fullKey(destinationKey),
			}),
		);
	}

	async *listObjects(
		prefix = "",
	): AsyncGenerator<{ key: string; size: number }> {
		const fullPrefix = prefix ? this.fullKey(prefix) : this.basePath;
		let token: string | undefined;
		do {
			const page = await this.client.send(
				new ListObjectsV2Command({
					Bucket: this.bucket,
					Prefix: fullPrefix ? `${fullPrefix}/` : undefined,
					ContinuationToken: token,
					MaxKeys: 1000,
				}),
			);
			for (const item of page.Contents ?? []) {
				if (!item.Key) continue;
				const relative =
					this.basePath && item.Key.startsWith(`${this.basePath}/`)
						? item.Key.slice(this.basePath.length + 1)
						: item.Key;
				yield { key: relative, size: Number(item.Size ?? 0) };
			}
			token = page.IsTruncated ? page.NextContinuationToken : undefined;
		} while (token);
	}

	async createMultipart(
		key: string,
		contentType?: string | null,
	): Promise<{ uploadId: string }> {
		const result = await this.client.send(
			new CreateMultipartUploadCommand({
				Bucket: this.bucket,
				Key: this.fullKey(key),
				ContentType: contentType ?? undefined,
			}),
		);
		if (!result.UploadId) throw new Error("云存储未返回上传会话");
		return { uploadId: result.UploadId };
	}

	async presignUploadPart(
		key: string,
		uploadId: string,
		partNumber: number,
		expiresInSeconds = 3600,
	): Promise<string> {
		const command = new UploadPartCommand({
			Bucket: this.bucket,
			Key: this.fullKey(key),
			UploadId: uploadId,
			PartNumber: partNumber,
		});
		return getSignedUrl(this.client, command, { expiresIn: expiresInSeconds });
	}

	async completeMultipart(
		key: string,
		uploadId: string,
		parts: MultipartPart[],
	): Promise<void> {
		await this.client.send(
			new CompleteMultipartUploadCommand({
				Bucket: this.bucket,
				Key: this.fullKey(key),
				UploadId: uploadId,
				MultipartUpload: {
					Parts: parts
						.toSorted((a, b) => a.partNumber - b.partNumber)
						.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })),
				},
			}),
		);
	}

	async abortMultipart(key: string, uploadId: string): Promise<void> {
		await this.client.send(
			new AbortMultipartUploadCommand({
				Bucket: this.bucket,
				Key: this.fullKey(key),
				UploadId: uploadId,
			}),
		);
	}

	private async probeCors(): Promise<boolean> {
		if (!this.endpoint) return false;
		try {
			const response = await fetch(this.endpoint, {
				method: "OPTIONS",
				headers: {
					Origin: "http://localhost:3001",
					"Access-Control-Request-Method": "PUT",
				},
				signal: AbortSignal.timeout(5000),
			});
			return Boolean(response.headers.get("access-control-allow-origin"));
		} catch {
			return false;
		}
	}

	async test(): Promise<StorageTestResult> {
		const probeKey = `.cloudstorage-probe/${Date.now()}-${Math.random().toString(16).slice(2)}`;
		let write = false;
		let read = false;
		let deleted = false;
		try {
			await this.putObject(probeKey, Buffer.from("ok"), {
				contentType: "text/plain",
			});
			write = true;
			const object = await this.getObject(probeKey);
			const chunks: Buffer[] = [];
			for await (const chunk of object.stream) chunks.push(Buffer.from(chunk));
			read = Buffer.concat(chunks).toString() === "ok";
			await this.deleteObject(probeKey);
			deleted = true;
			const cors = await this.probeCors();
			return {
				ok: write && read && deleted,
				read,
				write,
				delete: deleted,
				cors,
				message: cors
					? "云存储读写正常，CORS 已配置"
					: "云存储读写正常，但未检测到 CORS 响应，请在存储控制台配置跨域规则",
			};
		} catch (error) {
			const message = (error as Error).message ?? "未知错误";
			const reason = /credential|signature|access|denied|forbidden/i.test(
				message,
			)
				? "认证或权限失败"
				: /timeout|connect|network|ENOTFOUND|ECONN/i.test(message)
					? "网络或 Endpoint 不可达"
					: "存储请求失败";
			return {
				ok: false,
				read,
				write,
				delete: deleted,
				cors: false,
				message: `${reason}，请检查 Endpoint、Bucket、区域和访问密钥`,
			};
		}
	}
}
