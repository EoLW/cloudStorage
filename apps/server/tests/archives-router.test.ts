import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { ApiUser, Context } from "@cloudstorage/api/context";
import { archivesRouter } from "@cloudstorage/api/routers/archives";
import {
	type ArchiveTaskRow,
	archiveTasks,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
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
			if (match?.[1]) {
				return match[1].trim().replace(/^["']|["']$/g, "");
			}
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行归档路由测试");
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

describe("archives oRPC router", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let testUserId: string;
	let otherUserId: string;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let tempRootDir: string;
	let rootId: string;
	let clock: ReturnType<typeof createFakeClock>;
	let context: Context;
	const trackedSyncTaskIds = new Set<string>();

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
		testUserId = `usr_arcrouter_${suffix}`;
		otherUserId = `usr_arcrouter_other_${suffix}`;
		const now = new Date();
		await db.insert(user).values([
			{
				id: testUserId,
				name: "Archive Router Admin",
				email: `${testUserId}@example.test`,
				emailVerified: true,
				username: testUserId,
				displayUsername: testUserId,
				role: "founder",
				mustChangePassword: false,
				disabled: false,
				createdAt: now,
				updatedAt: now,
			},
			{
				id: otherUserId,
				name: "Archive Router Other",
				email: `${otherUserId}@example.test`,
				emailVerified: true,
				username: otherUserId,
				displayUsername: otherUserId,
				role: "admin",
				mustChangePassword: false,
				disabled: false,
				createdAt: now,
				updatedAt: now,
			},
		]);

		const existing = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existing[0]) {
			defaultConnection = existing[0];
		} else {
			const id = `conn_arcrouter_${randomUUID().replace(/-/g, "")}`;
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "归档路由测试默认连接",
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
		await db
			.delete(archiveTasks)
			.where(inArray(archiveTasks.userId, [testUserId, otherUserId]));
		await db.delete(user).where(inArray(user.id, [testUserId, otherUserId]));
		if (createdDefaultConnection && defaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		trackedSyncTaskIds.clear();
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-arcrouter-"));
		storage = createMemoryStorageService(tempRootDir);
		queue = createMemoryQueuePort();
		clock = createFakeClock("2026-03-04T05:06:07.000Z");
		rootId = `node_arcrouter_root_${randomUUID().replace(/-/g, "")}`;
		const now = clock.now();
		await db.insert(driveNodes).values({
			id: rootId,
			parentId: null,
			parentKey: "root",
			name: `__archive_router_${rootId}__`,
			nameNormalized: `__archive_router_${rootId}__`,
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
		context = buildContext(testUserId);
	});

	afterEach(async () => {
		await db
			.delete(archiveTasks)
			.where(inArray(archiveTasks.userId, [testUserId, otherUserId]));
		if (trackedSyncTaskIds.size > 0) {
			await db
				.delete(syncTasks)
				.where(inArray(syncTasks.id, [...trackedSyncTaskIds]));
			trackedSyncTaskIds.clear();
		}
		const allIds = await collectSubtreeIds(db, [rootId]);
		await db
			.delete(objectPlacements)
			.where(inArray(objectPlacements.nodeId, allIds));
		await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	function buildContext(userId: string): Context {
		const nowIso = clock.now().toISOString();
		const apiUser: ApiUser = {
			id: userId,
			name: "Archive Router Admin",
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

	async function insertNode(
		input: {
			parentId?: string | null;
			name?: string;
			type?: "file" | "folder";
			deletedAt?: Date | null;
		} = {},
	) {
		const id = `node_arcr_${randomUUID().replace(/-/g, "")}`;
		const name = input.name ?? `item-${randomUUID().slice(0, 8)}.txt`;
		const parentId = input.parentId === undefined ? rootId : input.parentId;
		const now = clock.now();
		const [row] = await db
			.insert(driveNodes)
			.values({
				id,
				parentId,
				parentKey: parentId ?? "root",
				name,
				nameNormalized: name.trim().toLowerCase(),
				type: input.type ?? "file",
				size: 0,
				deletedAt: input.deletedAt ?? null,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!row) throw new Error("创建测试节点失败");
		return row;
	}

	async function insertArchiveTask(
		input: {
			userId?: string;
			type?: string;
			status?: string;
			progress?: number;
			name?: string;
			error?: string | null;
			finishedAt?: Date | null;
			createdAt?: Date;
			updatedAt?: Date;
		} = {},
	): Promise<ArchiveTaskRow> {
		const id = `arc_${randomUUID().replace(/-/g, "")}`;
		const at = clock.now();
		const [row] = await db
			.insert(archiveTasks)
			.values({
				id,
				userId: input.userId ?? testUserId,
				type: input.type ?? "zip",
				status: input.status ?? "queued",
				progress: input.progress ?? 0,
				name: input.name ?? "bundle.zip",
				parentId: rootId,
				error: input.error ?? null,
				finishedAt: input.finishedAt ?? null,
				createdAt: input.createdAt ?? at,
				updatedAt: input.updatedAt ?? at,
			})
			.returning();
		if (!row) throw new Error("创建测试归档任务失败");
		return row;
	}

	async function taskRow(taskId: string): Promise<ArchiveTaskRow> {
		const rows = await db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.id, taskId))
			.limit(1);
		const row = rows[0];
		if (!row) throw new Error("archive task row missing");
		return row;
	}

	async function insertSyncTask(status: string) {
		const id = `sync_arcr_${randomUUID().replace(/-/g, "")}`;
		trackedSyncTaskIds.add(id);
		const at = clock.now();
		await db.insert(syncTasks).values({
			id,
			sourceConnectionId: defaultConnection.id,
			targetConnectionId: defaultConnection.id,
			status,
			total: 0,
			completed: 0,
			failed: 0,
			conflicts: 0,
			progress: 0,
			createdAt: at,
			updatedAt: at,
		});
		return id;
	}

	it("create 返回 { task } 形状并委托模块入队", async () => {
		const file = await insertNode({ name: "a.txt" });

		const result = await call(
			archivesRouter.create,
			{ nodeIds: [file.id] },
			{ context },
		);
		const task = result.task;

		expect(Object.keys(task).toSorted()).toEqual([
			"createdAt",
			"error",
			"id",
			"name",
			"progress",
			"resultNodeId",
			"status",
			"type",
			"updatedAt",
		]);
		expect(task).toMatchObject({
			type: "zip",
			status: "queued",
			progress: 0,
			name: `archive-${clock.now().getTime()}.zip`,
			resultNodeId: null,
			error: null,
			createdAt: clock.now().toISOString(),
			updatedAt: clock.now().toISOString(),
		});
		expect(task.id).toMatch(/^[0-9a-f]{32}$/);
		expect(queue.jobs).toEqual([
			{
				name: "archive.zip",
				payload: { taskId: task.id },
				options: { jobId: `archive_${task.id}` },
			},
		]);
		expect((await taskRow(task.id)).status).toBe("queued");

		const named = await call(
			archivesRouter.create,
			{ nodeIds: [file.id], name: "报告" },
			{ context },
		);
		expect(named.task.name).toBe("报告.zip");
		expect(queue.jobs[1]).toEqual({
			name: "archive.zip",
			payload: { taskId: named.task.id },
			options: { jobId: `archive_${named.task.id}` },
		});
	});

	it("extract 返回 { task } 形状并委托模块入队", async () => {
		const zipFile = await insertNode({ name: "data.zip" });

		const result = await call(
			archivesRouter.extract,
			{ nodeId: zipFile.id },
			{ context },
		);

		expect(result.task).toMatchObject({
			type: "extract",
			status: "queued",
			progress: 0,
			name: "data",
			resultNodeId: null,
			error: null,
		});
		expect(result.task.id).toMatch(/^[0-9a-f]{32}$/);
		expect(queue.jobs).toEqual([
			{
				name: "archive.extract",
				payload: { taskId: result.task.id },
				options: { jobId: `extract_${result.task.id}` },
			},
		]);
		expect((await taskRow(result.task.id)).type).toBe("extract");
	});

	it("cancel 返回 { ok: true }，终态任务映射为 CONFLICT，缺失或他人任务映射为 NOT_FOUND", async () => {
		const queued = await insertArchiveTask({ status: "queued" });
		const cancelled = await call(
			archivesRouter.cancel,
			{ id: queued.id },
			{ context },
		);
		expect(cancelled).toEqual({ ok: true });
		const row = await taskRow(queued.id);
		expect(row).toMatchObject({
			status: "cancelled",
			error: "用户已取消",
		});
		expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());

		const completed = await insertArchiveTask({ status: "completed" });
		await expect(
			call(archivesRouter.cancel, { id: completed.id }, { context }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "任务已结束，不能取消",
		});

		await expect(
			call(
				archivesRouter.cancel,
				{ id: `arc_missing_${randomUUID()}` },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "任务不存在",
		});

		const otherTask = await insertArchiveTask({
			userId: otherUserId,
			status: "queued",
		});
		await expect(
			call(archivesRouter.cancel, { id: otherTask.id }, { context }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "任务不存在",
		});
	});

	it("retry 返回 { task } 并委托模块入队；非失败或已取消任务映射为 CONFLICT", async () => {
		const failed = await insertArchiveTask({
			status: "failed",
			progress: 45,
			error: "旧失败原因",
			finishedAt: clock.now(),
		});

		const result = await call(
			archivesRouter.retry,
			{ id: failed.id },
			{ context },
		);
		expect(result.task).toMatchObject({
			id: failed.id,
			status: "queued",
			progress: 0,
			error: null,
		});
		expect(queue.jobs).toEqual([
			{
				name: "archive.zip",
				payload: { taskId: failed.id },
				options: {
					jobId: `zip_${failed.id}_${clock.now().getTime()}`,
				},
			},
		]);

		const completed = await insertArchiveTask({ status: "completed" });
		await expect(
			call(archivesRouter.retry, { id: completed.id }, { context }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "只有失败或已取消的任务可以重试",
		});

		await expect(
			call(
				archivesRouter.retry,
				{ id: `arc_missing_${randomUUID()}` },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "任务不存在",
		});
	});

	it("错误码映射：invalid_name→BAD_REQUEST，node_not_found/invalid_source→NOT_FOUND", async () => {
		const file = await insertNode({ name: "note.txt" });
		const zipFile = await insertNode({ name: "data.zip" });

		await expect(
			call(
				archivesRouter.create,
				{ nodeIds: [file.id], name: "bad/name" },
				{ context },
			),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "名称不能包含斜杠或空字符",
		});
		await expect(
			call(
				archivesRouter.create,
				{ nodeIds: [`missing_${randomUUID()}`] },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "文件或文件夹不存在",
		});
		await expect(
			call(
				archivesRouter.extract,
				{ nodeId: `missing_${randomUUID()}` },
				{ context },
			),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "文件或文件夹不存在",
		});
		await expect(
			call(archivesRouter.extract, { nodeId: file.id }, { context }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "只能解压 ZIP 文件",
		});
		// 确认没有绕过模块的错误：非法请求不产生任务与队列消息。
		expect(queue.jobs).toHaveLength(0);
		expect(
			(
				await db
					.select()
					.from(archiveTasks)
					.where(inArray(archiveTasks.userId, [testUserId, otherUserId]))
			).length,
		).toBe(0);
		expect(zipFile.type).toBe("file");
	});

	it("错误码映射：read_only→FORBIDDEN（创建 ZIP 与解压）", async () => {
		const file = await insertNode({ name: "a.txt" });
		const zipFile = await insertNode({ name: "data.zip" });
		await insertSyncTask("running");

		await expect(
			call(archivesRouter.create, { nodeIds: [file.id] }, { context }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "文件空间正在同步，暂时处于只读状态",
		});
		await expect(
			call(archivesRouter.extract, { nodeId: zipFile.id }, { context }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "文件空间正在同步，暂时处于只读状态",
		});
		expect(queue.jobs).toHaveLength(0);
	});

	it("错误码映射：queue_unavailable→INTERNAL_SERVER_ERROR（创建与重试）", async () => {
		const file = await insertNode({ name: "a.txt" });

		queue.failNext();
		await expect(
			call(
				archivesRouter.create,
				{ nodeIds: [file.id], name: "queue-fail.zip" },
				{ context },
			),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "后台任务队列不可用，请检查 Redis 配置",
		});
		const created = (
			await db
				.select()
				.from(archiveTasks)
				.where(eq(archiveTasks.userId, testUserId))
		)[0];
		expect(created).toMatchObject({
			name: "queue-fail.zip",
			status: "failed",
			error: "后台任务队列不可用",
		});
		expect(created?.finishedAt?.toISOString()).toBe(clock.now().toISOString());

		const failed = await insertArchiveTask({ status: "failed" });
		queue.failNext();
		await expect(
			call(archivesRouter.retry, { id: failed.id }, { context }),
		).rejects.toMatchObject({
			code: "INTERNAL_SERVER_ERROR",
			message: "后台任务队列不可用，请检查 Redis 配置",
		});
		const retried = await taskRow(failed.id);
		expect(retried).toMatchObject({
			status: "failed",
			error: "后台任务队列不可用",
		});
		expect(queue.jobs).toHaveLength(0);
	});

	it("list 只返回当前用户任务并按创建时间序列化", async () => {
		const PAST = new Date("2026-01-01T00:00:00.000Z");
		const oldTask = await insertArchiveTask({
			name: "old.zip",
			status: "failed",
			progress: 40,
			error: "旧失败原因",
			createdAt: PAST,
			updatedAt: PAST,
			finishedAt: PAST,
		});
		const newTask = await insertArchiveTask({
			name: "new.zip",
			status: "completed",
			progress: 100,
			createdAt: clock.now(),
			updatedAt: clock.now(),
			finishedAt: clock.now(),
		});
		await insertArchiveTask({
			userId: otherUserId,
			name: "other.zip",
			status: "queued",
		});

		const result = await call(archivesRouter.list, undefined, { context });

		expect(result.items.map((item) => item.name)).toEqual([
			"old.zip",
			"new.zip",
		]);
		expect(result.items[0]).toEqual({
			id: oldTask.id,
			type: "zip",
			status: "failed",
			progress: 40,
			name: "old.zip",
			resultNodeId: null,
			error: "旧失败原因",
			createdAt: PAST.toISOString(),
			updatedAt: PAST.toISOString(),
		});
		expect(result.items[1]).toMatchObject({
			id: newTask.id,
			type: "zip",
			status: "completed",
			progress: 100,
			name: "new.zip",
			error: null,
			resultNodeId: null,
		});
		expect(Object.keys(result.items[0] ?? {}).toSorted()).toEqual([
			"createdAt",
			"error",
			"id",
			"name",
			"progress",
			"resultNodeId",
			"status",
			"type",
			"updatedAt",
		]);
	});
});
