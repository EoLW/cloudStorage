import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { adapterForConnection } from "@cloudstorage/api/lib/objects";
import type { StorageConnectionRow } from "@cloudstorage/db";
import { encryptSecret } from "@cloudstorage/storage";
import { afterEach, describe, expect, it } from "vitest";

import { createStorageService } from "../src/services";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
} from "./helpers/memory-ports";

function makeConnection(
	overrides: Partial<StorageConnectionRow> = {},
): StorageConnectionRow {
	const now = new Date();
	return {
		id: "conn-1",
		name: "测试连接",
		type: "local",
		isDefault: true,
		basePath: "",
		bucket: null,
		region: null,
		endpoint: null,
		accessKeyMasked: null,
		credentialsEncrypted: null,
		forcePathStyle: false,
		quotaBytes: null,
		enabled: true,
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

describe("StorageService seam", () => {
	const tempDirs: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirs.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("removeThumbnail 删除已存在的缩略图并在缺失时静默忽略", async () => {
		const rootDir = await mkdtemp(join(tmpdir(), "cloudstorage-seam-"));
		tempDirs.push(rootDir);
		const thumbDir = join(rootDir, ".thumbnails");
		await mkdir(thumbDir, { recursive: true });
		const thumbPath = join(thumbDir, "node-thumb-1.webp");
		await writeFile(thumbPath, Buffer.from("fake-webp"));

		const storage = createStorageService(
			rootDir,
			"test-encryption-key-32-chars!!",
		);
		await storage.removeThumbnail("node-thumb-1");
		await expect(stat(thumbPath)).rejects.toThrow();

		// 删除不存在的缩略图不应报错
		await expect(
			storage.removeThumbnail("node-nonexistent"),
		).resolves.toBeUndefined();
	});

	it("云连接凭据解密失败时显式抛错，不静默吞错", async () => {
		const rootDir = await mkdtemp(join(tmpdir(), "cloudstorage-seam-"));
		tempDirs.push(rootDir);
		const storage = createStorageService(
			rootDir,
			"correct-encryption-key-value",
		);
		const broken = makeConnection({
			id: "conn-s3-bad",
			type: "s3",
			bucket: "demo-bucket",
			region: "us-east-1",
			endpoint: "http://127.0.0.1:9000",
			credentialsEncrypted: "corrupted-ciphertext",
		});

		expect(() => storage.adapterFor(broken)).toThrow(/无法解密存储凭据/);

		// 使用错误密钥加密的凭据也必须显式抛错
		const wrongKey = makeConnection({
			id: "conn-s3-wrong-key",
			type: "s3",
			bucket: "demo-bucket",
			region: "us-east-1",
			endpoint: "http://127.0.0.1:9000",
			credentialsEncrypted: encryptSecret(
				JSON.stringify({ accessKeyId: "ak", secretAccessKey: "sk" }),
				"another-encryption-key-value",
			),
		});
		expect(() => storage.adapterFor(wrongKey)).toThrow(/无法解密存储凭据/);
	});

	it("adapterForConnection 委托 context.storage.adapterFor 并传播解密错误", () => {
		const calls: string[] = [];
		const fakeAdapter = { type: "local", basePath: "" } as ReturnType<
			ReturnType<typeof createStorageService>["adapterFor"]
		>;
		const connection = makeConnection({ id: "conn-delegated" });

		const resolved = adapterForConnection(
			{
				storage: {
					rootDir: "/mem",
					adapterFor(conn) {
						calls.push(conn.id);
						return fakeAdapter;
					},
					async removeThumbnail() {},
				},
			},
			connection,
		);

		expect(resolved).toBe(fakeAdapter);
		expect(calls).toEqual(["conn-delegated"]);

		// 错误必须原样传播
		expect(() =>
			adapterForConnection(
				{
					storage: {
						rootDir: "/mem",
						adapterFor() {
							throw new Error("无法解密存储凭据，请重新保存连接");
						},
						async removeThumbnail() {},
					},
				},
				connection,
			),
		).toThrow(/无法解密存储凭据/);
	});
});

async function streamToBuffer(stream: Readable): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

describe("memory-ports helpers", () => {
	it("createMemoryStorageService 支持全套对象读写、Range、深拷贝、按连接隔离与缩略图追踪", async () => {
		const storage = createMemoryStorageService();
		const connA = makeConnection({ id: "conn-a", type: "local" });
		const connB = makeConnection({
			id: "conn-b",
			type: "s3",
			basePath: "prefix",
		});
		const adapterA = storage.adapterFor(connA);
		const adapterB = storage.adapterFor(connB);

		// 支持 Readable 流写入
		const putRes = await adapterA.putObject(
			"dir/hello.txt",
			Readable.from([Buffer.from("hello "), Buffer.from("world")]),
			{ contentType: "text/plain" },
		);
		expect(putRes.etag).toBeTruthy();
		expect(storage.hasObject("conn-a", "dir/hello.txt")).toBe(true);
		expect(storage.hasObject("conn-b", "dir/hello.txt")).toBe(false);

		// stat 与全量/Range 读取
		const info = await adapterA.statObject("dir/hello.txt");
		expect(info?.size).toBe(11);
		expect(info?.contentType).toBe("text/plain");

		const ranged = await adapterA.getObject("dir/hello.txt", {
			start: 6,
			end: 10,
		});
		expect(ranged.contentLength).toBe(5);
		expect(ranged.range).toEqual({ start: 6, end: 10, total: 11 });
		expect((await streamToBuffer(ranged.stream)).toString("utf8")).toBe(
			"world",
		);

		// copyObject 深拷贝，删除源对象不影响目标
		await adapterA.copyObject("dir/hello.txt", "dir/copy.txt");
		await adapterA.deleteObject("dir/hello.txt");
		expect(await adapterA.statObject("dir/hello.txt")).toBeNull();
		const copied = await adapterA.getObject("dir/copy.txt");
		expect((await streamToBuffer(copied.stream)).toString("utf8")).toBe(
			"hello world",
		);

		// listObjects 支持前缀过滤
		await adapterB.putObject("a/1.bin", Uint8Array.from([1, 2, 3]));
		await adapterB.putObject("b/2.bin", Buffer.from([4, 5]));
		const listed: Array<{ key: string; size: number }> = [];
		for await (const item of adapterB.listObjects("a/")) {
			listed.push(item);
		}
		expect(listed).toEqual([{ key: "a/1.bin", size: 3 }]);

		// removeThumbnail 追踪
		await storage.removeThumbnail("node-1");
		await storage.removeThumbnail("node-2");
		expect(storage.removedThumbnails).toEqual(["node-1", "node-2"]);
	});

	it("createMemoryQueuePort 记录入队任务并支持模拟入队失败", async () => {
		const queue = createMemoryQueuePort();
		expect(await queue.health()).toBe(true);

		await queue.enqueue(
			"thumbnail.generate",
			{ nodeId: "n-1" },
			{ jobId: "j-1" },
		);
		expect(queue.jobs).toEqual([
			{
				name: "thumbnail.generate",
				payload: { nodeId: "n-1" },
				options: { jobId: "j-1" },
			},
		]);

		queue.failNext(new Error("redis down"));
		await expect(
			queue.enqueue("thumbnail.generate", { nodeId: "n-2" }),
		).rejects.toThrow("redis down");

		// 下一次应恢复正常
		await queue.enqueue("cleanup.trash", {});
		expect(queue.jobs).toHaveLength(2);
	});
});
