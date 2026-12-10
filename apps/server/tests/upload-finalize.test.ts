import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Context } from "@cloudstorage/api/context";
import { uploadsRouter } from "@cloudstorage/api/routers/uploads";
import {
	type CreateUploadResult,
	createUploadTaskModule,
	UPLOAD_LEASE_TTL_MS,
	type UploadTaskModule,
} from "@cloudstorage/api/uploads";
import { UploadError } from "@cloudstorage/api/uploads/errors";
import {
	auditLogs,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
	syncTasks,
	uploadParts,
	uploadTasks,
	user,
} from "@cloudstorage/db";
import { call } from "@orpc/server";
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
	throw new Error("未配置 DATABASE_URL，无法运行上传完成流程测试");
}

function createFakeClock(startIso: string) {
	let current = new Date(startIso);
	return {
		now: () => new Date(current),
		advance(milliseconds: number) {
			current = new Date(current.getTime() + milliseconds);
		},
	};
}

function createdTask(result: CreateUploadResult) {
	if (result.skipped) throw new Error("expected a task");
	return result.task;
}

async function* bodyOf(input: string | Buffer) {
	yield Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
}

function buildContext(input: {
	db: Database;
	userId: string;
	storage: MemoryStorageService;
	queue: MemoryQueuePort;
	now: () => Date;
}): Context {
	const nowIso = new Date().toISOString();
	return {
		db: input.db,
		auth: {} as Context["auth"],
		session: {
			session: {
				id: "sess_uplfinalize",
				userId: input.userId,
				token: "tok_uplfinalize",
				expiresAt: new Date(Date.now() + 3600_000),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			user: {
				id: input.userId,
				name: "Upload Finalize Admin",
				email: `${input.userId}@example.test`,
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		} as unknown as NonNullable<Context["session"]>,
		user: {
			id: input.userId,
			name: "Upload Finalize Admin",
			email: `${input.userId}@example.test`,
			emailVerified: true,
			username: input.userId,
			displayUsername: input.userId,
			role: "founder",
			mustChangePassword: false,
			disabled: false,
			createdAt: nowIso,
			updatedAt: nowIso,
		},
		requestHeaders: new Headers(),
		setCookie: () => undefined,
		ip: "127.0.0.1",
		requestId: `req_${randomUUID()}`,
		env: {
			BETTER_AUTH_SECRET: "test-secret",
			STORAGE_ENCRYPTION_KEY: "test-encryption-key",
			NODE_ENV: "test",
		},
		storage: input.storage,
		queue: input.queue,
		mailer: {
			send: async () => undefined,
			verify: async () => ({ ok: true, message: "ok" }),
		},
		redis: null,
		now: input.now,
	};
}

async function collectSubtreeIds(
	db: Database,
	rootIds: string[],
): Promise<string[]> {
	const result = new Set<string>(rootIds);
	let frontier = [...rootIds];
	while (frontier.length) {
		const rows = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(inArray(driveNodes.parentId, frontier));
		const next: string[] = [];
		for (const row of rows) {
			if (result.has(row.id)) continue;
			result.add(row.id);
			next.push(row.id);
		}
		frontier = next;
	}
	return [...result];
}

describe("upload finalize", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let testUserId: string;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let tempRootDir: string;
	let rootId: string;
	let clock: ReturnType<typeof createFakeClock>;
	let module: UploadTaskModule;
	const trackedTaskIds = new Set<string>();
	const trackedNodeIds = new Set<string>();
	const trackedConnectionIds = new Set<string>();

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		testUserId = `usr_uplfinalize_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "Upload Finalize Admin",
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
					id: `conn_uplfinalize_${randomUUID().replace(/-/g, "")}`,
					name: "完成流程测试默认连接",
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
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-uplfinalize-"));
		storage = createMemoryStorageService(tempRootDir);
		queue = createMemoryQueuePort();
		clock = createFakeClock("2026-03-04T05:06:07.000Z");
		module = createUploadTaskModule({
			db,
			storage,
			queue,
			now: clock.now,
		});
		trackedTaskIds.clear();
		trackedNodeIds.clear();
		trackedConnectionIds.clear();

		rootId = `node_uplfinalize_${randomUUID().replace(/-/g, "")}`;
		const name = `__upl_finalize_${rootId}__`;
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
		await db.delete(auditLogs).where(eq(auditLogs.actorId, testUserId));
		const roots = new Set<string>([rootId, ...trackedNodeIds]);
		const allIds = await collectSubtreeIds(db, [...roots]);
		if (allIds.length > 0) {
			await db
				.delete(objectPlacements)
				.where(inArray(objectPlacements.nodeId, allIds));
			await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
		}
		if (trackedConnectionIds.size > 0) {
			await db
				.delete(storageConnections)
				.where(inArray(storageConnections.id, [...trackedConnectionIds]));
		}
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	async function createTask(
		size: number,
		name = "sample.txt",
		chunkSize?: number,
	) {
		const result = await module.create({
			userId: testUserId,
			actorName: "Upload Finalize Admin",
			parentId: rootId,
			name,
			size,
			mimeType: "text/plain",
			conflict: "keepBoth",
		});
		const task = createdTask(result);
		trackedTaskIds.add(task.id);
		if (chunkSize !== undefined) {
			await db
				.update(uploadTasks)
				.set({ chunkSize })
				.where(eq(uploadTasks.id, task.id));
		}
		return task;
	}

	async function uploadingTask(
		size: number,
		name = "sample.txt",
		chunkSize?: number,
	) {
		const task = await createTask(size, name, chunkSize);
		const lease = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
		});
		if (!lease.leaseId) throw new Error("租约获取失败");
		return { task, leaseId: lease.leaseId };
	}

	async function append(
		taskId: string,
		leaseId: string,
		offset: number,
		payload: Buffer,
	) {
		return module.appendPart({
			taskId,
			userId: testUserId,
			leaseId,
			offset,
			contentLength: payload.length,
			checksum: null,
			body: bodyOf(payload),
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

	async function partRows(taskId: string) {
		return db.select().from(uploadParts).where(eq(uploadParts.taskId, taskId));
	}

	function tempPath(taskId: string) {
		return join(storage.rootDir, ".uploads", `${taskId}.part`);
	}

	async function assertNotCompletedButRetryable(taskId: string) {
		const row = await taskRow(taskId);
		expect(row.status).toBe("uploading");
		expect(existsSync(tempPath(taskId))).toBe(true);
		expect((await partRows(taskId)).length).toBeGreaterThan(0);
	}

	async function createQuotaConnection(quotaBytes: number) {
		const id = `conn_quota_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		const inserted = await db
			.insert(storageConnections)
			.values({
				id,
				name: "完成流程配额连接",
				type: "local",
				isDefault: false,
				basePath: "",
				enabled: true,
				quotaBytes,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		const row = inserted[0];
		if (!row) throw new Error("创建配额连接失败");
		trackedConnectionIds.add(id);
		return row;
	}

	async function createCloudConnection() {
		const id = `conn_cloud_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		const inserted = await db
			.insert(storageConnections)
			.values({
				id,
				name: "完成流程云端连接",
				type: "s3",
				isDefault: false,
				basePath: "cloud-finalize",
				bucket: "test-bucket",
				region: "us-east-1",
				enabled: true,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		const row = inserted[0];
		if (!row) throw new Error("创建云端连接失败");
		trackedConnectionIds.add(id);
		return row;
	}

	async function createCloudTask(
		connection: StorageConnectionRow,
		size: number,
		name = "cloud.txt",
	) {
		const taskId = `upl_cloud_${randomUUID().replace(/-/g, "")}`;
		const objectKey = `objects/finalize-${randomUUID().replace(/-/g, "")}.txt`;
		const leaseId = `lease-cloud-${randomUUID().replace(/-/g, "")}`;
		const now = clock.now();
		await db.insert(uploadTasks).values({
			id: taskId,
			userId: testUserId,
			parentId: rootId,
			connectionId: connection.id,
			name,
			nameNormalized: name,
			size,
			uploadedBytes: size,
			status: "uploading",
			mimeType: "text/plain",
			mode: "cloud",
			chunkSize: 4 * 1024 * 1024,
			objectKey,
			storageUploadId: `upload-session-${taskId}`,
			conflictPolicy: "keepBoth",
			leaseId,
			leaseExpiresAt: new Date(now.getTime() + UPLOAD_LEASE_TTL_MS),
			createdAt: now,
			updatedAt: now,
		});
		trackedTaskIds.add(taskId);
		return { taskId, objectKey, leaseId };
	}

	function cloudStorageWith(
		connectionId: string,
		complete: (
			inner: ReturnType<MemoryStorageService["adapterFor"]>,
			key: string,
		) => Promise<void>,
		onAbort?: (uploadId: string) => void,
	): MemoryStorageService {
		return {
			...storage,
			adapterFor(connection: StorageConnectionRow) {
				const inner = storage.adapterFor(connection);
				if (connection.id !== connectionId) return inner;
				return Object.assign(Object.create(inner), {
					async completeMultipart(key: string) {
						await complete(inner, key);
					},
					async abortMultipart(key: string, uploadId: string) {
						onAbort?.(uploadId);
						await inner.abortMultipart(key, uploadId);
					},
				});
			},
		} as MemoryStorageService;
	}

	it("本地完成校验账本、落位节点、标记完成并清理临时数据与账本", async () => {
		const { task, leaseId } = await uploadingTask(10, "local-ok.txt", 5);
		await append(task.id, leaseId, 0, Buffer.from("01234"));
		await append(task.id, leaseId, 5, Buffer.from("56789"));

		const node = await module.finalize({
			taskId: task.id,
			userId: testUserId,
			mode: "local",
			leaseId,
		});
		trackedNodeIds.add(node.id);

		expect(node).toMatchObject({
			name: "local-ok.txt",
			parentId: rootId,
			type: "file",
			size: 10,
		});
		expect(
			storage
				.readObject(defaultConnection.id, task.objectKey ?? "")
				?.toString(),
		).toBe("0123456789");
		const row = await taskRow(task.id);
		expect(row.status).toBe("completed");
		expect(Number(row.uploadedBytes)).toBe(10);
		expect(row.leaseId).toBeNull();
		expect(row.leaseExpiresAt).toBeNull();
		expect(row.checksum).toBe(
			createHash("sha256").update("0123456789").digest("hex"),
		);
		expect(row.completedAt).not.toBeNull();
		expect(await partRows(task.id)).toHaveLength(0);
		expect(existsSync(tempPath(task.id))).toBe(false);
	});

	it("0 字节任务没有分片与临时文件也按空对象完成", async () => {
		const { task, leaseId } = await uploadingTask(0, "empty.txt");

		const node = await module.finalize({
			taskId: task.id,
			userId: testUserId,
			mode: "local",
			leaseId,
		});
		trackedNodeIds.add(node.id);

		expect(node.size).toBe(0);
		expect(
			storage.readObject(defaultConnection.id, task.objectKey ?? "")?.length,
		).toBe(0);
		expect((await taskRow(task.id)).status).toBe("completed");
		expect(await partRows(task.id)).toHaveLength(0);
	});

	it("短写或总长不符被拒：实际长度必须严格等于任务声明大小", async () => {
		const { task, leaseId } = await uploadingTask(10, "short.txt");
		await append(task.id, leaseId, 0, Buffer.from("01234"));

		await expect(
			module.finalize({
				taskId: task.id,
				userId: testUserId,
				mode: "local",
				leaseId,
			}),
		).rejects.toMatchObject({
			code: "invalid_part",
			message: "上传数据长度与任务声明大小不一致，请重新上传剩余分片",
		});
		await assertNotCompletedButRetryable(task.id);
		expect(await partRows(task.id)).toHaveLength(1);
	});

	it("账本缺片被拒：分片总长小于临时文件时任务不进入已完成", async () => {
		const { task, leaseId } = await uploadingTask(10, "missing-part.txt", 5);
		await append(task.id, leaseId, 0, Buffer.from("01234"));
		await append(task.id, leaseId, 5, Buffer.from("56789"));
		const second = (await partRows(task.id)).find(
			(part) => Number(part.offset) === 5,
		);
		if (!second) throw new Error("缺少第二片");
		await db.delete(uploadParts).where(eq(uploadParts.id, second.id));

		await expect(
			module.finalize({
				taskId: task.id,
				userId: testUserId,
				mode: "local",
				leaseId,
			}),
		).rejects.toMatchObject({ code: "invalid_part" });
		await assertNotCompletedButRetryable(task.id);
	});

	it("账本序号不连续被拒，任务保持可重试", async () => {
		const { task, leaseId } = await uploadingTask(10, "gap.txt", 5);
		await append(task.id, leaseId, 0, Buffer.from("01234"));
		await append(task.id, leaseId, 5, Buffer.from("56789"));
		const second = (await partRows(task.id)).find(
			(part) => Number(part.offset) === 5,
		);
		if (!second) throw new Error("缺少第二片");
		await db
			.update(uploadParts)
			.set({ partNumber: 3 })
			.where(eq(uploadParts.id, second.id));

		await expect(
			module.finalize({
				taskId: task.id,
				userId: testUserId,
				mode: "local",
				leaseId,
			}),
		).rejects.toMatchObject({ code: "invalid_part" });
		await assertNotCompletedButRetryable(task.id);
	});

	it("单片校验和与临时文件内容不符被拒，任务保持可重试", async () => {
		const { task, leaseId } = await uploadingTask(10, "checksum.txt", 5);
		await append(task.id, leaseId, 0, Buffer.from("01234"));
		await append(task.id, leaseId, 5, Buffer.from("56789"));
		const second = (await partRows(task.id)).find(
			(part) => Number(part.offset) === 5,
		);
		if (!second) throw new Error("缺少第二片");
		await db
			.update(uploadParts)
			.set({ checksum: "0".repeat(64) })
			.where(eq(uploadParts.id, second.id));

		await expect(
			module.finalize({
				taskId: task.id,
				userId: testUserId,
				mode: "local",
				leaseId,
			}),
		).rejects.toMatchObject({ code: "invalid_part" });
		await assertNotCompletedButRetryable(task.id);
	});

	it("临时分片缺失返回 temp_missing，任务不进入已完成", async () => {
		const { task, leaseId } = await uploadingTask(10, "temp-missing.txt");
		await append(task.id, leaseId, 0, Buffer.from("0123456789"));
		await rm(tempPath(task.id), { force: true });

		await expect(
			module.finalize({
				taskId: task.id,
				userId: testUserId,
				mode: "local",
				leaseId,
			}),
		).rejects.toMatchObject({ code: "temp_missing" });
		const row = await taskRow(task.id);
		expect(row.status).toBe("uploading");
		expect(Number(row.uploadedBytes)).toBe(0);
		expect(await partRows(task.id)).toHaveLength(0);
	});

	it("同步运行时的只读窗口内拒绝完成，任务、临时文件与账本都保留", async () => {
		const { task, leaseId } = await uploadingTask(10, "read-only.txt");
		await append(task.id, leaseId, 0, Buffer.from("0123456789"));
		const syncTaskId = `sync_readonly_${randomUUID().replace(/-/g, "")}`;
		await db.insert(syncTasks).values({
			id: syncTaskId,
			sourceConnectionId: defaultConnection.id,
			targetConnectionId: defaultConnection.id,
			status: "running",
		});
		try {
			await expect(
				module.finalize({
					taskId: task.id,
					userId: testUserId,
					mode: "local",
					leaseId,
				}),
			).rejects.toMatchObject({ code: "read_only" });

			const row = await taskRow(task.id);
			expect(row.status).toBe("uploading");
			expect(Number(row.uploadedBytes)).toBe(10);
			expect(existsSync(tempPath(task.id))).toBe(true);
			expect(await partRows(task.id)).toHaveLength(1);
			expect(
				storage.hasObject(defaultConnection.id, task.objectKey ?? ""),
			).toBe(false);
		} finally {
			await db.delete(syncTasks).where(eq(syncTasks.id, syncTaskId));
		}
	});

	it("完成时按实际大小复核配额，超限保留临时数据且扩容后可续传", async () => {
		const { task, leaseId } = await uploadingTask(10, "quota.txt");
		await append(task.id, leaseId, 0, Buffer.from("0123456789"));
		const quotaConnection = await createQuotaConnection(5);
		await db
			.update(uploadTasks)
			.set({ connectionId: quotaConnection.id })
			.where(eq(uploadTasks.id, task.id));

		await expect(
			module.finalize({
				taskId: task.id,
				userId: testUserId,
				mode: "local",
				leaseId,
			}),
		).rejects.toMatchObject({ code: "quota_exceeded" });
		await assertNotCompletedButRetryable(task.id);

		await db
			.update(uploadTasks)
			.set({ connectionId: defaultConnection.id })
			.where(eq(uploadTasks.id, task.id));
		const node = await module.finalize({
			taskId: task.id,
			userId: testUserId,
			mode: "local",
			leaseId,
		});
		trackedNodeIds.add(node.id);
		expect((await taskRow(task.id)).status).toBe("completed");
	});

	it("commitFile 失败时补偿删除对象，任务保持可重试，重试后成功", async () => {
		const { task, leaseId } = await uploadingTask(10, "commit-fail.txt");
		await append(task.id, leaseId, 0, Buffer.from("0123456789"));

		const failingDb = Object.assign(Object.create(db), {
			transaction: async () => {
				throw new Error("simulated commit tx failure");
			},
		}) as Database;
		const failingModule = createUploadTaskModule({
			db: failingDb,
			storage,
			queue,
			now: clock.now,
		});

		await expect(
			failingModule.finalize({
				taskId: task.id,
				userId: testUserId,
				mode: "local",
				leaseId,
			}),
		).rejects.toThrow("simulated commit tx failure");

		expect(storage.hasObject(defaultConnection.id, task.objectKey ?? "")).toBe(
			false,
		);
		await assertNotCompletedButRetryable(task.id);

		const node = await module.finalize({
			taskId: task.id,
			userId: testUserId,
			mode: "local",
			leaseId,
		});
		trackedNodeIds.add(node.id);
		expect(storage.hasObject(defaultConnection.id, task.objectKey ?? "")).toBe(
			true,
		);
		expect((await taskRow(task.id)).status).toBe("completed");
	});

	it("缺少、不符与过期的租约都不能完成上传", async () => {
		const missing = await uploadingTask(10, "lease-missing.txt");
		await append(
			missing.task.id,
			missing.leaseId,
			0,
			Buffer.from("0123456789"),
		);
		await expect(
			module.finalize({
				taskId: missing.task.id,
				userId: testUserId,
				mode: "local",
			}),
		).rejects.toMatchObject({ code: "lease_lost" });
		await assertNotCompletedButRetryable(missing.task.id);

		const wrong = await uploadingTask(10, "lease-wrong.txt");
		await append(wrong.task.id, wrong.leaseId, 0, Buffer.from("0123456789"));
		await expect(
			module.finalize({
				taskId: wrong.task.id,
				userId: testUserId,
				mode: "local",
				leaseId: "lease-another-tab",
			}),
		).rejects.toMatchObject({ code: "lease_lost" });
		await assertNotCompletedButRetryable(wrong.task.id);

		const expired = await uploadingTask(10, "lease-expired.txt");
		await append(
			expired.task.id,
			expired.leaseId,
			0,
			Buffer.from("0123456789"),
		);
		clock.advance(UPLOAD_LEASE_TTL_MS + 1);
		await expect(
			module.finalize({
				taskId: expired.task.id,
				userId: testUserId,
				mode: "local",
				leaseId: expired.leaseId,
			}),
		).rejects.toMatchObject({ code: "lease_lost" });
		expect((await taskRow(expired.task.id)).status).toBe("uploading");
	});

	it("本地写对象前重读租约：入口通过后租约过期则拒绝且不写对象", async () => {
		const { task, leaseId } = await uploadingTask(10, "lease-toctou.txt", 5);
		await append(task.id, leaseId, 0, Buffer.from("01234"));
		await append(task.id, leaseId, 5, Buffer.from("56789"));
		const objectKey = task.objectKey ?? "";

		// adapterFor 在入口校验之后、putObject 之前被调用：在这里让租约过期，
		// 模拟入口校验通过后、写对象之前被别的写入者接管或租约自然过期。
		const racingStorage: MemoryStorageService = {
			...storage,
			adapterFor(connection: StorageConnectionRow) {
				clock.advance(UPLOAD_LEASE_TTL_MS + 1);
				return storage.adapterFor(connection);
			},
		};
		const racingModule = createUploadTaskModule({
			db,
			storage: racingStorage,
			queue,
			now: clock.now,
		});

		await expect(
			racingModule.finalize({
				taskId: task.id,
				userId: testUserId,
				mode: "local",
				leaseId,
			}),
		).rejects.toMatchObject({ code: "lease_lost" });

		expect(storage.hasObject(defaultConnection.id, objectKey)).toBe(false);
		const row = await taskRow(task.id);
		expect(row.status).toBe("uploading");
		expect(row.leaseId).toBe(leaseId);
		await assertNotCompletedButRetryable(task.id);
	});

	it("云端写对象前重读租约：租约过期则不合并分段、不产生对象", async () => {
		const connection = await createCloudConnection();
		const { taskId, objectKey, leaseId } = await createCloudTask(connection, 5);
		let completed = 0;
		const racingStorage: MemoryStorageService = {
			...storage,
			adapterFor(row: StorageConnectionRow) {
				const inner = storage.adapterFor(row);
				if (row.id !== connection.id) return inner;
				// adapterFor 之后、completeMultipart 之前：租约到期或被别的写入者接管。
				clock.advance(UPLOAD_LEASE_TTL_MS + 1);
				return Object.assign(Object.create(inner), {
					async completeMultipart() {
						completed += 1;
					},
				});
			},
		};
		const racingModule = createUploadTaskModule({
			db,
			storage: racingStorage,
			queue,
			now: clock.now,
		});

		await expect(
			racingModule.finalize({
				taskId,
				userId: testUserId,
				mode: "cloud",
				leaseId,
				cloudParts: [{ partNumber: 1, etag: "etag-1" }],
			}),
		).rejects.toMatchObject({ code: "lease_lost" });

		expect(completed).toBe(0);
		expect(storage.hasObject(connection.id, objectKey)).toBe(false);
		const row = await taskRow(taskId);
		expect(row.status).toBe("uploading");
		expect(row.storageUploadId).toBe(`upload-session-${taskId}`);
	});

	it("云端完成成功：完成分段上传、校验实际大小并落位节点", async () => {
		const connection = await createCloudConnection();
		const cloudBytes = Buffer.from("cloud-content");
		const { taskId, objectKey, leaseId } = await createCloudTask(
			connection,
			cloudBytes.length,
		);
		const cloudModule = createUploadTaskModule({
			db,
			storage: cloudStorageWith(connection.id, async (inner, key) => {
				await inner.putObject(key, cloudBytes, {
					contentType: "text/plain",
					contentLength: cloudBytes.length,
				});
			}),
			queue,
			now: clock.now,
		});

		const node = await cloudModule.finalize({
			taskId,
			userId: testUserId,
			mode: "cloud",
			leaseId,
			cloudParts: [{ partNumber: 1, etag: "etag-1" }],
		});
		trackedNodeIds.add(node.id);

		expect(node).toMatchObject({ name: "cloud.txt", size: cloudBytes.length });
		expect(storage.readObject(connection.id, objectKey)?.toString()).toBe(
			"cloud-content",
		);
		const row = await taskRow(taskId);
		expect(row.status).toBe("completed");
		expect(Number(row.uploadedBytes)).toBe(cloudBytes.length);
	});

	it("云端实际大小与任务声明不符被拒并补偿删除对象", async () => {
		const connection = await createCloudConnection();
		const cloudBytes = Buffer.from("short");
		const { taskId, objectKey, leaseId } = await createCloudTask(
			connection,
			cloudBytes.length + 5,
		);
		const cloudModule = createUploadTaskModule({
			db,
			storage: cloudStorageWith(connection.id, async (inner, key) => {
				await inner.putObject(key, cloudBytes, {
					contentType: "text/plain",
					contentLength: cloudBytes.length,
				});
			}),
			queue,
			now: clock.now,
		});

		await expect(
			cloudModule.finalize({
				taskId,
				userId: testUserId,
				mode: "cloud",
				leaseId,
				cloudParts: [{ partNumber: 1, etag: "etag-1" }],
			}),
		).rejects.toMatchObject({
			code: "invalid_part",
			message: "云端对象大小与上传任务不一致，请重新上传",
		});

		expect(storage.hasObject(connection.id, objectKey)).toBe(false);
		const row = await taskRow(taskId);
		expect(row.status).toBe("uploading");
		expect(Number(row.uploadedBytes)).toBe(0);
		expect(row.storageUploadId).not.toBe(`upload-session-${taskId}`);
	});

	it("云端写库失败是上传错误时保留原错误码，不被吞成 temp_missing", async () => {
		const connection = await createCloudConnection();
		const cloudBytes = Buffer.from("cloud-code");
		const { taskId, objectKey, leaseId } = await createCloudTask(
			connection,
			cloudBytes.length,
		);
		const cloudStorage = cloudStorageWith(connection.id, async (inner, key) => {
			await inner.putObject(key, cloudBytes, {
				contentType: "text/plain",
				contentLength: cloudBytes.length,
			});
		});
		// commitFile 抛出的上传类错误（如配额、只读）必须保留原码，客户端才能按码分支。
		const uploadError = new UploadError(
			"quota_exceeded",
			"存储配额不足，请清理空间后重试",
		);
		const failingDb = Object.assign(Object.create(db), {
			transaction: async () => {
				throw uploadError;
			},
		}) as Database;
		const failingModule = createUploadTaskModule({
			db: failingDb,
			storage: cloudStorage,
			queue,
			now: clock.now,
		});

		await expect(
			failingModule.finalize({
				taskId,
				userId: testUserId,
				mode: "cloud",
				leaseId,
				cloudParts: [{ partNumber: 1, etag: "etag-1" }],
			}),
		).rejects.toMatchObject({
			code: "quota_exceeded",
			message: "存储配额不足，请清理空间后重试",
		});

		// 清理与重置照旧发生：对象删除、会话换新，客户端可重试。
		expect(storage.hasObject(connection.id, objectKey)).toBe(false);
		const row = await taskRow(taskId);
		expect(row.status).toBe("uploading");
		expect(Number(row.uploadedBytes)).toBe(0);
		expect(row.storageUploadId).not.toBe(`upload-session-${taskId}`);
	});

	it("云端 completeMultipart 失败时中止分段上传，任务保持可重试", async () => {
		const connection = await createCloudConnection();
		const { taskId, leaseId } = await createCloudTask(connection, 5);
		const aborted: string[] = [];
		const cloudModule = createUploadTaskModule({
			db,
			storage: cloudStorageWith(
				connection.id,
				async () => {
					throw new Error("multipart boom");
				},
				(uploadId) => aborted.push(uploadId),
			),
			queue,
			now: clock.now,
		});

		await expect(
			cloudModule.finalize({
				taskId,
				userId: testUserId,
				mode: "cloud",
				leaseId,
				cloudParts: [{ partNumber: 1, etag: "etag-1" }],
			}),
		).rejects.toMatchObject({
			code: "temp_missing",
			message: "云端上传已失效，已重置，请重新上传",
		});

		expect(aborted).toEqual([`upload-session-${taskId}`]);
		const row = await taskRow(taskId);
		expect(row.status).toBe("uploading");
		expect(Number(row.uploadedBytes)).toBe(0);
		expect(row.storageUploadId).toMatch(/^mem-upload-/);
		expect(row.storageUploadId).not.toBe(`upload-session-${taskId}`);
	});

	it("云端 commitFile 失败时删除对象并重置会话，重试后可以完成", async () => {
		const connection = await createCloudConnection();
		const cloudBytes = Buffer.from("cloud-retry");
		const { taskId, objectKey, leaseId } = await createCloudTask(
			connection,
			cloudBytes.length,
		);
		const cloudStorage = cloudStorageWith(connection.id, async (inner, key) => {
			await inner.putObject(key, cloudBytes, {
				contentType: "text/plain",
				contentLength: cloudBytes.length,
			});
		});

		// 让 commitFile 的落库事务失败一次；markCompleted 的事务仍可正常运行。
		let transactions = 0;
		const failingOnceDb = new Proxy(db, {
			get(target, prop, receiver) {
				if (prop === "transaction") {
					return (callback: (tx: never) => Promise<unknown>) => {
						transactions += 1;
						if (transactions === 1) {
							return Promise.reject(new Error("simulated commitFile failure"));
						}
						return target.transaction(callback as never);
					};
				}
				return Reflect.get(target, prop, receiver);
			},
		});
		const failingModule = createUploadTaskModule({
			db: failingOnceDb,
			storage: cloudStorage,
			queue,
			now: clock.now,
		});

		await expect(
			failingModule.finalize({
				taskId,
				userId: testUserId,
				mode: "cloud",
				leaseId,
				cloudParts: [{ partNumber: 1, etag: "etag-1" }],
			}),
		).rejects.toMatchObject({ code: "temp_missing" });

		expect(storage.hasObject(connection.id, objectKey)).toBe(false);
		const failed = await taskRow(taskId);
		expect(failed.status).toBe("uploading");
		expect(Number(failed.uploadedBytes)).toBe(0);
		expect(failed.storageUploadId).not.toBe(`upload-session-${taskId}`);

		const retryModule = createUploadTaskModule({
			db,
			storage: cloudStorage,
			queue,
			now: clock.now,
		});
		const node = await retryModule.finalize({
			taskId,
			userId: testUserId,
			mode: "cloud",
			leaseId,
			cloudParts: [{ partNumber: 1, etag: "etag-1" }],
		});
		trackedNodeIds.add(node.id);

		expect(node).toMatchObject({ name: "cloud.txt", size: cloudBytes.length });
		expect(storage.readObject(connection.id, objectKey)?.toString()).toBe(
			"cloud-retry",
		);
		expect((await taskRow(taskId)).status).toBe("completed");
	});

	it("路由 complete 成功响应仍是 { node }，形状不变", async () => {
		const { task, leaseId } = await uploadingTask(10, "route-ok.txt");
		await append(task.id, leaseId, 0, Buffer.from("0123456789"));
		const context = buildContext({
			db,
			userId: testUserId,
			storage,
			queue,
			now: clock.now,
		});

		const result = await call(
			uploadsRouter.complete,
			{ id: task.id, leaseId },
			{ context },
		);
		trackedNodeIds.add(result.node.id);

		expect(Object.keys(result)).toEqual(["node"]);
		expect(result.node).toMatchObject({
			name: "route-ok.txt",
			type: "file",
			size: 10,
			parentId: rootId,
			isFavorite: false,
		});
		expect(result.node).not.toHaveProperty("mode");
		expect((await taskRow(task.id)).status).toBe("completed");
	});

	it("路由把 quota_exceeded 映射为 BAD_REQUEST 且 data.uploadCode 稳定", async () => {
		const { task, leaseId } = await uploadingTask(10, "route-quota.txt");
		await append(task.id, leaseId, 0, Buffer.from("0123456789"));
		const quotaConnection = await createQuotaConnection(5);
		await db
			.update(uploadTasks)
			.set({ connectionId: quotaConnection.id })
			.where(eq(uploadTasks.id, task.id));
		const context = buildContext({
			db,
			userId: testUserId,
			storage,
			queue,
			now: clock.now,
		});

		await expect(
			call(uploadsRouter.complete, { id: task.id, leaseId }, { context }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			data: { uploadCode: "quota_exceeded" },
		});
		expect((await taskRow(task.id)).status).toBe("uploading");
	});

	it("路由把 invalid_part 与 lease_lost 映射为对应码并携带 uploadCode", async () => {
		const broken = await uploadingTask(10, "route-invalid.txt");
		await append(broken.task.id, broken.leaseId, 0, Buffer.from("01234"));
		const context = buildContext({
			db,
			userId: testUserId,
			storage,
			queue,
			now: clock.now,
		});
		await expect(
			call(
				uploadsRouter.complete,
				{ id: broken.task.id, leaseId: broken.leaseId },
				{ context },
			),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			data: { uploadCode: "invalid_part" },
		});

		const leased = await uploadingTask(10, "route-lease.txt");
		await append(leased.task.id, leased.leaseId, 0, Buffer.from("0123456789"));
		await expect(
			call(uploadsRouter.complete, { id: leased.task.id }, { context }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { uploadCode: "lease_lost" },
		});
		expect((await taskRow(leased.task.id)).status).toBe("uploading");
	});
});
