import { createHash, randomUUID } from "node:crypto";

import type { ApiUser, Context } from "@cloudstorage/api/context";
import { storageRouter } from "@cloudstorage/api/routers/storage";
import {
	and,
	auditLogs,
	createDb,
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	or,
	type StorageConnectionRow,
	type SyncTaskRow,
	sql,
	storageConnections,
	syncItems,
	syncTasks,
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

import { requireTestDatabaseUrl } from "../../../tests/setup/test-database-url";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

type SyncItemRow = typeof syncItems.$inferSelect;

const SYNC_TASK_KEYS = [
	"completed",
	"conflicts",
	"createdAt",
	"error",
	"failed",
	"id",
	"progress",
	"sourceConnectionId",
	"status",
	"targetConnectionId",
	"total",
	"updatedAt",
];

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

async function insertConnection(
	db: Database,
	name: string,
): Promise<StorageConnectionRow> {
	const id = `conn_syncrouter_${randomUUID().replace(/-/g, "")}`;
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

describe("storage sync oRPC router", () => {
	let db: Database;
	let sourceConn: StorageConnectionRow;
	let targetConn: StorageConnectionRow;
	let originalDefaultId: string;
	let createdDefaultId: string | null = null;
	let testUserId: string;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let clock: ReturnType<typeof createFakeClock>;
	let context: Context;
	let rootId: string;
	const trackedTaskIds = new Set<string>();

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: requireTestDatabaseUrl() });
		testUserId = `usr_syncrouter_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "Sync Router Admin",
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
		sourceConn = await insertConnection(db, "同步路由测试源连接");
		targetConn = await insertConnection(db, "同步路由测试目标连接");
		const existing = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existing[0]) {
			originalDefaultId = existing[0].id;
		} else {
			const fallback = await insertConnection(db, "同步路由测试默认连接");
			await db
				.update(storageConnections)
				.set({ isDefault: true })
				.where(eq(storageConnections.id, fallback.id));
			originalDefaultId = fallback.id;
			createdDefaultId = fallback.id;
		}
	});

	afterAll(async () => {
		if (!db) return;
		const idsToDelete = [sourceConn.id, targetConn.id];
		if (createdDefaultId) idsToDelete.push(createdDefaultId);
		await db
			.delete(storageConnections)
			.where(inArray(storageConnections.id, idsToDelete));
		await db.delete(user).where(eq(user.id, testUserId));
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		trackedTaskIds.clear();
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		clock = createFakeClock("2026-06-07T08:09:10.000Z");
		rootId = `node_syncrouter_root_${randomUUID().replace(/-/g, "")}`;
		const now = clock.now();
		await db.insert(driveNodes).values({
			id: rootId,
			parentId: null,
			parentKey: "root",
			name: `__sync_router_${rootId}__`,
			nameNormalized: `__sync_router_${rootId}__`,
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
		context = buildContext(testUserId);
	});

	afterEach(async () => {
		const connectionIds = [sourceConn.id, targetConn.id];
		await db
			.delete(syncTasks)
			.where(
				or(
					inArray(syncTasks.sourceConnectionId, connectionIds),
					inArray(syncTasks.targetConnectionId, connectionIds),
					inArray(syncTasks.id, [...trackedTaskIds]),
				),
			);
		const allIds = await collectSubtreeIds(db, [rootId]);
		await db
			.delete(objectPlacements)
			.where(inArray(objectPlacements.nodeId, allIds));
		await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
		await db.delete(auditLogs).where(eq(auditLogs.actorId, testUserId));
		if (!(await connectionRow(originalDefaultId)).isDefault) {
			await restoreDefault(originalDefaultId);
		}
	});

	function buildContext(userId: string): Context {
		const nowIso = clock.now().toISOString();
		const apiUser: ApiUser = {
			id: userId,
			name: "Sync Router Admin",
			email: `${userId}@example.test`,
			emailVerified: true,
			username: userId,
			displayUsername: userId,
			role: "founder",
			mustChangePassword: false,
			disabled: false,
			createdAt: nowIso,
			updatedAt: nowIso,
		};
		return {
			db,
			auth: {} as Context["auth"],
			session: {
				user: {
					id: apiUser.id,
					name: apiUser.name,
					email: apiUser.email,
				},
			} as unknown as NonNullable<Context["session"]>,
			user: apiUser,
			requestHeaders: new Headers(),
			setCookie: () => undefined,
			ip: "127.0.0.1",
			requestId: `req_${randomUUID().slice(0, 8)}`,
			env: {
				BETTER_AUTH_SECRET: "test-secret",
				STORAGE_ENCRYPTION_KEY: "test-encryption-key",
				NODE_ENV: "test",
			},
			storage,
			queue,
			mailer: {
				send: async () => undefined,
				verify: async () => ({ ok: true, message: "ok" }),
			},
			redis: null,
			now: clock.now,
		};
	}

	async function restoreDefault(id: string): Promise<void> {
		await db.transaction(async (tx) => {
			await tx
				.update(storageConnections)
				.set({ isDefault: false })
				.where(eq(storageConnections.isDefault, true));
			await tx
				.update(storageConnections)
				.set({ isDefault: true })
				.where(eq(storageConnections.id, id));
		});
	}

	async function setDefaultRow(id: string): Promise<void> {
		await restoreDefault(id);
	}

	async function insertNode(input: {
		name: string;
		type?: "file" | "folder";
		size?: number;
	}): Promise<DriveNodeRow> {
		const id = `node_syncrouter_${randomUUID().replace(/-/g, "")}`;
		const now = clock.now();
		const [row] = await db
			.insert(driveNodes)
			.values({
				id,
				parentId: rootId,
				parentKey: rootId,
				name: input.name,
				nameNormalized: input.name.trim().toLowerCase(),
				type: input.type ?? "file",
				size: input.size ?? 0,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!row) throw new Error("创建测试节点失败");
		return row;
	}

	async function createSourceFile(input: {
		name: string;
		content: string;
	}): Promise<{ node: DriveNodeRow; objectKey: string }> {
		const buffer = Buffer.from(input.content, "utf8");
		const node = await insertNode({
			name: input.name,
			type: "file",
			size: buffer.length,
		});
		const objectKey = `sync-router-src-${randomUUID().replace(/-/g, "")}`;
		await storage.adapterFor(sourceConn).putObject(objectKey, buffer, {
			contentLength: buffer.length,
		});
		await db.insert(objectPlacements).values({
			id: `plc_syncrouter_${randomUUID().replace(/-/g, "")}`,
			nodeId: node.id,
			connectionId: sourceConn.id,
			objectKey,
			size: buffer.length,
			checksum: sha256(buffer),
			status: "active",
			createdAt: clock.now(),
			updatedAt: clock.now(),
		});
		return { node, objectKey };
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
				createdAt: at,
				updatedAt: at,
				finishedAt: input.finishedAt ?? null,
			})
			.returning();
		if (!row) throw new Error("创建测试同步任务失败");
		return row;
	}

	async function insertItem(
		taskId: string,
		input: { status: string; name?: string; error?: string | null },
	): Promise<string> {
		const id = `synci_${randomUUID().replace(/-/g, "")}`;
		const at = clock.now();
		await db.insert(syncItems).values({
			id,
			taskId,
			nodeId: `node_syncrouter_${randomUUID().replace(/-/g, "")}`,
			name: input.name ?? `item-${randomUUID().slice(0, 8)}.txt`,
			objectKey: `sync-router-src-${randomUUID().replace(/-/g, "")}`,
			checksum: null,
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

	async function connectionRow(id: string): Promise<StorageConnectionRow> {
		const rows = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.id, id))
			.limit(1);
		const row = rows[0];
		if (!row) throw new Error("storage connection row missing");
		return row;
	}

	async function auditRows() {
		return db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.actorId, testUserId))
			.orderBy(auditLogs.createdAt);
	}

	it("sync.start 返回 { task } 响应形状、写审计、入队 sync.run 并创建 pending 条目", async () => {
		const alpha = await createSourceFile({
			name: "alpha.txt",
			content: "alpha",
		});
		const beta = await createSourceFile({ name: "beta.txt", content: "beta" });

		const result = await call(
			storageRouter.sync.start,
			{
				sourceConnectionId: sourceConn.id,
				targetConnectionId: targetConn.id,
			},
			{ context },
		);
		trackedTaskIds.add(result.task.id);

		expect(Object.keys(result)).toEqual(["task"]);
		expect(Object.keys(result.task).toSorted()).toEqual(
			SYNC_TASK_KEYS.toSorted(),
		);
		expect(result.task.id).toMatch(/^sync_[0-9a-f]{32}$/);
		expect(result.task).toMatchObject({
			sourceConnectionId: sourceConn.id,
			targetConnectionId: targetConn.id,
			status: "queued",
			total: 2,
			completed: 0,
			failed: 0,
			conflicts: 0,
			progress: 0,
			error: null,
			createdAt: clock.now().toISOString(),
			updatedAt: clock.now().toISOString(),
		});
		expect(queue.jobs).toEqual([
			{
				name: "sync.run",
				payload: { taskId: result.task.id },
				options: { jobId: `sync_${result.task.id}` },
			},
		]);
		const row = await taskRow(result.task.id);
		expect(row.createdById).toBe(testUserId);
		expect(row.total).toBe(2);
		const items = await itemRows(result.task.id);
		expect(items).toHaveLength(2);
		expect(items.map((item) => item.nodeId).toSorted()).toEqual(
			[alpha.node.id, beta.node.id].toSorted(),
		);
		expect(
			items.every((item) => item.status === "pending" && item.error === null),
		).toBe(true);
		const audits = await auditRows();
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({
			action: "sync.start",
			resourceType: "sync_task",
			resourceId: result.task.id,
			actorId: testUserId,
			metadata: {
				sourceConnectionId: sourceConn.id,
				targetConnectionId: targetConn.id,
			},
		});
	});

	it("sync.start 错误映射：invalid_connection→BAD_REQUEST，connection_not_found→NOT_FOUND，queue_unavailable→INTERNAL_SERVER_ERROR", async () => {
		await expect(
			call(
				storageRouter.sync.start,
				{
					sourceConnectionId: sourceConn.id,
					targetConnectionId: sourceConn.id,
				},
				{ context },
			),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "源连接和目标连接不能相同",
		});
		const missing = `conn_missing_${randomUUID()}`;
		await expect(
			call(
				storageRouter.sync.start,
				{ sourceConnectionId: missing, targetConnectionId: targetConn.id },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "源连接不存在",
		});
		await expect(
			call(
				storageRouter.sync.start,
				{ sourceConnectionId: sourceConn.id, targetConnectionId: missing },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "目标连接不存在",
		});
		expect(
			await db
				.select()
				.from(syncTasks)
				.where(
					inArray(syncTasks.sourceConnectionId, [sourceConn.id, targetConn.id]),
				),
		).toHaveLength(0);
		expect(queue.jobs).toHaveLength(0);

		await createSourceFile({ name: "queue-fail.txt", content: "queue-fail" });
		queue.failNext();
		await expect(
			call(
				storageRouter.sync.start,
				{
					sourceConnectionId: sourceConn.id,
					targetConnectionId: targetConn.id,
				},
				{ context },
			),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "后台任务队列不可用，请检查 Redis 配置",
		});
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
		});
		expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
		expect(queue.jobs).toHaveLength(0);
		expect(await auditRows()).toHaveLength(0);
	});

	it("sync.pause/resume/cancel 返回 { task } 并映射状态与终态错误", async () => {
		const queued = await insertTask({ status: "queued", progress: 20 });
		clock.advance(1000);
		const pausedRes = await call(
			storageRouter.sync.pause,
			{ id: queued.id },
			{ context },
		);
		expect(Object.keys(pausedRes)).toEqual(["task"]);
		expect(Object.keys(pausedRes.task).toSorted()).toEqual(
			SYNC_TASK_KEYS.toSorted(),
		);
		expect(pausedRes.task).toMatchObject({
			id: queued.id,
			status: "paused",
			progress: 20,
			error: null,
		});
		expect(pausedRes.task.updatedAt).toBe(clock.now().toISOString());

		const completed = await insertTask({
			status: "completed",
			finishedAt: clock.now(),
		});
		await expect(
			call(storageRouter.sync.pause, { id: completed.id }, { context }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "只有排队或执行中的同步任务可以暂停",
		});
		await expect(
			call(
				storageRouter.sync.pause,
				{ id: `sync_missing_${randomUUID()}` },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "同步任务不存在",
		});

		clock.advance(500);
		const resumedRes = await call(
			storageRouter.sync.resume,
			{ id: queued.id },
			{ context },
		);
		expect(Object.keys(resumedRes)).toEqual(["task"]);
		expect(resumedRes.task).toMatchObject({
			id: queued.id,
			status: "queued",
			error: null,
		});
		expect(queue.jobs).toEqual([
			{
				name: "sync.run",
				payload: { taskId: queued.id },
				options: { jobId: `sync_${queued.id}` },
			},
		]);
		await expect(
			call(storageRouter.sync.resume, { id: queued.id }, { context }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "只有已暂停的同步任务可以恢复",
		});
		await expect(
			call(
				storageRouter.sync.resume,
				{ id: `sync_missing_${randomUUID()}` },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "同步任务不存在",
		});

		clock.advance(500);
		const pausedAgain = await call(
			storageRouter.sync.pause,
			{ id: queued.id },
			{ context },
		);
		expect(pausedAgain.task.status).toBe("paused");
		clock.advance(500);
		const cancelTs = clock.now();
		const cancelledRes = await call(
			storageRouter.sync.cancel,
			{ id: queued.id },
			{ context },
		);
		expect(Object.keys(cancelledRes)).toEqual(["task"]);
		expect(cancelledRes.task).toMatchObject({
			id: queued.id,
			status: "cancelled",
			error: null,
		});
		const cancelledRow = await taskRow(queued.id);
		expect(cancelledRow.finishedAt?.toISOString()).toBe(cancelTs.toISOString());
		await expect(
			call(storageRouter.sync.cancel, { id: queued.id }, { context }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "任务已结束，不能取消",
		});
		await expect(
			call(storageRouter.sync.cancel, { id: completed.id }, { context }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "任务已结束，不能取消",
		});
		await expect(
			call(
				storageRouter.sync.cancel,
				{ id: `sync_missing_${randomUUID()}` },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "同步任务不存在",
		});
	});

	it("sync.retryFailed 返回 { task }，只重置 failed 条目并重算计数/进度，并以 sync_<taskId> 入队", async () => {
		const failed = await insertTask({
			status: "failed",
			total: 3,
			completed: 5,
			failed: 5,
			conflicts: 5,
			progress: 10,
			error: "部分文件同步失败，请查看逐项诊断",
			finishedAt: clock.now(),
		});
		await insertItem(failed.id, { status: "copied", name: "copied-1" });
		await insertItem(failed.id, {
			status: "conflict",
			name: "conflict-1",
			error: "目标对象校验和不一致，未自动覆盖",
		});
		await insertItem(failed.id, {
			status: "failed",
			name: "failed-1",
			error: "旧错误",
		});
		clock.advance(2000);
		const result = await call(
			storageRouter.sync.retryFailed,
			{ id: failed.id },
			{ context },
		);
		expect(Object.keys(result)).toEqual(["task"]);
		expect(Object.keys(result.task).toSorted()).toEqual(
			SYNC_TASK_KEYS.toSorted(),
		);
		expect(result.task).toMatchObject({
			id: failed.id,
			status: "queued",
			total: 3,
			completed: 1,
			failed: 0,
			conflicts: 1,
			progress: 66,
			error: null,
		});
		expect(queue.jobs).toEqual([
			{
				name: "sync.run",
				payload: { taskId: failed.id },
				options: { jobId: `sync_${failed.id}` },
			},
		]);
		const items = await itemRows(failed.id);
		expect(items.find((item) => item.name === "failed-1")).toMatchObject({
			status: "pending",
			error: null,
		});
		expect(items.find((item) => item.name === "copied-1")?.status).toBe(
			"copied",
		);
		expect(items.find((item) => item.name === "conflict-1")?.status).toBe(
			"conflict",
		);
		const row = await taskRow(failed.id);
		expect(row.finishedAt).toBeNull();
		expect(row.error).toBeNull();
		expect(row.updatedAt.toISOString()).toBe(clock.now().toISOString());

		const completed = await insertTask({ status: "completed" });
		await expect(
			call(storageRouter.sync.retryFailed, { id: completed.id }, { context }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "只有失败的同步任务可以重试失败项",
		});
		await expect(
			call(
				storageRouter.sync.retryFailed,
				{ id: `sync_missing_${randomUUID()}` },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "同步任务不存在",
		});
	});

	it("sync.resume/retryFailed 入队失败映射 INTERNAL_SERVER_ERROR 并把任务记为失败", async () => {
		const paused = await insertTask({ status: "paused" });
		queue.failNext();
		await expect(
			call(storageRouter.sync.resume, { id: paused.id }, { context }),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "后台任务队列不可用，请检查 Redis 配置",
		});
		const pausedRow = await taskRow(paused.id);
		expect(pausedRow).toMatchObject({
			status: "failed",
			error: "后台任务队列不可用，请检查 Redis",
		});
		expect(pausedRow.finishedAt?.toISOString()).toBe(clock.now().toISOString());

		const failed = await insertTask({
			status: "failed",
			total: 1,
			failed: 1,
			progress: 99,
			error: "部分文件同步失败，请查看逐项诊断",
			finishedAt: clock.now(),
		});
		await insertItem(failed.id, { status: "failed", error: "旧错误" });
		queue.failNext();
		await expect(
			call(storageRouter.sync.retryFailed, { id: failed.id }, { context }),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "后台任务队列不可用，请检查 Redis 配置",
		});
		const failedRow = await taskRow(failed.id);
		expect(failedRow).toMatchObject({
			status: "failed",
			error: "后台任务队列不可用，请检查 Redis",
			failed: 0,
			progress: 0,
		});
		expect(failedRow.finishedAt?.toISOString()).toBe(clock.now().toISOString());
		expect((await itemRows(failed.id))[0]?.status).toBe("pending");
		expect(queue.jobs).toHaveLength(0);
	});

	it("sync.list/get/status 读取面与只读窗口保持原位", async () => {
		const history = await insertTask({
			status: "completed",
			sourceConnectionId: originalDefaultId,
			finishedAt: clock.now(),
		});
		clock.advance(1000);
		const file = await createSourceFile({
			name: "listed.txt",
			content: "listed",
		});
		const startRes = await call(
			storageRouter.sync.start,
			{
				sourceConnectionId: sourceConn.id,
				targetConnectionId: targetConn.id,
			},
			{ context },
		);
		const taskId = startRes.task.id;
		trackedTaskIds.add(taskId);

		const list = await call(storageRouter.sync.list, undefined, { context });
		const listed = list.items.find((item) => item.id === taskId);
		expect(listed).toEqual(startRes.task);
		expect(Object.keys(listed ?? {}).toSorted()).toEqual(
			SYNC_TASK_KEYS.toSorted(),
		);

		const detail = await call(
			storageRouter.sync.get,
			{ id: taskId },
			{ context },
		);
		expect(detail.task).toEqual(startRes.task);
		expect(detail.items).toEqual([
			{
				nodeId: file.node.id,
				name: "listed.txt",
				status: "pending",
				error: null,
			},
		]);
		await expect(
			call(
				storageRouter.sync.get,
				{ id: `sync_missing_${randomUUID()}` },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "同步任务不存在",
		});

		// status 只读最早 20 条任务，且任意活跃任务都会使整个文件空间只读。
		await db.transaction(async (tx) => {
			await tx.execute(sql`set local search_path to pg_temp, public`);
			await tx.execute(
				sql`select set_config('test.sync_source', ${sourceConn.id}, true)`,
			);
			await tx.execute(sql`
				create temp view sync_tasks as
				select * from public.sync_tasks
				where source_connection_id = current_setting('test.sync_source')
				with check option
			`);
			const scoped = { context: { ...context, db: tx as unknown as Database } };
			const status = await call(storageRouter.status, undefined, scoped);
			expect(status.readOnly).toBe(true);
			expect(status.syncTask).toEqual(startRes.task);
			await call(storageRouter.sync.cancel, { id: taskId }, scoped);
			const after = await call(storageRouter.status, undefined, scoped);
			expect(after.readOnly).toBe(false);
			expect(after.syncTask).toBeNull();
			await tx.execute(sql`drop view pg_temp.sync_tasks`);
		});
		expect(await taskRow(history.id)).toEqual(history);
	});

	it("storage.setDefault(sync: true) 走同步模块 start（createdById=context.user.id），保留切默认事务、审计顺序与 { connection, syncTask } 响应", async () => {
		await createSourceFile({
			name: "default-sync.txt",
			content: "default-sync",
		});
		await setDefaultRow(sourceConn.id);
		clock.advance(1000);

		const result = await call(
			storageRouter.setDefault,
			{ id: targetConn.id, sync: true },
			{ context },
		);
		expect(Object.keys(result).toSorted()).toEqual(["connection", "syncTask"]);
		expect(result.connection).toMatchObject({
			id: targetConn.id,
			isDefault: true,
		});
		expect(result.syncTask).toBeDefined();
		const syncTask = result.syncTask;
		if (!syncTask) throw new Error("setDefault 未返回同步任务");
		trackedTaskIds.add(syncTask.id);
		expect(Object.keys(syncTask).toSorted()).toEqual(SYNC_TASK_KEYS.toSorted());
		expect(syncTask).toMatchObject({
			sourceConnectionId: sourceConn.id,
			targetConnectionId: targetConn.id,
			status: "queued",
			total: 1,
			error: null,
			createdAt: clock.now().toISOString(),
			updatedAt: clock.now().toISOString(),
		});

		// 切默认连接事务已提交
		expect((await connectionRow(sourceConn.id)).isDefault).toBe(false);
		expect((await connectionRow(targetConn.id)).isDefault).toBe(true);

		// 任务 createdById 为当前用户，入队与审计顺序正确
		const row = await taskRow(syncTask.id);
		expect(row.createdById).toBe(testUserId);
		expect(row.total).toBe(1);
		expect(queue.jobs).toEqual([
			{
				name: "sync.run",
				payload: { taskId: syncTask.id },
				options: { jobId: `sync_${syncTask.id}` },
			},
		]);
		const audits = await auditRows();
		expect(audits).toHaveLength(1);
		expect(audits[0]).toMatchObject({
			action: "storage.set_default",
			resourceType: "storage_connection",
			resourceId: targetConn.id,
			actorId: testUserId,
			metadata: { previous: sourceConn.id, sync: true },
		});

		// 目标已是默认：直接返回且不创建第二次同步任务/审计
		const again = await call(
			storageRouter.setDefault,
			{ id: targetConn.id, sync: true },
			{ context },
		);
		expect(again.connection).toMatchObject({
			id: targetConn.id,
			isDefault: true,
		});
		expect(again.syncTask).toBeUndefined();
		expect(queue.jobs).toHaveLength(1);
		expect(await auditRows()).toHaveLength(1);
	});

	it("storage.setDefault(sync: false) 不创建同步任务；sync 分支入队失败映射 INTERNAL_SERVER_ERROR 且不写审计", async () => {
		await setDefaultRow(sourceConn.id);
		clock.advance(1000);
		const noSync = await call(
			storageRouter.setDefault,
			{ id: targetConn.id, sync: false },
			{ context },
		);
		expect(Object.keys(noSync).toSorted()).toEqual(["connection", "syncTask"]);
		expect(noSync.connection).toMatchObject({
			id: targetConn.id,
			isDefault: true,
		});
		expect(noSync.syncTask).toBeUndefined();
		expect(queue.jobs).toHaveLength(0);
		expect(
			await db
				.select()
				.from(syncTasks)
				.where(
					and(
						eq(syncTasks.sourceConnectionId, sourceConn.id),
						eq(syncTasks.targetConnectionId, targetConn.id),
					),
				),
		).toHaveLength(0);
		const auditsAfterNoSync = await auditRows();
		expect(auditsAfterNoSync).toHaveLength(1);
		expect(auditsAfterNoSync[0]).toMatchObject({
			action: "storage.set_default",
			resourceId: targetConn.id,
			metadata: { previous: sourceConn.id, sync: false },
		});

		await setDefaultRow(sourceConn.id);
		await db.delete(auditLogs).where(eq(auditLogs.actorId, testUserId));
		await createSourceFile({
			name: "queue-fail-default.txt",
			content: "queue-fail",
		});
		queue.failNext();
		await expect(
			call(
				storageRouter.setDefault,
				{ id: targetConn.id, sync: true },
				{ context },
			),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "后台任务队列不可用，请检查 Redis 配置",
		});
		// 切默认事务已提交，同步任务记为 failed，审计未写入
		expect((await connectionRow(targetConn.id)).isDefault).toBe(true);
		expect((await connectionRow(sourceConn.id)).isDefault).toBe(false);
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
		});
		expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
		expect(await auditRows()).toHaveLength(0);
	});
});
