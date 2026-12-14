import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { StorageService } from "@cloudstorage/api/context";
import {
	createSyncTaskModule,
	isSyncError,
	SyncError,
	type SyncErrorCode,
	type SyncTaskModule,
} from "@cloudstorage/api/sync";
import {
	and,
	createDb,
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
	inArray,
	type ObjectPlacementRow,
	objectPlacements,
	type StorageConnectionRow,
	type SyncTaskRow,
	storageConnections,
	syncItems,
	syncTasks,
} from "@cloudstorage/db";
import type {
	ByteSource,
	GetObjectResult,
	ObjectRange,
	ObjectStat,
	StorageAdapter,
} from "@cloudstorage/storage";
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

type SyncItemRow = typeof syncItems.$inferSelect;

function resolveDatabaseUrl(): string {
	if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
	const envPath = resolve(import.meta.dirname, "../../../.env");
	if (existsSync(envPath)) {
		const text = readFileSync(envPath, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const match = line.match(/^DATABASE_URL=(.*)$/);
			if (match?.[1]) {
				return match[1].trim().replace(/^["']|["']$/g, "");
			}
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行同步任务模块测试");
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

function sha256(content: string | Buffer): string {
	return createHash("sha256")
		.update(
			typeof content === "string" ? Buffer.from(content, "utf8") : content,
		)
		.digest("hex");
}

type PutOptions = {
	contentType?: string | null;
	contentLength?: number | null;
};

function wrapStorage(
	base: MemoryStorageService,
	hooks: {
		getObject?: (
			key: string,
			range: ObjectRange | undefined,
			inner: StorageAdapter,
		) => Promise<GetObjectResult>;
		putObject?: (
			key: string,
			body: ByteSource,
			options: PutOptions | undefined,
			inner: StorageAdapter,
		) => Promise<{ etag?: string }>;
		statObject?: (
			key: string,
			inner: StorageAdapter,
		) => Promise<ObjectStat | null>;
	},
): StorageService {
	return {
		...base,
		adapterFor(connection) {
			const inner = base.adapterFor(connection);
			return {
				...inner,
				getObject: (key, range) =>
					hooks.getObject
						? hooks.getObject(key, range, inner)
						: inner.getObject(key, range),
				putObject: (key, body, options) =>
					hooks.putObject
						? hooks.putObject(key, body, options, inner)
						: inner.putObject(key, body, options),
				statObject: (key) =>
					hooks.statObject
						? hooks.statObject(key, inner)
						: inner.statObject(key),
				deleteObject: inner.deleteObject.bind(inner),
				copyObject: inner.copyObject.bind(inner),
				listObjects: inner.listObjects.bind(inner),
				createMultipart: inner.createMultipart.bind(inner),
				presignUploadPart: inner.presignUploadPart.bind(inner),
				completeMultipart: inner.completeMultipart.bind(inner),
				abortMultipart: inner.abortMultipart.bind(inner),
				test: inner.test.bind(inner),
			};
		},
	};
}

async function insertConnection(
	db: Database,
	name: string,
): Promise<StorageConnectionRow> {
	const id = `conn_syncm_${randomUUID().replace(/-/g, "")}`;
	const now = new Date();
	const [row] = await db
		.insert(storageConnections)
		.values({
			id,
			name,
			type: "local",
			isDefault: false,
			basePath: "",
			enabled: true,
			createdAt: now,
			updatedAt: now,
		})
		.returning();
	if (!row) throw new Error("创建测试存储连接失败");
	return row;
}

async function expectSyncFailure(
	promise: Promise<unknown>,
	code: SyncErrorCode,
	message: string,
): Promise<SyncError> {
	let caught: unknown;
	try {
		await promise;
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(SyncError);
	const syncError = caught as SyncError;
	expect(syncError.code).toBe(code);
	expect(syncError.message).toBe(message);
	return syncError;
}

describe("sync task module", () => {
	let db: Database;
	let sourceConn: StorageConnectionRow;
	let targetConn: StorageConnectionRow;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let clock: ReturnType<typeof createFakeClock>;
	let module: SyncTaskModule;
	let rootId: string;
	const testUserId = `usr_syncmodule_${randomUUID().replace(/-/g, "")}`;
	const trackedTaskIds = new Set<string>();

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		sourceConn = await insertConnection(db, "同步模块测试源连接");
		targetConn = await insertConnection(db, "同步模块测试目标连接");
	});

	afterAll(async () => {
		await db
			.delete(storageConnections)
			.where(inArray(storageConnections.id, [sourceConn.id, targetConn.id]));
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		trackedTaskIds.clear();
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		clock = createFakeClock("2026-05-06T07:08:09.000Z");
		module = createSyncTaskModule({ db, storage, queue, now: clock.now });
		rootId = `node_syncm_root_${randomUUID().replace(/-/g, "")}`;
		const now = clock.now();
		await db.insert(driveNodes).values({
			id: rootId,
			parentId: null,
			parentKey: "root",
			name: `__sync_module_${rootId}__`,
			nameNormalized: `__sync_module_${rootId}__`,
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
	});

	afterEach(async () => {
		await db
			.delete(syncTasks)
			.where(
				inArray(syncTasks.sourceConnectionId, [sourceConn.id, targetConn.id]),
			);
		if (trackedTaskIds.size > 0) {
			await db
				.delete(syncTasks)
				.where(inArray(syncTasks.id, [...trackedTaskIds]));
			trackedTaskIds.clear();
		}
		const allIds = await collectSubtreeIds(db, [rootId]);
		await db
			.delete(objectPlacements)
			.where(inArray(objectPlacements.nodeId, allIds));
		await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
	});

	async function collectSubtreeIds(
		database: Database,
		rootIds: string[],
	): Promise<string[]> {
		const result = new Set<string>(rootIds);
		let frontier = [...rootIds];
		while (frontier.length) {
			const rows = await database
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

	async function insertNode(input: {
		name: string;
		type?: "file" | "folder";
		parentId?: string | null;
		deletedAt?: Date | null;
		size?: number;
	}): Promise<DriveNodeRow> {
		const id = `node_syncm_${randomUUID().replace(/-/g, "")}`;
		const parentId = input.parentId === undefined ? rootId : input.parentId;
		const now = clock.now();
		const [row] = await db
			.insert(driveNodes)
			.values({
				id,
				parentId,
				parentKey: parentId ?? "root",
				name: input.name,
				nameNormalized: input.name.trim().toLowerCase(),
				type: input.type ?? "file",
				size: input.size ?? 0,
				deletedAt: input.deletedAt ?? null,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!row) throw new Error("创建测试节点失败");
		return row;
	}

	async function insertPlacement(input: {
		nodeId: string;
		connectionId: string;
		objectKey: string;
		size: number;
		checksum: string | null;
		status?: string;
	}): Promise<ObjectPlacementRow> {
		const now = clock.now();
		const [row] = await db
			.insert(objectPlacements)
			.values({
				id: `plc_syncm_${randomUUID().replace(/-/g, "")}`,
				nodeId: input.nodeId,
				connectionId: input.connectionId,
				objectKey: input.objectKey,
				size: input.size,
				checksum: input.checksum,
				status: input.status ?? "active",
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!row) throw new Error("创建测试放置失败");
		return row;
	}

	async function createSourceFile(
		input: {
			name?: string;
			content?: string;
			checksum?: string | null;
			objectKey?: string;
			putObject?: boolean;
			deleted?: boolean;
		} = {},
	) {
		const name = input.name ?? `file-${randomUUID().slice(0, 8)}.txt`;
		const content = input.content ?? `content-${randomUUID()}`;
		const buffer = Buffer.from(content, "utf8");
		const node = await insertNode({
			name,
			type: "file",
			size: buffer.length,
			deletedAt: input.deleted ? clock.now() : null,
		});
		const objectKey =
			input.objectKey ?? `sync-src-${randomUUID().replace(/-/g, "")}`;
		if (input.putObject !== false) {
			await storage.adapterFor(sourceConn).putObject(objectKey, buffer, {
				contentLength: buffer.length,
			});
		}
		const actualChecksum = sha256(buffer);
		const checksum =
			input.checksum === undefined ? actualChecksum : input.checksum;
		await insertPlacement({
			nodeId: node.id,
			connectionId: sourceConn.id,
			objectKey,
			size: buffer.length,
			checksum,
		});
		return {
			node,
			name,
			content,
			buffer,
			objectKey,
			actualChecksum,
			checksum,
		};
	}

	async function startTask(
		overrides: {
			sourceConnectionId?: string;
			targetConnectionId?: string;
			createdById?: string | null;
		} = {},
	): Promise<SyncTaskRow> {
		const task = await module.start({
			sourceConnectionId: overrides.sourceConnectionId ?? sourceConn.id,
			targetConnectionId: overrides.targetConnectionId ?? targetConn.id,
			createdById:
				overrides.createdById === undefined
					? testUserId
					: overrides.createdById,
		});
		trackedTaskIds.add(task.id);
		return task;
	}

	async function insertTask(
		input: {
			status?: string;
			total?: number;
			completed?: number;
			failed?: number;
			conflicts?: number;
			progress?: number;
			error?: string | null;
			finishedAt?: Date | null;
			sourceConnectionId?: string;
			targetConnectionId?: string;
			createdAt?: Date;
			updatedAt?: Date;
		} = {},
	): Promise<SyncTaskRow> {
		const id = `sync_${randomUUID().replace(/-/g, "")}`;
		trackedTaskIds.add(id);
		const at = clock.now();
		const [row] = await db
			.insert(syncTasks)
			.values({
				id,
				sourceConnectionId: input.sourceConnectionId ?? sourceConn.id,
				targetConnectionId: input.targetConnectionId ?? targetConn.id,
				status: input.status ?? "queued",
				total: input.total ?? 0,
				completed: input.completed ?? 0,
				failed: input.failed ?? 0,
				conflicts: input.conflicts ?? 0,
				progress: input.progress ?? 0,
				error: input.error ?? null,
				createdAt: input.createdAt ?? at,
				updatedAt: input.updatedAt ?? at,
				finishedAt: input.finishedAt ?? null,
			})
			.returning();
		if (!row) throw new Error("创建测试同步任务失败");
		return row;
	}

	async function insertItem(
		taskId: string,
		input: {
			status: string;
			name?: string;
			objectKey?: string;
			checksum?: string | null;
			error?: string | null;
			nodeId?: string;
		},
	): Promise<string> {
		const id = `synci_${randomUUID().replace(/-/g, "")}`;
		const at = clock.now();
		await db.insert(syncItems).values({
			id,
			taskId,
			nodeId: input.nodeId ?? `node_syncm_${randomUUID().replace(/-/g, "")}`,
			name: input.name ?? `item-${randomUUID().slice(0, 8)}.txt`,
			objectKey:
				input.objectKey ?? `sync-src-${randomUUID().replace(/-/g, "")}`,
			checksum: input.checksum ?? null,
			status: input.status,
			error: input.error ?? null,
			createdAt: at,
			updatedAt: at,
		});
		return id;
	}

	async function taskRow(taskId: string): Promise<SyncTaskRow> {
		const rows = await db
			.select()
			.from(syncTasks)
			.where(eq(syncTasks.id, taskId))
			.limit(1);
		const row = rows[0];
		if (!row) throw new Error("sync task row missing");
		return row;
	}

	async function itemRows(taskId: string): Promise<SyncItemRow[]> {
		return db
			.select()
			.from(syncItems)
			.where(eq(syncItems.taskId, taskId))
			.orderBy(syncItems.createdAt, syncItems.id);
	}

	async function targetPlacements(nodeId: string) {
		return db
			.select()
			.from(objectPlacements)
			.where(
				and(
					eq(objectPlacements.nodeId, nodeId),
					eq(objectPlacements.connectionId, targetConn.id),
					eq(objectPlacements.status, "active"),
				),
			);
	}

	describe("start", () => {
		it("start 创建任务与按节点去重的待处理条目，并入队 sync.run/sync_<taskId>", async () => {
			const alpha = await createSourceFile({
				name: "alpha.txt",
				content: "alpha",
			});
			const beta = await createSourceFile({
				name: "beta.txt",
				content: "beta",
			});
			const deleted = await createSourceFile({
				name: "deleted.txt",
				content: "deleted",
				deleted: true,
			});
			const targetOnly = await insertNode({ name: "target-only.txt" });
			await insertPlacement({
				nodeId: targetOnly.id,
				connectionId: targetConn.id,
				objectKey: "target-only-key",
				size: 3,
				checksum: sha256("xyz"),
			});
			const inactive = await insertNode({ name: "inactive.txt" });
			await insertPlacement({
				nodeId: inactive.id,
				connectionId: sourceConn.id,
				objectKey: "inactive-key",
				size: 3,
				checksum: sha256("abc"),
				status: "removed",
			});

			const task = await startTask({ createdById: testUserId });

			expect(task.id).toMatch(/^sync_[0-9a-f]{32}$/);
			expect(task).toMatchObject({
				sourceConnectionId: sourceConn.id,
				targetConnectionId: targetConn.id,
				status: "queued",
				total: 2,
				completed: 0,
				failed: 0,
				conflicts: 0,
				progress: 0,
				error: null,
				createdById: testUserId,
				finishedAt: null,
			});
			expect(task.createdAt.toISOString()).toBe(clock.now().toISOString());
			expect(task.updatedAt.toISOString()).toBe(clock.now().toISOString());
			expect(await taskRow(task.id)).toEqual(task);

			const items = await itemRows(task.id);
			expect(items).toHaveLength(2);
			expect(
				items.map((item) => ({
					nodeId: item.nodeId,
					name: item.name,
					objectKey: item.objectKey,
					checksum: item.checksum,
					status: item.status,
					error: item.error,
				})),
			).toEqual(
				expect.arrayContaining([
					{
						nodeId: alpha.node.id,
						name: "alpha.txt",
						objectKey: alpha.objectKey,
						checksum: alpha.actualChecksum,
						status: "pending",
						error: null,
					},
					{
						nodeId: beta.node.id,
						name: "beta.txt",
						objectKey: beta.objectKey,
						checksum: beta.actualChecksum,
						status: "pending",
						error: null,
					},
				]),
			);
			expect(items.every((item) => item.id.startsWith("synci_"))).toBe(true);
			expect(items.every((item) => item.taskId === task.id)).toBe(true);
			expect(
				items.every(
					(item) => item.createdAt.getTime() === task.createdAt.getTime(),
				),
			).toBe(true);
			expect(deleted.node.id).toBeTruthy();
			expect(queue.jobs).toEqual([
				{
					name: "sync.run",
					payload: { taskId: task.id },
					options: { jobId: `sync_${task.id}` },
				},
			]);
		});

		it("start 在源连接没有活跃放置文件节点时创建 0 条目任务并入队", async () => {
			const task = await startTask();
			expect(task).toMatchObject({ status: "queued", total: 0 });
			expect(await itemRows(task.id)).toHaveLength(0);
			expect(queue.jobs).toEqual([
				{
					name: "sync.run",
					payload: { taskId: task.id },
					options: { jobId: `sync_${task.id}` },
				},
			]);
		});

		it("start 连接校验：源/目标不存在按连接文案区分，同源按 invalid_connection 拒绝且不建任务不入队", async () => {
			const missing = `conn_missing_${randomUUID()}`;
			await expectSyncFailure(
				module.start({
					sourceConnectionId: missing,
					targetConnectionId: targetConn.id,
				}),
				"connection_not_found",
				"源连接不存在",
			);
			await expectSyncFailure(
				module.start({
					sourceConnectionId: sourceConn.id,
					targetConnectionId: missing,
				}),
				"connection_not_found",
				"目标连接不存在",
			);
			await expectSyncFailure(
				module.start({
					sourceConnectionId: sourceConn.id,
					targetConnectionId: sourceConn.id,
				}),
				"invalid_connection",
				"源连接和目标连接不能相同",
			);
			expect(
				await db
					.select()
					.from(syncTasks)
					.where(
						inArray(syncTasks.sourceConnectionId, [
							sourceConn.id,
							targetConn.id,
						]),
					),
			).toHaveLength(0);
			expect(queue.jobs).toHaveLength(0);
		});

		it("start 入队失败：任务置 failed 并记录 Redis 错误，抛 queue_unavailable", async () => {
			await createSourceFile({ name: "alpha.txt", content: "alpha" });
			queue.failNext();
			await expectSyncFailure(
				startTask(),
				"queue_unavailable",
				"后台任务队列不可用，请检查 Redis 配置",
			);
			const rows = await db
				.select()
				.from(syncTasks)
				.where(eq(syncTasks.sourceConnectionId, sourceConn.id));
			expect(rows).toHaveLength(1);
			const row = rows[0] as SyncTaskRow;
			trackedTaskIds.add(row.id);
			expect(row).toMatchObject({
				status: "failed",
				error: "后台任务队列不可用，请检查 Redis",
				total: 1,
				progress: 0,
			});
			expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(row.updatedAt.toISOString()).toBe(clock.now().toISOString());
			expect(await itemRows(row.id)).toHaveLength(1);
			expect(queue.jobs).toHaveLength(0);
		});
	});

	describe("pause", () => {
		it("pause 仅 queued/running 可暂停：条件更新置 paused 且不改 finishedAt/error", async () => {
			for (const status of ["queued", "running"] as const) {
				const task = await insertTask({ status, progress: 12 });
				clock.advance(1000);
				const paused = await module.pause({ taskId: task.id });
				expect(paused).toMatchObject({
					id: task.id,
					status: "paused",
					progress: 12,
					error: null,
					finishedAt: null,
				});
				expect(paused.updatedAt.toISOString()).toBe(clock.now().toISOString());
				expect((await taskRow(task.id)).status).toBe("paused");
			}
			for (const status of [
				"paused",
				"completed",
				"failed",
				"cancelled",
			] as const) {
				const task = await insertTask({
					status,
					error: status === "failed" ? "旧错误" : null,
					finishedAt: status === "failed" ? clock.now() : null,
					updatedAt: clock.now(),
				});
				await expectSyncFailure(
					module.pause({ taskId: task.id }),
					"status_not_allowed",
					"只有排队或执行中的同步任务可以暂停",
				);
				const row = await taskRow(task.id);
				expect(row.status).toBe(status);
				expect(row.error).toBe(status === "failed" ? "旧错误" : null);
			}
			await expectSyncFailure(
				module.pause({ taskId: `sync_missing_${randomUUID()}` }),
				"task_not_found",
				"同步任务不存在",
			);
		});
	});

	describe("resume", () => {
		it("resume 仅 paused 可恢复：置 queued、清错误与完成时间，并入队带毫秒时间戳的 jobId", async () => {
			const paused = await insertTask({
				status: "paused",
				progress: 40,
				error: "旧错误",
				finishedAt: clock.now(),
			});
			clock.advance(2500);
			const resumed = await module.resume({ taskId: paused.id });
			expect(resumed).toMatchObject({
				id: paused.id,
				status: "queued",
				progress: 40,
				error: null,
				finishedAt: null,
			});
			expect(resumed.updatedAt.toISOString()).toBe(clock.now().toISOString());
			expect(queue.jobs).toEqual([
				{
					name: "sync.run",
					payload: { taskId: paused.id },
					options: {
						jobId: `sync_${paused.id}_${clock.now().getTime()}`,
					},
				},
			]);

			for (const status of [
				"queued",
				"running",
				"completed",
				"failed",
				"cancelled",
			] as const) {
				const task = await insertTask({ status });
				await expectSyncFailure(
					module.resume({ taskId: task.id }),
					"status_not_allowed",
					"只有已暂停的同步任务可以恢复",
				);
				expect((await taskRow(task.id)).status).toBe(status);
			}
			expect(queue.jobs).toHaveLength(1);
			await expectSyncFailure(
				module.resume({ taskId: `sync_missing_${randomUUID()}` }),
				"task_not_found",
				"同步任务不存在",
			);
		});

		it("resume/retryFailed 的 jobId 带时间戳且彼此不同，也不同于 start 的 sync_<taskId>", async () => {
			const task = await startTask();
			queue.clear();
			await module.pause({ taskId: task.id });
			clock.advance(10);
			const firstTs = clock.now().getTime();
			await module.resume({ taskId: task.id });
			const firstJobId = queue.jobs[0]?.options?.jobId;
			expect(firstJobId).toBe(`sync_${task.id}_${firstTs}`);

			await module.pause({ taskId: task.id });
			clock.advance(10);
			const secondTs = clock.now().getTime();
			await module.resume({ taskId: task.id });
			const secondJobId = queue.jobs[1]?.options?.jobId;
			expect(secondJobId).toBe(`sync_${task.id}_${secondTs}`);

			await db
				.update(syncTasks)
				.set({ status: "failed", error: "失败", finishedAt: clock.now() })
				.where(eq(syncTasks.id, task.id));
			await insertItem(task.id, { status: "failed", error: "失败" });
			clock.advance(10);
			const retryTs = clock.now().getTime();
			await module.retryFailed({ taskId: task.id });
			const retryJobId = queue.jobs[2]?.options?.jobId;
			expect(retryJobId).toBe(`sync_${task.id}_${retryTs}`);

			expect(
				new Set([firstJobId, secondJobId, retryJobId, `sync_${task.id}`]).size,
			).toBe(4);
		});

		it("resume 入队失败：任务置 failed 并记录错误，抛 queue_unavailable", async () => {
			const paused = await insertTask({
				status: "paused",
				error: "旧错误",
				finishedAt: clock.now(),
			});
			clock.advance(1000);
			queue.failNext();
			await expectSyncFailure(
				module.resume({ taskId: paused.id }),
				"queue_unavailable",
				"后台任务队列不可用，请检查 Redis 配置",
			);
			const row = await taskRow(paused.id);
			expect(row).toMatchObject({
				status: "failed",
				error: "后台任务队列不可用，请检查 Redis",
			});
			expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(row.updatedAt.toISOString()).toBe(clock.now().toISOString());
			expect(queue.jobs).toHaveLength(0);
		});
	});

	describe("cancel", () => {
		it("cancel 仅非终态可取消：置 cancelled、finishedAt 与 updatedAt；终态拒绝且不覆盖", async () => {
			for (const status of ["queued", "running", "paused"] as const) {
				const task = await insertTask({ status });
				clock.advance(1000);
				const cancelled = await module.cancel({ taskId: task.id });
				expect(cancelled).toMatchObject({
					id: task.id,
					status: "cancelled",
				});
				expect(cancelled.finishedAt?.toISOString()).toBe(
					clock.now().toISOString(),
				);
				expect(cancelled.updatedAt.toISOString()).toBe(
					clock.now().toISOString(),
				);
				expect((await taskRow(task.id)).status).toBe("cancelled");
			}
			for (const status of ["completed", "failed", "cancelled"] as const) {
				const task = await insertTask({
					status,
					error: status === "failed" ? "旧错误" : null,
					finishedAt: clock.now(),
				});
				await expectSyncFailure(
					module.cancel({ taskId: task.id }),
					"status_not_allowed",
					"任务已结束，不能取消",
				);
				const row = await taskRow(task.id);
				expect(row.status).toBe(status);
				expect(row.error).toBe(status === "failed" ? "旧错误" : null);
			}
			await expectSyncFailure(
				module.cancel({ taskId: `sync_missing_${randomUUID()}` }),
				"task_not_found",
				"同步任务不存在",
			);
		});

		it("并发取消只有一个成功，另一个按终态拒绝", async () => {
			const task = await insertTask({ status: "queued" });
			const results = await Promise.allSettled([
				module.cancel({ taskId: task.id }),
				module.cancel({ taskId: task.id }),
			]);
			const fulfilled = results.filter((r) => r.status === "fulfilled");
			const rejected = results.filter(
				(r): r is PromiseRejectedResult => r.status === "rejected",
			);
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(1);
			const error = rejected[0]?.reason;
			expect(isSyncError(error)).toBe(true);
			expect((error as SyncError).code).toBe("status_not_allowed");
			expect((error as SyncError).message).toBe("任务已结束，不能取消");
			expect((await taskRow(task.id)).status).toBe("cancelled");
		});
	});

	describe("retryFailed", () => {
		it("retryFailed 仅 failed 可重试：重置 failed 条目并重算计数/进度，清错误与完成时间并入队唯一 jobId", async () => {
			const task = await insertTask({
				status: "failed",
				total: 4,
				completed: 9,
				failed: 9,
				conflicts: 9,
				progress: 30,
				error: "部分文件同步失败，请查看逐项诊断",
				finishedAt: clock.now(),
			});
			await insertItem(task.id, { status: "copied", name: "copied-1" });
			await insertItem(task.id, { status: "copied", name: "copied-2" });
			await insertItem(task.id, {
				status: "failed",
				name: "failed-1",
				error: "旧错误",
			});
			await insertItem(task.id, {
				status: "conflict",
				name: "conflict-1",
				error: "目标对象校验和不一致，未自动覆盖",
			});
			clock.advance(3000);
			const retried = await module.retryFailed({ taskId: task.id });
			expect(retried).toMatchObject({
				id: task.id,
				status: "queued",
				completed: 2,
				failed: 0,
				conflicts: 1,
				total: 4,
				progress: 75,
				error: null,
				finishedAt: null,
			});
			expect(retried.updatedAt.toISOString()).toBe(clock.now().toISOString());
			const items = await itemRows(task.id);
			const byName = new Map(items.map((item) => [item.name, item]));
			expect(byName.get("failed-1")).toMatchObject({
				status: "pending",
				error: null,
			});
			expect(byName.get("copied-1")?.status).toBe("copied");
			expect(byName.get("copied-2")?.status).toBe("copied");
			expect(byName.get("conflict-1")?.status).toBe("conflict");
			expect(queue.jobs).toEqual([
				{
					name: "sync.run",
					payload: { taskId: task.id },
					options: { jobId: `sync_${task.id}_${clock.now().getTime()}` },
				},
			]);

			for (const status of [
				"queued",
				"running",
				"paused",
				"completed",
				"cancelled",
			] as const) {
				const other = await insertTask({ status });
				await expectSyncFailure(
					module.retryFailed({ taskId: other.id }),
					"status_not_allowed",
					"只有失败的同步任务可以重试失败项",
				);
				expect((await taskRow(other.id)).status).toBe(status);
			}
			await expectSyncFailure(
				module.retryFailed({ taskId: `sync_missing_${randomUUID()}` }),
				"task_not_found",
				"同步任务不存在",
			);
		});

		it("retryFailed 入队失败：任务置 failed 并记录 Redis 错误，抛 queue_unavailable", async () => {
			const task = await insertTask({
				status: "failed",
				total: 2,
				completed: 1,
				failed: 1,
				progress: 50,
				error: "部分文件同步失败，请查看逐项诊断",
				finishedAt: clock.now(),
			});
			await insertItem(task.id, { status: "copied", name: "copied-1" });
			await insertItem(task.id, {
				status: "failed",
				name: "failed-1",
				error: "旧错误",
			});
			clock.advance(1000);
			queue.failNext();
			await expectSyncFailure(
				module.retryFailed({ taskId: task.id }),
				"queue_unavailable",
				"后台任务队列不可用，请检查 Redis 配置",
			);
			const row = await taskRow(task.id);
			expect(row).toMatchObject({
				status: "failed",
				error: "后台任务队列不可用，请检查 Redis",
				completed: 1,
				failed: 0,
				conflicts: 0,
				progress: 50,
			});
			expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(
				(await itemRows(task.id)).find((i) => i.name === "failed-1")?.status,
			).toBe("pending");
			expect(queue.jobs).toHaveLength(0);
		});
	});

	describe("execute", () => {
		function useWrappedModule(hooks: Parameters<typeof wrapStorage>[1]): void {
			module = createSyncTaskModule({
				db,
				storage: wrapStorage(storage, hooks),
				queue,
				now: clock.now,
			});
		}

		async function executeTask(taskId: string): Promise<SyncTaskRow> {
			const result = await module.execute(taskId);
			if (!result) throw new Error("execute 未返回任务行");
			return result;
		}

		it("execute 成功：目标对象写入、放置登记，任务 completed 且进度 100", async () => {
			const alpha = await createSourceFile({
				name: "alpha.txt",
				content: "alpha",
			});
			const beta = await createSourceFile({
				name: "beta.txt",
				content: "beta",
			});
			const task = await startTask();
			clock.advance(1000);
			const result = await executeTask(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "completed",
				total: 2,
				completed: 2,
				failed: 0,
				conflicts: 0,
				progress: 100,
				error: null,
			});
			expect(result.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(result.updatedAt.toISOString()).toBe(clock.now().toISOString());
			expect(await taskRow(task.id)).toEqual(result);
			const items = await itemRows(task.id);
			expect(items).toHaveLength(2);
			expect(
				items.every((item) => item.status === "copied" && item.error === null),
			).toBe(true);

			for (const file of [alpha, beta]) {
				expect(
					storage.readObject(targetConn.id, file.objectKey)?.toString("utf8"),
				).toBe(file.content);
				const placements = await targetPlacements(file.node.id);
				expect(placements).toHaveLength(1);
				expect(placements[0]).toMatchObject({
					nodeId: file.node.id,
					connectionId: targetConn.id,
					objectKey: file.objectKey,
					size: file.buffer.length,
					checksum: file.actualChecksum,
					status: "active",
				});
			}
			expect(queue.jobs).toHaveLength(1);
		});

		it("execute 对 running 任务视为队列重试继续执行", async () => {
			const file = await createSourceFile({
				name: "resume.txt",
				content: "resume",
			});
			const task = await startTask();
			await db
				.update(syncTasks)
				.set({ status: "running", updatedAt: clock.now() })
				.where(eq(syncTasks.id, task.id));
			const result = await executeTask(task.id);
			expect(result).toMatchObject({
				status: "completed",
				total: 1,
				completed: 1,
				progress: 100,
			});
			expect(
				storage.readObject(targetConn.id, file.objectKey)?.toString("utf8"),
			).toBe("resume");
		});

		it("execute 0 条目任务直接 completed 且进度 100", async () => {
			const task = await startTask();
			clock.advance(1000);
			const result = await executeTask(task.id);
			expect(result).toMatchObject({
				status: "completed",
				total: 0,
				completed: 0,
				failed: 0,
				conflicts: 0,
				progress: 100,
				error: null,
			});
			expect(result.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(await itemRows(task.id)).toHaveLength(0);
		});

		it("execute 仅 queued/running 执行；paused/cancelled/completed/failed 原样返回；缺失返回 null", async () => {
			for (const status of [
				"paused",
				"cancelled",
				"completed",
				"failed",
			] as const) {
				const task = await insertTask({
					status,
					progress: 33,
					error: status === "failed" ? "旧错误" : null,
					finishedAt: status === "paused" ? null : clock.now(),
				});
				const before = await taskRow(task.id);
				const result = await module.execute(task.id);
				expect(result).toEqual(before);
				expect(await taskRow(task.id)).toEqual(before);
			}
			expect(await module.execute(`sync_missing_${randomUUID()}`)).toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("execute 连接缺失：任务置 failed、error 同步连接不存在并正常返回", async () => {
			const missingSource = `conn_missing_${randomUUID()}`;
			const task = await insertTask({
				status: "queued",
				sourceConnectionId: missingSource,
				total: 1,
			});
			await insertItem(task.id, { status: "pending" });
			const result = await executeTask(task.id);
			expect(result).toMatchObject({
				id: task.id,
				status: "failed",
				error: "同步连接不存在",
			});
			expect(result.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect((await taskRow(task.id)).status).toBe("failed");
			expect((await itemRows(task.id))[0]?.status).toBe("pending");

			const missingTarget = `conn_missing_${randomUUID()}`;
			const targetTask = await insertTask({
				status: "queued",
				targetConnectionId: missingTarget,
				total: 0,
			});
			const targetResult = await executeTask(targetTask.id);
			expect(targetResult).toMatchObject({
				id: targetTask.id,
				status: "failed",
				error: "同步连接不存在",
			});
			expect(targetResult.finishedAt?.toISOString()).toBe(
				clock.now().toISOString(),
			);
		});

		it("目标对象已有相同校验和：复用目标对象、copied，放置幂等不产生第二条活跃放置", async () => {
			const file = await createSourceFile({
				name: "same.txt",
				content: "same-bytes",
			});
			await storage
				.adapterFor(targetConn)
				.putObject(file.objectKey, file.buffer, {
					contentLength: file.buffer.length,
				});
			const existingPlacement = await insertPlacement({
				nodeId: file.node.id,
				connectionId: targetConn.id,
				objectKey: "pre-existing-target-key",
				size: 99,
				checksum: "pre-existing-checksum",
			});
			const putCalls: string[] = [];
			useWrappedModule({
				putObject: async (key, body, options, inner) => {
					putCalls.push(key);
					return inner.putObject(key, body, options);
				},
			});
			const task = await startTask();
			clock.advance(1000);
			const result = await executeTask(task.id);

			expect((await itemRows(task.id))[0]).toMatchObject({
				status: "copied",
				error: null,
			});
			expect(putCalls).toEqual([]);
			expect(
				storage.readObject(targetConn.id, file.objectKey)?.toString("utf8"),
			).toBe("same-bytes");
			const placements = await targetPlacements(file.node.id);
			expect(placements).toHaveLength(1);
			expect(placements[0]).toMatchObject({
				id: existingPlacement.id,
				objectKey: "pre-existing-target-key",
				size: 99,
				checksum: "pre-existing-checksum",
			});
			expect(result).toMatchObject({
				status: "completed",
				total: 1,
				completed: 1,
				failed: 0,
				conflicts: 0,
				progress: 100,
				error: null,
			});
		});

		it("目标对象已有相同校验和且无放置：copied 并按目标对象大小登记放置", async () => {
			const file = await createSourceFile({
				name: "same-no-placement.txt",
				content: "same-2",
			});
			await storage
				.adapterFor(targetConn)
				.putObject(file.objectKey, file.buffer, {
					contentLength: file.buffer.length,
				});
			const task = await startTask();
			const result = await executeTask(task.id);
			expect(result.status).toBe("completed");
			expect((await itemRows(task.id))[0]).toMatchObject({
				status: "copied",
				error: null,
			});
			const placements = await targetPlacements(file.node.id);
			expect(placements).toHaveLength(1);
			expect(placements[0]).toMatchObject({
				objectKey: file.objectKey,
				size: file.buffer.length,
				checksum: file.actualChecksum,
			});
		});

		it("目标对象已存在且条目无校验和：沿用旧语义 copied 并登记放置（checksum 为 null）", async () => {
			const file = await createSourceFile({
				name: "legacy.txt",
				content: "legacy-source",
				checksum: null,
			});
			await storage
				.adapterFor(targetConn)
				.putObject(file.objectKey, Buffer.from("target-legacy", "utf8"), {
					contentLength: 13,
				});
			const task = await startTask();
			const result = await executeTask(task.id);
			expect(result).toMatchObject({
				status: "completed",
				completed: 1,
				failed: 0,
				conflicts: 0,
			});
			expect((await itemRows(task.id))[0]).toMatchObject({
				status: "copied",
				error: null,
			});
			const placements = await targetPlacements(file.node.id);
			expect(placements).toHaveLength(1);
			expect(placements[0]).toMatchObject({
				objectKey: file.objectKey,
				size: 13,
				checksum: null,
			});
			expect(
				storage.readObject(targetConn.id, file.objectKey)?.toString("utf8"),
			).toBe("target-legacy");
		});

		it("目标对象已有不同内容：条目 conflict、不覆盖目标、不登记放置，任务 completed 且冲突不计失败", async () => {
			const file = await createSourceFile({
				name: "conflict.txt",
				content: "source-bytes",
			});
			await storage
				.adapterFor(targetConn)
				.putObject(file.objectKey, Buffer.from("target-bytes", "utf8"), {
					contentLength: 12,
				});
			const task = await startTask();
			clock.advance(1000);
			const result = await executeTask(task.id);

			expect((await itemRows(task.id))[0]).toMatchObject({
				status: "conflict",
				error: "目标对象校验和不一致，未自动覆盖",
			});
			expect(
				storage.readObject(targetConn.id, file.objectKey)?.toString("utf8"),
			).toBe("target-bytes");
			expect(await targetPlacements(file.node.id)).toHaveLength(0);
			expect(result).toMatchObject({
				status: "completed",
				total: 1,
				completed: 0,
				failed: 0,
				conflicts: 1,
				progress: 100,
				error: null,
			});
			expect(result.finishedAt?.toISOString()).toBe(clock.now().toISOString());
		});

		it("复制后校验和不一致：条目 conflict、不登记放置且保留已写入目标内容，任务 completed 带冲突", async () => {
			const file = await createSourceFile({
				name: "mismatch.txt",
				content: "actual-source-bytes",
				checksum: "expected-wrong-checksum",
			});
			const task = await startTask();
			clock.advance(1000);
			const result = await executeTask(task.id);

			expect((await itemRows(task.id))[0]).toMatchObject({
				status: "conflict",
				error: "复制后校验和不一致",
			});
			expect(
				storage.readObject(targetConn.id, file.objectKey)?.toString("utf8"),
			).toBe("actual-source-bytes");
			expect(await targetPlacements(file.node.id)).toHaveLength(0);
			expect(result).toMatchObject({
				status: "completed",
				total: 1,
				completed: 0,
				failed: 0,
				conflicts: 1,
				progress: 100,
				error: null,
			});
		});

		it("源对象缺失：对应条目 failed、任务 failed 并记录逐项诊断，正常返回", async () => {
			const missing = await createSourceFile({
				name: "missing.txt",
				content: "gone",
				putObject: false,
			});
			const ok = await createSourceFile({ name: "ok.txt", content: "ok" });
			const task = await startTask();
			clock.advance(1000);
			const result = await executeTask(task.id);

			const items = await itemRows(task.id);
			const failedItem = items.find((item) => item.nodeId === missing.node.id);
			const copiedItem = items.find((item) => item.nodeId === ok.node.id);
			expect(failedItem?.status).toBe("failed");
			expect(failedItem?.error).toContain("对象读取失败");
			expect(copiedItem?.status).toBe("copied");
			expect(result).toMatchObject({
				status: "failed",
				total: 2,
				completed: 1,
				failed: 1,
				conflicts: 0,
				progress: 99,
				error: "部分文件同步失败，请查看逐项诊断",
			});
			expect(result.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(storage.hasObject(targetConn.id, missing.objectKey)).toBe(false);
			expect(await targetPlacements(missing.node.id)).toHaveLength(0);
			expect(
				storage.readObject(targetConn.id, ok.objectKey)?.toString("utf8"),
			).toBe("ok");
		});

		it("目标对象读取/校验异常记为条目失败", async () => {
			const file = await createSourceFile({
				name: "target-read-fail.txt",
				content: "src",
			});
			await storage
				.adapterFor(targetConn)
				.putObject(file.objectKey, Buffer.from("target", "utf8"), {
					contentLength: 6,
				});
			useWrappedModule({
				getObject: async () => {
					throw new Error("读取目标失败");
				},
			});
			const task = await startTask();
			const result = await executeTask(task.id);
			expect((await itemRows(task.id))[0]).toMatchObject({
				status: "failed",
				error: expect.stringContaining("读取目标失败"),
			});
			expect(result).toMatchObject({
				status: "failed",
				failed: 1,
				error: "部分文件同步失败，请查看逐项诊断",
			});
			expect(await targetPlacements(file.node.id)).toHaveLength(0);
		});

		it("条目失败错误截断为 500 字", async () => {
			await createSourceFile({ name: "long-error.txt", content: "long" });
			const longMessage = "E".repeat(800);
			useWrappedModule({
				getObject: async () => {
					throw new Error(longMessage);
				},
			});
			const task = await startTask();
			const result = await executeTask(task.id);
			const item = (await itemRows(task.id))[0];
			expect(item?.status).toBe("failed");
			expect(item?.error).toHaveLength(500);
			expect(item?.error?.startsWith("对象读取失败：")).toBe(true);
			expect(result.status).toBe("failed");
		});

		it("重试失败项后只重置 failed 条目，再执行只复制剩余 pending 条目", async () => {
			const first = await createSourceFile({
				name: "first.txt",
				content: "first",
			});
			const second = await createSourceFile({
				name: "second.txt",
				content: "second",
				putObject: false,
			});
			const putCalls: string[] = [];
			useWrappedModule({
				putObject: async (key, body, options, inner) => {
					putCalls.push(key);
					return inner.putObject(key, body, options);
				},
			});
			const task = await startTask();
			const failedRun = await executeTask(task.id);
			expect(failedRun).toMatchObject({
				status: "failed",
				total: 2,
				completed: 1,
				failed: 1,
				conflicts: 0,
				progress: 99,
				error: "部分文件同步失败，请查看逐项诊断",
			});
			expect(putCalls).toEqual([first.objectKey]);

			await storage
				.adapterFor(sourceConn)
				.putObject(second.objectKey, second.buffer, {
					contentLength: second.buffer.length,
				});
			clock.advance(1000);
			const retried = await module.retryFailed({ taskId: task.id });
			expect(retried).toMatchObject({
				status: "queued",
				completed: 1,
				failed: 0,
				conflicts: 0,
				progress: 50,
				error: null,
				finishedAt: null,
			});
			const secondItem = (await itemRows(task.id)).find(
				(item) => item.nodeId === second.node.id,
			);
			expect(secondItem).toMatchObject({ status: "pending", error: null });
			expect(
				(await itemRows(task.id)).find((item) => item.nodeId === first.node.id)
					?.status,
			).toBe("copied");

			clock.advance(1000);
			const done = await executeTask(task.id);
			expect(done).toMatchObject({
				status: "completed",
				total: 2,
				completed: 2,
				failed: 0,
				conflicts: 0,
				progress: 100,
				error: null,
			});
			expect(done.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(putCalls).toEqual([first.objectKey, second.objectKey]);
			expect(
				storage.readObject(targetConn.id, second.objectKey)?.toString("utf8"),
			).toBe("second");
			const finalItems = await itemRows(task.id);
			expect(
				finalItems.every(
					(item) => item.status === "copied" && item.error === null,
				),
			).toBe(true);
		});

		it("暂停在条目边界生效：后续 pending 不处理、任务 paused、计数/进度一致且 finishedAt 维持；恢复后只处理 pending 并入队唯一 jobId", async () => {
			const fileA = await createSourceFile({
				name: "pause-a.txt",
				content: "pause-a",
			});
			const fileB = await createSourceFile({
				name: "pause-b.txt",
				content: "pause-b",
			});
			let taskId = "";
			let statusWhenPut: string | null = null;
			const putCalls: string[] = [];
			useWrappedModule({
				putObject: async (key, body, options, inner) => {
					if (putCalls.length === 0) {
						statusWhenPut = (await taskRow(taskId)).status;
						await module.pause({ taskId });
					}
					putCalls.push(key);
					return inner.putObject(key, body, options);
				},
			});
			const task = await startTask();
			taskId = task.id;
			clock.advance(1000);
			const paused = await executeTask(task.id);

			expect(statusWhenPut).toBe("running");
			expect(putCalls).toHaveLength(1);
			expect(paused).toMatchObject({
				id: task.id,
				status: "paused",
				total: 2,
				completed: 1,
				failed: 0,
				conflicts: 0,
				progress: 50,
				error: null,
				finishedAt: null,
			});
			const itemsAfterPause = await itemRows(task.id);
			expect(
				itemsAfterPause.filter((item) => item.status === "copied"),
			).toHaveLength(1);
			expect(
				itemsAfterPause.filter((item) => item.status === "pending"),
			).toHaveLength(1);
			expect(storage.listKeys(targetConn.id)).toHaveLength(1);
			const pausedRow = await taskRow(task.id);
			expect(pausedRow.finishedAt).toBeNull();

			const again = await module.execute(task.id);
			expect(again).toEqual(pausedRow);
			expect(putCalls).toHaveLength(1);

			clock.advance(2000);
			const resumeTs = clock.now().getTime();
			const resumed = await module.resume({ taskId: task.id });
			expect(resumed).toMatchObject({
				status: "queued",
				error: null,
				finishedAt: null,
			});
			expect(queue.jobs.at(-1)).toEqual({
				name: "sync.run",
				payload: { taskId: task.id },
				options: { jobId: `sync_${task.id}_${resumeTs}` },
			});

			clock.advance(500);
			const done = await executeTask(task.id);
			expect(done).toMatchObject({
				status: "completed",
				total: 2,
				completed: 2,
				failed: 0,
				conflicts: 0,
				progress: 100,
				error: null,
			});
			expect(done.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(putCalls).toHaveLength(2);
			expect(new Set(putCalls)).toEqual(
				new Set([fileA.objectKey, fileB.objectKey]),
			);
			const finalItems = await itemRows(task.id);
			expect(
				finalItems.every(
					(item) => item.status === "copied" && item.error === null,
				),
			).toBe(true);
			expect(storage.listKeys(targetConn.id)).toHaveLength(2);
			expect(
				storage.readObject(targetConn.id, fileA.objectKey)?.toString("utf8"),
			).toBe("pause-a");
			expect(
				storage.readObject(targetConn.id, fileB.objectKey)?.toString("utf8"),
			).toBe("pause-b");
		});

		it("取消在条目边界生效：任务保持 cancelled、后续 pending 不处理，收尾不覆盖为 completed", async () => {
			await createSourceFile({ name: "cancel-a.txt", content: "cancel-a" });
			await createSourceFile({ name: "cancel-b.txt", content: "cancel-b" });
			let taskId = "";
			let cancelFinishedAt = "";
			const putCalls: string[] = [];
			useWrappedModule({
				putObject: async (key, body, options, inner) => {
					if (putCalls.length === 0) {
						const cancelled = await module.cancel({ taskId });
						cancelFinishedAt = cancelled.finishedAt?.toISOString() ?? "";
					}
					putCalls.push(key);
					return inner.putObject(key, body, options);
				},
			});
			const task = await startTask();
			taskId = task.id;
			clock.advance(1000);
			const result = await executeTask(task.id);

			expect(putCalls).toHaveLength(1);
			expect(cancelFinishedAt).toBe(clock.now().toISOString());
			expect(result).toMatchObject({
				status: "cancelled",
				completed: 1,
				failed: 0,
				conflicts: 0,
				progress: 50,
				error: null,
			});
			const row = await taskRow(task.id);
			expect(row.status).toBe("cancelled");
			expect(row.error).toBeNull();
			expect(row.finishedAt?.toISOString()).toBe(cancelFinishedAt);
			const items = await itemRows(task.id);
			expect(items.filter((item) => item.status === "copied")).toHaveLength(1);
			expect(items.filter((item) => item.status === "pending")).toHaveLength(1);
			expect(storage.listKeys(targetConn.id)).toHaveLength(1);
		});

		it("在最后一个条目写入期间取消：收尾重读 cancelled 原样返回，不覆盖为 completed", async () => {
			const file = await createSourceFile({
				name: "last-cancel.txt",
				content: "last",
			});
			let taskId = "";
			useWrappedModule({
				putObject: async (key, body, options, inner) => {
					await module.cancel({ taskId });
					return inner.putObject(key, body, options);
				},
			});
			const task = await startTask();
			taskId = task.id;
			clock.advance(1000);
			const result = await executeTask(task.id);

			const row = await taskRow(task.id);
			expect(row.status).toBe("cancelled");
			expect(result.status).toBe("cancelled");
			expect((await itemRows(task.id))[0]?.status).toBe("copied");
			expect(
				storage.readObject(targetConn.id, file.objectKey)?.toString("utf8"),
			).toBe("last");
		});

		it("复制写入异常记为条目失败，任务 failed 且不登记放置", async () => {
			const file = await createSourceFile({
				name: "write-fail.txt",
				content: "write-fail",
			});
			useWrappedModule({
				putObject: async () => {
					throw new Error("目标写入失败");
				},
			});
			const task = await startTask();
			const result = await executeTask(task.id);
			expect((await itemRows(task.id))[0]).toMatchObject({
				status: "failed",
				error: expect.stringContaining("对象写入失败：目标写入失败"),
			});
			expect(result).toMatchObject({
				status: "failed",
				total: 1,
				failed: 1,
				progress: 99,
				error: "部分文件同步失败，请查看逐项诊断",
			});
			expect(storage.hasObject(targetConn.id, file.objectKey)).toBe(false);
			expect(await targetPlacements(file.node.id)).toHaveLength(0);
		});

		it("目标放置登记异常记为条目失败", async () => {
			const file = await createSourceFile({
				name: "placement-fail.txt",
				content: "placement-fail",
			});
			const task = await startTask();
			const failingDb = new Proxy(db, {
				get(target, prop, receiver) {
					if (prop === "insert") {
						return () => {
							throw new Error("注入的放置故障");
						};
					}
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as Database;
			module = createSyncTaskModule({
				db: failingDb,
				storage,
				queue,
				now: clock.now,
			});
			const result = await executeTask(task.id);
			expect((await itemRows(task.id))[0]).toMatchObject({
				status: "failed",
				error: expect.stringContaining("注入的放置故障"),
			});
			expect(result).toMatchObject({
				status: "failed",
				failed: 1,
				completed: 0,
				error: "部分文件同步失败，请查看逐项诊断",
			});
			expect(storage.hasObject(targetConn.id, file.objectKey)).toBe(true);
			expect(await targetPlacements(file.node.id)).toHaveLength(0);
		});

		it("数据库异常向上抛出，不记为条目失败或任务失败", async () => {
			await createSourceFile({ name: "db-fail.txt", content: "db" });
			let updateCalls = 0;
			const failingDb = new Proxy(db, {
				get(target, prop, receiver) {
					if (prop === "update") {
						return (...args: unknown[]) => {
							updateCalls += 1;
							if (updateCalls > 1) throw new Error("注入的数据库故障");
							return (target.update as (...a: unknown[]) => unknown)(...args);
						};
					}
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as Database;
			module = createSyncTaskModule({
				db: failingDb,
				storage,
				queue,
				now: clock.now,
			});
			const task = await startTask();
			await expect(module.execute(task.id)).rejects.toThrow("注入的数据库故障");
			const row = await taskRow(task.id);
			expect(row.status).toBe("running");
			expect(row.error).toBeNull();
			expect(row.finishedAt).toBeNull();
		});
	});
});
