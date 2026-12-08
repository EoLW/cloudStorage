import type { Readable } from "node:stream";

export type ConnectionType = "local" | "s3" | "cos" | "oss";

export type ByteSource = Buffer | Uint8Array | Readable;

export type ObjectRange = { start: number; end: number };

export type GetObjectResult = {
	stream: Readable;
	size: number;
	contentLength: number;
	range?: { start: number; end: number; total: number };
	contentType?: string;
	etag?: string;
	lastModified?: Date;
};

export type ObjectStat = {
	size: number;
	etag?: string;
	contentType?: string;
	lastModified?: Date;
};

export type StorageTestResult = {
	ok: boolean;
	read: boolean;
	write: boolean;
	delete: boolean;
	cors: boolean;
	message: string;
};

export type MultipartPart = { partNumber: number; etag: string };

export type StorageConnectionConfig = {
	id?: string;
	type: ConnectionType;
	basePath?: string;
	bucket?: string | null;
	region?: string | null;
	endpoint?: string | null;
	accessKeyId?: string | null;
	secretAccessKey?: string | null;
	forcePathStyle?: boolean;
	rootDir?: string;
};

export interface StorageAdapter {
	readonly type: ConnectionType;
	readonly basePath: string;
	putObject(
		key: string,
		body: ByteSource,
		options?: { contentType?: string | null; contentLength?: number | null },
	): Promise<{ etag?: string }>;
	getObject(key: string, range?: ObjectRange): Promise<GetObjectResult>;
	statObject(key: string): Promise<ObjectStat | null>;
	deleteObject(key: string): Promise<void>;
	copyObject(sourceKey: string, destinationKey: string): Promise<void>;
	listObjects(prefix?: string): AsyncGenerator<{ key: string; size: number }>;
	createMultipart(
		key: string,
		contentType?: string | null,
	): Promise<{ uploadId: string }>;
	presignUploadPart(
		key: string,
		uploadId: string,
		partNumber: number,
		expiresInSeconds?: number,
	): Promise<string>;
	completeMultipart(
		key: string,
		uploadId: string,
		parts: MultipartPart[],
	): Promise<void>;
	abortMultipart(key: string, uploadId: string): Promise<void>;
	test(): Promise<StorageTestResult>;
}
