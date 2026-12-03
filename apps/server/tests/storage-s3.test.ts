import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { S3StorageAdapter } from "@cloudstorage/storage";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

type Stored = { body: Buffer; etag: string };

const objects = new Map<string, Stored>();
const parts = new Map<string, Map<number, Buffer>>();

function etagOf(buffer: Buffer): string {
	return `"${buffer.length.toString(16)}-${Date.now().toString(16)}"`;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}

function xml(response: ServerResponse, status: number, body: string): void {
	response.writeHead(status, { "content-type": "application/xml" });
	response.end(body);
}

let baseUrl = "";
let server: ReturnType<typeof createServer>;

beforeAll(async () => {
	server = createServer(async (request, response) => {
		response.setHeader("access-control-allow-origin", "*");
		if (request.method === "OPTIONS") {
			response.writeHead(200);
			response.end();
			return;
		}
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const key = decodeURIComponent(
			url.pathname.replace(/^\/test-bucket\//, ""),
		);
		const uploadId = url.searchParams.get("uploadId");
		const partNumber = url.searchParams.get("partNumber");

		if (request.method === "POST" && url.searchParams.has("uploads")) {
			const id = `upload-${Math.random().toString(16).slice(2)}`;
			parts.set(id, new Map());
			xml(
				response,
				200,
				`<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>test-bucket</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
			);
			return;
		}
		if (request.method === "PUT" && uploadId && partNumber) {
			const body = await readBody(request);
			const bucket = parts.get(uploadId) ?? new Map<number, Buffer>();
			bucket.set(Number(partNumber), body);
			parts.set(uploadId, bucket);
			response.writeHead(200, { ETag: etagOf(body) });
			response.end();
			return;
		}
		if (request.method === "POST" && uploadId) {
			await readBody(request);
			const bucket = parts.get(uploadId) ?? new Map<number, Buffer>();
			const merged = Buffer.concat(
				[...bucket.entries()]
					.sort((a, b) => a[0] - b[0])
					.map(([, body]) => body),
			);
			objects.set(key, { body: merged, etag: etagOf(merged) });
			parts.delete(uploadId);
			xml(
				response,
				200,
				`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Key>${key}</Key><ETag>${etagOf(merged)}</ETag></CompleteMultipartUploadResult>`,
			);
			return;
		}
		if (request.method === "DELETE" && uploadId) {
			parts.delete(uploadId);
			response.writeHead(204);
			response.end();
			return;
		}
		if (request.method === "PUT") {
			const copySource = request.headers["x-amz-copy-source"];
			if (copySource) {
				const sourceKey = decodeURIComponent(String(copySource)).replace(
					/^\/?test-bucket\//,
					"",
				);
				const source = objects.get(sourceKey);
				if (!source) {
					response.writeHead(404);
					response.end();
					return;
				}
				objects.set(key, { body: source.body, etag: etagOf(source.body) });
				xml(
					response,
					200,
					`<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>${source.etag}</ETag></CopyObjectResult>`,
				);
				return;
			}
			const body = await readBody(request);
			objects.set(key, { body, etag: etagOf(body) });
			response.writeHead(200, { ETag: etagOf(body) });
			response.end();
			return;
		}
		if (request.method === "HEAD") {
			const object = objects.get(key);
			if (!object) {
				response.writeHead(404);
				response.end();
				return;
			}
			response.writeHead(200, {
				"content-length": String(object.body.length),
				ETag: object.etag,
				"content-type": "text/plain",
			});
			response.end();
			return;
		}
		if (request.method === "GET") {
			const object = objects.get(key);
			if (!object) {
				response.writeHead(404);
				response.end();
				return;
			}
			const range = request.headers.range;
			if (range) {
				const match = /bytes=(\d+)-(\d+)/.exec(range);
				const start = Number(match?.[1] ?? 0);
				const end = Math.min(
					Number(match?.[2] ?? object.body.length - 1),
					object.body.length - 1,
				);
				const slice = object.body.subarray(start, end + 1);
				response.writeHead(206, {
					"content-length": String(slice.length),
					"content-range": `bytes ${start}-${end}/${object.body.length}`,
					ETag: object.etag,
					"content-type": "text/plain",
				});
				response.end(slice);
				return;
			}
			response.writeHead(200, {
				"content-length": String(object.body.length),
				ETag: object.etag,
				"content-type": "text/plain",
			});
			response.end(object.body);
			return;
		}
		if (request.method === "DELETE") {
			objects.delete(key);
			response.writeHead(204);
			response.end();
			return;
		}
		response.writeHead(400);
		response.end();
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("无法启动假 S3 服务");
	baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve, reject) => {
		server.close((error) => (error ? reject(error) : resolve()));
	});
});

function createAdapter() {
	return new S3StorageAdapter({
		type: "s3",
		basePath: "drive",
		bucket: "test-bucket",
		region: "us-east-1",
		endpoint: baseUrl,
		accessKeyId: "test-key",
		secretAccessKey: "test-secret",
		forcePathStyle: true,
	});
}

describe("S3 兼容适配器契约", () => {
	it("只允许操作基础路径下的对象", async () => {
		const adapter = createAdapter();
		await expect(
			adapter.putObject("../escape.txt", Buffer.from("x")),
		).rejects.toThrow("对象键越界");
	});

	it("连接测试验证读写删除与 CORS", async () => {
		const adapter = createAdapter();
		const result = await adapter.test();
		expect(result.ok).toBe(true);
		expect(result.read).toBe(true);
		expect(result.write).toBe(true);
		expect(result.delete).toBe(true);
		expect(result.cors).toBe(true);
	});

	it("支持写入、读取 Range、复制与删除", async () => {
		const adapter = createAdapter();
		await adapter.putObject("folder/a.txt", Buffer.from("hello-s3-adapter"), {
			contentType: "text/plain",
			contentLength: 16,
		});
		const stat = await adapter.statObject("folder/a.txt");
		expect(stat?.size).toBe(16);
		const full = await adapter.getObject("folder/a.txt");
		const chunks: Buffer[] = [];
		for await (const chunk of full.stream) chunks.push(Buffer.from(chunk));
		expect(Buffer.concat(chunks).toString()).toBe("hello-s3-adapter");
		const ranged = await adapter.getObject("folder/a.txt", {
			start: 6,
			end: 7,
		});
		const rangedChunks: Buffer[] = [];
		for await (const chunk of ranged.stream)
			rangedChunks.push(Buffer.from(chunk));
		expect(Buffer.concat(rangedChunks).toString()).toBe("s3");
		await adapter.copyObject("folder/a.txt", "folder/b.txt");
		expect((await adapter.statObject("folder/b.txt"))?.size).toBe(16);
		await adapter.deleteObject("folder/b.txt");
		expect(await adapter.statObject("folder/b.txt")).toBeNull();
	});

	it("支持分片签名、完成与中止", async () => {
		const adapter = createAdapter();
		const { uploadId } = await adapter.createMultipart(
			"multipart.txt",
			"text/plain",
		);
		const partOne = Buffer.from("hello-");
		const partTwo = Buffer.from("multipart");
		const urlOne = await adapter.presignUploadPart(
			"multipart.txt",
			uploadId,
			1,
		);
		const urlTwo = await adapter.presignUploadPart(
			"multipart.txt",
			uploadId,
			2,
		);
		expect(urlOne).toContain("partNumber=1");
		expect(urlTwo).toContain("partNumber=2");
		const writePart = async (partNumber: number, body: Buffer) => {
			const response = await fetch(
				`${baseUrl}/test-bucket/drive/multipart.txt?uploadId=${uploadId}&partNumber=${partNumber}`,
				{ method: "PUT", body },
			);
			return response.headers.get("etag") ?? "";
		};
		const etagOne = await writePart(1, partOne);
		const etagTwo = await writePart(2, partTwo);
		await adapter.completeMultipart("multipart.txt", uploadId, [
			{ partNumber: 1, etag: etagOne },
			{ partNumber: 2, etag: etagTwo },
		]);
		const stat = await adapter.statObject("multipart.txt");
		expect(stat?.size).toBe(partOne.length + partTwo.length);
		const second = await adapter.createMultipart("cancel.txt", "text/plain");
		await adapter.abortMultipart("cancel.txt", second.uploadId);
	});
});
