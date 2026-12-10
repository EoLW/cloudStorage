import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
	type CreateUploadResult,
	createUploadTaskModule,
	type UploadTaskModule,
} from "@cloudstorage/api/uploads";
import {
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	type StorageConnectionRow,
	storageConnections,
	syncTasks,
	uploadParts,
	uploadTasks,
	user,
} from "@cloudstorage/db";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

function resolveDatabaseUrl(): string {
	if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
	const envPath = resolve(import.meta.dirname, "../../../.env");
	if (existsSync(envPath)) {
		const text = readFileSync(envPath, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const match = line.match(/^DATABASE_URL=(.*)$/);
			if (match?.[1]) return match[1].trim().replace(/^["']|["']$/g, "");
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行分片写入测试");
}

function createdTask(result: CreateUploadResult) {
	if (result.skipped) throw new Error("expected a task");
	return result.task;
}

async function* bodyOf(input: string | Buffer | Buffer[]) {
	if (Array.isArray(input)) {
		for (const part of input) yield part;
		return;
	}
	yield Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
}

function tempPathFor(storage: MemoryStorageService, taskId: string) {
	return join(storage.rootDir, ".uploads", `${taskId}.part`);
}

describe("upload part appender", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let testUserId: string;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let tempRootDir: string;
	let rootId: string;
	let module: UploadTaskModule;
	const trackedTaskIds = new Set<string>();
	const trackedSyncTaskIds = new Set<string>();
	const taskLeases = new Map<string, string>();

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		testUserId = `usr_uplchunk_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "Upload Chunk Admin",
			email: `${testUserId}@example.test`,
			emailVerified: true,
			username: testUserId,
			displayUsername: testUserId,
			role: "founder",
			mustChangePassword: false,
			disabled: false,
			createdAt: now,
			updatedAt: now,
		});

		const existing = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existing[0]) {
			defaultConnection = existing[0];
		} else {
			const inserted = await db
				.insert(storageConnections)
				.values({
					id: `conn_uplchunk_${randomUUID().replace(/-/g, "")}`,
					name: "分片测试默认连接",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			const row = inserted[0];
			if (!row) throw new Error("创建测试默认存储连接失败");
			defaultConnection = row;
			createdDefaultConnection = true;
		}
	});

	afterAll(async () => {
		await db.delete(uploadTasks).where(eq(uploadTasks.userId, testUserId));
		await db.delete(user).where(eq(user.id, testUserId));
		if (createdDefaultConnection && defaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-uplchunk-"));
		storage = createMemoryStorageService(tempRootDir);
		queue = createMemoryQueuePort();
		module = createUploadTaskModule({
			db,
			storage,
			queue,
			now: () => new Date("2026-02-03T04:05:06.000Z"),
		});
		trackedTaskIds.clear();
		trackedSyncTaskIds.clear();
		taskLeases.clear();

		rootId = `node_uplchunk_${randomUUID().replace(/-/g, "")}`;
		const name = `__upl_chunk_${rootId}__`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id: rootId,
			parentId: null,
			parentKey: "root",
			name,
			nameNormalized: name.toLowerCase(),
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
	});

	afterEach(async () => {
		if (trackedTaskIds.size > 0) {
			await db
				.delete(uploadTasks)
				.where(inArray(uploadTasks.id, [...trackedTaskIds]));
		}
		if (trackedSyncTaskIds.size > 0) {
			await db
				.delete(syncTasks)
				.where(inArray(syncTasks.id, [...trackedSyncTaskIds]));
		}
		await db.delete(driveNodes).where(eq(driveNodes.id, rootId));
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	async function createTask(size: number, name = "sample.txt") {
		const result = await module.create({
			userId: testUserId,
			actorName: "Upload Chunk Admin",
			parentId: rootId,
			name,
			size,
			mimeType: "text/plain",
			conflict: "keepBoth",
		});
		const task = createdTask(result);
		trackedTaskIds.add(task.id);
		return task;
	}

	async function uploadingTask(size: number, name = "sample.txt") {
		const task = await createTask(size, name);
		const lease = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
		});
		if (!lease.leaseId) throw new Error("租约获取失败");
		taskLeases.set(task.id, lease.leaseId);
		return task;
	}

	/** 分片写入必须带租约：默认取该任务当前持有者的租约标识。 */
	function appendPart(input: {
		taskId: string;
		offset: number;
		contentLength: number | null;
		checksum: string | null;
		body: AsyncIterable<Uint8Array>;
		leaseId?: string | null;
	}) {
		return module.appendPart({
			userId: testUserId,
			leaseId: taskLeases.get(input.taskId) ?? null,
			...input,
		});
	}

	async function taskRow(taskId: string) {
		const rows = await db
			.select()
			.from(uploadTasks)
			.where(eq(uploadTasks.id, taskId))
			.limit(1);
		const row = rows[0];
		if (!row) throw new Error("task row missing");
		return row;
	}

	async function fileSizeAt(path: string): Promise<number> {
		return stat(path)
			.then((info) => info.size)
			.catch(() => 0);
	}

	async function useReadOnlyWindow(state: "queued" | "running" = "running") {
		const id = `syn_${randomUUID().replace(/-/g, "")}`;
		trackedSyncTaskIds.add(id);
		await db.insert(syncTasks).values({
			id,
			sourceConnectionId: defaultConnection.id,
			targetConnectionId: defaultConnection.id,
			status: state,
		});
	}

	it("按偏移追加分片，推进进度并记账", async () => {
		const task = await uploadingTask(11, "append.txt");
		const payload = Buffer.from("hello world", "utf8");

		const result = await appendPart({
			taskId: task.id,
			offset: 0,
			contentLength: payload.length,
			checksum: null,
			body: bodyOf(payload),
		});

		expect(result).toEqual({ uploadedBytes: 11, completed: true });
		const row = await taskRow(task.id);
		expect(Number(row.uploadedBytes)).toBe(11);
		expect(row.status).toBe("uploading");
		expect(await readFile(tempPathFor(storage, task.id))).toEqual(payload);

		const parts = await db
			.select()
			.from(uploadParts)
			.where(eq(uploadParts.taskId, task.id));
		expect(parts).toHaveLength(1);
		expect(Number(parts[0]?.offset)).toBe(0);
		expect(Number(parts[0]?.size)).toBe(11);
		expect(parts[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
	});

	it("排队、暂停、失败的任务写分片得到状态错误，状态不会被改回上传中", async () => {
		const queued = await createTask(4, "queued.txt");
		await expect(
			appendPart({
				taskId: queued.id,
				offset: 0,
				contentLength: 4,
				checksum: null,
				body: bodyOf("abcd"),
			}),
		).rejects.toMatchObject({ code: "status_not_allowed" });
		expect((await taskRow(queued.id)).status).toBe("queued");
		expect(existsSync(tempPathFor(storage, queued.id))).toBe(false);

		const paused = await uploadingTask(4, "paused.txt");
		await module.pause({ taskId: paused.id, userId: testUserId });
		await expect(
			appendPart({
				taskId: paused.id,
				offset: 0,
				contentLength: 4,
				checksum: null,
				body: bodyOf("abcd"),
			}),
		).rejects.toMatchObject({
			code: "status_not_allowed",
			message: expect.stringContaining("已暂停"),
		});
		const pausedRow = await taskRow(paused.id);
		expect(pausedRow.status).toBe("paused");
		expect(pausedRow.leaseId).toBeNull();

		const failed = await uploadingTask(4, "failed.txt");
		await db
			.update(uploadTasks)
			.set({ status: "failed" })
			.where(eq(uploadTasks.id, failed.id));
		await expect(
			appendPart({
				taskId: failed.id,
				offset: 0,
				contentLength: 4,
				checksum: null,
				body: bodyOf("abcd"),
			}),
		).rejects.toMatchObject({ code: "status_not_allowed" });
		expect((await taskRow(failed.id)).status).toBe("failed");
	});

	it("只读窗口在写入入口拦截，被拒时临时数据没有增长", async () => {
		const task = await uploadingTask(4, "readonly.txt");
		await useReadOnlyWindow();

		await expect(
			appendPart({
				taskId: task.id,
				offset: 0,
				contentLength: 4,
				checksum: null,
				body: bodyOf("abcd"),
			}),
		).rejects.toMatchObject({ code: "read_only" });

		expect(existsSync(tempPathFor(storage, task.id))).toBe(false);
		expect(Number((await taskRow(task.id)).uploadedBytes)).toBe(0);
	});

	it("写入量超过声明大小时拒绝且不落盘", async () => {
		const declared = await uploadingTask(8, "oversize-declared.txt");
		await expect(
			appendPart({
				taskId: declared.id,
				offset: 0,
				contentLength: 12,
				checksum: null,
				body: bodyOf("hello world!"),
			}),
		).rejects.toMatchObject({ code: "invalid_part" });
		expect(existsSync(tempPathFor(storage, declared.id))).toBe(false);

		// 没有 Content-Length 时靠流长度兜底：写到一半发现超量，同样回滚到写入前。
		const streamed = await uploadingTask(8, "oversize-streamed.txt");
		await expect(
			appendPart({
				taskId: streamed.id,
				offset: 0,
				contentLength: null,
				checksum: null,
				body: bodyOf([Buffer.from("1234"), Buffer.from("567890")]),
			}),
		).rejects.toMatchObject({ code: "invalid_part" });
		expect(await fileSizeAt(tempPathFor(storage, streamed.id))).toBe(0);
		expect(Number((await taskRow(streamed.id)).uploadedBytes)).toBe(0);
	});

	it("偏移小于已写入字节时幂等返回当前进度", async () => {
		const task = await uploadingTask(10, "idempotent.txt");
		await appendPart({
			taskId: task.id,
			offset: 0,
			contentLength: 5,
			checksum: null,
			body: bodyOf("12345"),
		});

		const replay = await appendPart({
			taskId: task.id,
			offset: 0,
			contentLength: 5,
			checksum: null,
			body: bodyOf("12345"),
		});
		expect(replay).toEqual({ uploadedBytes: 5, completed: false });
		expect(await readFile(tempPathFor(storage, task.id), "utf8")).toBe("12345");
		const parts = await db
			.select()
			.from(uploadParts)
			.where(eq(uploadParts.taskId, task.id));
		expect(parts).toHaveLength(1);
	});

	it("偏移大于已写入字节时返回偏移错位", async () => {
		const task = await uploadingTask(10, "offset-jump.txt");
		await expect(
			appendPart({
				taskId: task.id,
				offset: 5,
				contentLength: 5,
				checksum: null,
				body: bodyOf("12345"),
			}),
		).rejects.toMatchObject({ code: "offset_conflict" });
		expect(existsSync(tempPathFor(storage, task.id))).toBe(false);
	});

	it("临时数据缺失时返回数据缺失，把进度与账本归零后可从 0 重传", async () => {
		const task = await uploadingTask(10, "temp-missing.txt");
		await appendPart({
			taskId: task.id,
			offset: 0,
			contentLength: 5,
			checksum: null,
			body: bodyOf("12345"),
		});
		await rm(tempPathFor(storage, task.id), { force: true });

		await expect(
			appendPart({
				taskId: task.id,
				offset: 5,
				contentLength: 5,
				checksum: null,
				body: bodyOf("67890"),
			}),
		).rejects.toMatchObject({
			code: "temp_missing",
			message: expect.stringContaining("重新开始"),
		});
		// 临时数据没了，进度与分片账本一起归零，否则客户端重传永远停在旧进度上。
		expect(Number((await taskRow(task.id)).uploadedBytes)).toBe(0);
		const parts = await db
			.select()
			.from(uploadParts)
			.where(eq(uploadParts.taskId, task.id));
		expect(parts).toHaveLength(0);

		const restarted = await appendPart({
			taskId: task.id,
			offset: 0,
			contentLength: 5,
			checksum: null,
			body: bodyOf("12345"),
		});
		expect(restarted).toEqual({ uploadedBytes: 5, completed: false });
		expect(await readFile(tempPathFor(storage, task.id), "utf8")).toBe("12345");
	});

	it("空分片被拒绝且不推进进度", async () => {
		const task = await uploadingTask(10, "empty-chunk.txt");
		await expect(
			appendPart({
				taskId: task.id,
				offset: 0,
				contentLength: null,
				checksum: null,
				body: bodyOf(Buffer.alloc(0)),
			}),
		).rejects.toMatchObject({ code: "invalid_part" });
		expect(await fileSizeAt(tempPathFor(storage, task.id))).toBe(0);
		expect(Number((await taskRow(task.id)).uploadedBytes)).toBe(0);
	});

	it("长度或校验和不符时回滚本次写入", async () => {
		const short = await uploadingTask(10, "length-mismatch.txt");
		await expect(
			appendPart({
				taskId: short.id,
				offset: 0,
				contentLength: 6,
				checksum: null,
				body: bodyOf("12345"),
			}),
		).rejects.toMatchObject({ code: "invalid_part" });
		expect(await fileSizeAt(tempPathFor(storage, short.id))).toBe(0);
		expect(Number((await taskRow(short.id)).uploadedBytes)).toBe(0);

		const badChecksum = await uploadingTask(10, "checksum-mismatch.txt");
		await expect(
			appendPart({
				taskId: badChecksum.id,
				offset: 0,
				contentLength: 5,
				checksum: "0".repeat(64),
				body: bodyOf("12345"),
			}),
		).rejects.toMatchObject({ code: "invalid_part" });
		expect(await fileSizeAt(tempPathFor(storage, badChecksum.id))).toBe(0);
	});

	it("缺少租约标识时写入被拒，临时数据没有增长", async () => {
		const task = await uploadingTask(4, "no-lease.txt");
		await expect(
			appendPart({
				taskId: task.id,
				offset: 0,
				contentLength: 4,
				checksum: null,
				leaseId: null,
				body: bodyOf("abcd"),
			}),
		).rejects.toMatchObject({ code: "lease_lost" });
		expect(existsSync(tempPathFor(storage, task.id))).toBe(false);
		expect(Number((await taskRow(task.id)).uploadedBytes)).toBe(0);
	});

	it("租约标识不匹配时写入被拒，任务保持原来的租约", async () => {
		const task = await uploadingTask(4, "wrong-lease.txt");
		await expect(
			appendPart({
				taskId: task.id,
				offset: 0,
				contentLength: 4,
				checksum: null,
				leaseId: "lease-another-tab",
				body: bodyOf("abcd"),
			}),
		).rejects.toMatchObject({ code: "lease_lost" });
		expect(existsSync(tempPathFor(storage, task.id))).toBe(false);
		const row = await taskRow(task.id);
		expect(row.leaseId).toBe(taskLeases.get(task.id));
		expect(Number(row.uploadedBytes)).toBe(0);
	});

	it("租约过期后写入被拒，进度与临时数据都不变", async () => {
		const task = await uploadingTask(8, "expired-lease.txt");
		await appendPart({
			taskId: task.id,
			offset: 0,
			contentLength: 4,
			checksum: null,
			body: bodyOf("1234"),
		});
		await db
			.update(uploadTasks)
			.set({ leaseExpiresAt: new Date(0) })
			.where(eq(uploadTasks.id, task.id));

		await expect(
			appendPart({
				taskId: task.id,
				offset: 4,
				contentLength: 4,
				checksum: null,
				body: bodyOf("5678"),
			}),
		).rejects.toMatchObject({ code: "lease_lost" });
		expect(await fileSizeAt(tempPathFor(storage, task.id))).toBe(4);
		expect(Number((await taskRow(task.id)).uploadedBytes)).toBe(4);
		expect(await readFile(tempPathFor(storage, task.id), "utf8")).toBe("1234");
	});

	it("同偏移的两个并发请求只有一个写入，另一个得到偏移错位", async () => {
		const task = await uploadingTask(8, "concurrent.txt");
		const leaseId = taskLeases.get(task.id);
		if (!leaseId) throw new Error("缺少租约");
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let firstWriting!: () => void;
		const firstStarted = new Promise<void>((resolve) => {
			firstWriting = resolve;
		});

		// 数据面每个请求都会新建一次模块，这里也用两个实例模拟真实并发。
		const secondModule = createUploadTaskModule({
			db,
			storage,
			queue,
			now: () => new Date("2026-02-03T04:05:06.000Z"),
		});

		// 第一个请求进入写入区后停住，模拟“分片正在上传”。
		const first = appendPart({
			taskId: task.id,
			offset: 0,
			contentLength: 4,
			checksum: null,
			body: (async function* () {
				firstWriting();
				await firstGate;
				yield Buffer.from("aaaa", "utf8");
			})(),
		});
		await firstStarted;
		// 第二个请求读到同一个偏移快照后排队，等第一个写完再判断。
		const second = secondModule.appendPart({
			taskId: task.id,
			userId: testUserId,
			leaseId,
			offset: 0,
			contentLength: 4,
			checksum: null,
			body: bodyOf("bbbb"),
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		releaseFirst();

		const results = await Promise.allSettled([first, second]);
		expect(results[0]?.status).toBe("fulfilled");
		expect(results[1]?.status).toBe("rejected");
		expect((results[1] as PromiseRejectedResult).reason).toMatchObject({
			code: "offset_conflict",
		});

		const row = await taskRow(task.id);
		expect(Number(row.uploadedBytes)).toBe(4);
		expect(await fileSizeAt(tempPathFor(storage, task.id))).toBe(4);
		expect(await readFile(tempPathFor(storage, task.id), "utf8")).toBe("aaaa");
		const parts = await db
			.select()
			.from(uploadParts)
			.where(eq(uploadParts.taskId, task.id));
		expect(parts).toHaveLength(1);
		expect(Number(parts[0]?.size)).toBe(4);
	});

	it("租约失效后另一个标签页接管继续，旧标签页不再写入", async () => {
		const task = await uploadingTask(8, "takeover.txt");
		const oldLease = taskLeases.get(task.id);
		if (!oldLease) throw new Error("缺少旧租约");
		await appendPart({
			taskId: task.id,
			offset: 0,
			contentLength: 4,
			checksum: null,
			body: bodyOf("old1"),
		});

		// 旧租约过期，新标签页拿到租约。
		await db
			.update(uploadTasks)
			.set({ leaseExpiresAt: new Date(0) })
			.where(eq(uploadTasks.id, task.id));
		const takeover = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-new-tab",
		});
		expect(takeover.held).toBe(true);
		taskLeases.set(task.id, "lease-new-tab");

		// 旧标签页再写：租约失效，不推进进度、不落盘。
		await expect(
			appendPart({
				taskId: task.id,
				offset: 4,
				contentLength: 4,
				checksum: null,
				leaseId: oldLease,
				body: bodyOf("old2"),
			}),
		).rejects.toMatchObject({ code: "lease_lost" });
		expect(await readFile(tempPathFor(storage, task.id), "utf8")).toBe("old1");
		expect(Number((await taskRow(task.id)).uploadedBytes)).toBe(4);

		// 新标签页从真实进度继续，最终文件由新写入者补齐。
		const done = await appendPart({
			taskId: task.id,
			offset: 4,
			contentLength: 4,
			checksum: null,
			body: bodyOf("new2"),
		});
		expect(done).toEqual({ uploadedBytes: 8, completed: true });
		expect(await readFile(tempPathFor(storage, task.id), "utf8")).toBe(
			"old1new2",
		);
	});
});
