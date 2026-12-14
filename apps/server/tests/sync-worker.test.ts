import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createSyncTaskModule } from "@cloudstorage/api/sync";
import {
	and,
	createDb,
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	type SyncTaskRow,
	storageConnections,
	syncItems,
	syncTasks,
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

import type { Services } from "../src/services";
import { handleWorkerJob } from "../src/worker";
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
	throw new Error("未配置 DATABASE_URL，无法运行同步 Worker 适配器测试");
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
	const id = `conn_syncworker_${randomUUID().replace(/-/g, "")}`;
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

describe("sync worker adapter", () => {
	let db: Database;
	let sourceConn: StorageConnectionRow;
	let targetConn: StorageConnectionRow;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let deps: Services;
	let rootId: string;
	const trackedTaskIds = new Set<string>();

	function buildServices(database: Database = db): Services {
		return {
			env: {
				DATABASE_URL: "",
				REDIS_URL: "",
				CORS_ORIGIN: "*",
				COOKIE_SECURE: "auto",
				BETTER_AUTH_SECRET: "test-secret-key-for-sync-worker",
				STORAGE_ENCRYPTION_KEY: "test-encryption-key-for-sync-worker",
				STORAGE_ROOT: storage.rootDir,
				NODE_ENV: "test",
				PORT: "3000",
				WEB_PORT: "3001",
				API_URL: "",
				API_INTERNAL_URL: "http://127.0.0.1:3000",
			},
			db: database,
			auth: {} as Services["auth"],
			storage,
			queue,
			mailer: {
				async send() {},
				async verify() {
					return { ok: true, message: "ok" };
				},
			} as unknown as Services["mailer"],
			redis: null,
			redisClient: null as unknown as Services["redisClient"],
			queueConnection: null as unknown as Services["queueConnection"],
			async close() {},
		};
	}

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		sourceConn = await insertConnection(db, "同步 Worker 测试源连接");
		targetConn = await insertConnection(db, "同步 Worker 测试目标连接");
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
		deps = buildServices();
		rootId = `node_syncworker_root_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id: rootId,
			parentId: null,
			parentKey: "root",
			name: `__sync_worker_${rootId}__`,
			nameNormalized: `__sync_worker_${rootId}__`,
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

	async function createSourceFile(input: {
		name: string;
		content: string;
		putObject?: boolean;
	}): Promise<{
		node: DriveNodeRow;
		objectKey: string;
		content: string;
	}> {
		const buffer = Buffer.from(input.content, "utf8");
		const now = new Date();
		const nodeId = `node_syncworker_${randomUUID().replace(/-/g, "")}`;
		const [node] = await db
			.insert(driveNodes)
			.values({
				id: nodeId,
				parentId: rootId,
				parentKey: rootId,
				name: input.name,
				nameNormalized: input.name.trim().toLowerCase(),
				type: "file",
				size: buffer.length,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!node) throw new Error("创建测试节点失败");
		const objectKey = `sync-worker-src-${randomUUID().replace(/-/g, "")}`;
		if (input.putObject !== false) {
			await storage.adapterFor(sourceConn).putObject(objectKey, buffer, {
				contentLength: buffer.length,
			});
		}
		await db.insert(objectPlacements).values({
			id: `plc_syncworker_${randomUUID().replace(/-/g, "")}`,
			nodeId: node.id,
			connectionId: sourceConn.id,
			objectKey,
			size: buffer.length,
			checksum: sha256(buffer),
			status: "active",
			createdAt: now,
			updatedAt: now,
		});
		return { node, objectKey, content: input.content };
	}

	async function startTask(): Promise<SyncTaskRow> {
		const module = createSyncTaskModule({
			db,
			storage,
			queue,
			now: () => new Date(),
		});
		const task = await module.start({
			sourceConnectionId: sourceConn.id,
			targetConnectionId: targetConn.id,
		});
		trackedTaskIds.add(task.id);
		return task;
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

	async function itemRows(taskId: string) {
		return db
			.select()
			.from(syncItems)
			.where(eq(syncItems.taskId, taskId))
			.orderBy(syncItems.createdAt, syncItems.id);
	}

	it("handleWorkerJob sync.run 经同步模块执行整任务：目标写入并 completed", async () => {
		const file = await createSourceFile({
			name: "worker-sync.txt",
			content: "worker-sync",
		});
		const task = await startTask();
		await expect(
			handleWorkerJob(deps, { name: "sync.run", data: { taskId: task.id } }),
		).resolves.toBeUndefined();

		const row = await taskRow(task.id);
		expect(row).toMatchObject({
			status: "completed",
			total: 1,
			completed: 1,
			failed: 0,
			conflicts: 0,
			progress: 100,
			error: null,
		});
		expect(row.finishedAt).toBeTruthy();
		const items = await itemRows(task.id);
		expect(items[0]).toMatchObject({ status: "copied", error: null });
		expect(
			storage.readObject(targetConn.id, file.objectKey)?.toString("utf8"),
		).toBe("worker-sync");
		const placements = await db
			.select()
			.from(objectPlacements)
			.where(
				and(
					eq(objectPlacements.nodeId, file.node.id),
					eq(objectPlacements.connectionId, targetConn.id),
					eq(objectPlacements.status, "active"),
				),
			);
		expect(placements).toHaveLength(1);
	});

	it("sync.run 业务失败不抛错：源对象缺失记为条目失败、任务 failed", async () => {
		await createSourceFile({
			name: "worker-missing.txt",
			content: "missing",
			putObject: false,
		});
		const task = await startTask();
		await expect(
			handleWorkerJob(deps, { name: "sync.run", data: { taskId: task.id } }),
		).resolves.toBeUndefined();

		const row = await taskRow(task.id);
		expect(row).toMatchObject({
			status: "failed",
			total: 1,
			completed: 0,
			failed: 1,
			conflicts: 0,
			error: "部分文件同步失败，请查看逐项诊断",
		});
		expect(row.finishedAt).toBeTruthy();
		const items = await itemRows(task.id);
		expect(items[0]?.status).toBe("failed");
		expect(items[0]?.error).toContain("对象读取失败");
	});

	it("sync.run 对 paused/failed 任务原样返回，不执行也不覆盖状态", async () => {
		const file = await createSourceFile({
			name: "worker-paused.txt",
			content: "worker-paused",
		});
		const paused = await startTask();
		await db
			.update(syncTasks)
			.set({ status: "paused", updatedAt: new Date() })
			.where(eq(syncTasks.id, paused.id));

		await expect(
			handleWorkerJob(deps, { name: "sync.run", data: { taskId: paused.id } }),
		).resolves.toBeUndefined();
		const pausedRow = await taskRow(paused.id);
		expect(pausedRow).toMatchObject({
			status: "paused",
			completed: 0,
			progress: 0,
			error: null,
			finishedAt: null,
		});
		expect(storage.hasObject(targetConn.id, file.objectKey)).toBe(false);
		expect((await itemRows(paused.id))[0]?.status).toBe("pending");

		const failed = await startTask();
		await db
			.update(syncTasks)
			.set({
				status: "failed",
				error: "旧失败原因",
				finishedAt: new Date(),
			})
			.where(eq(syncTasks.id, failed.id));
		await expect(
			handleWorkerJob(deps, { name: "sync.run", data: { taskId: failed.id } }),
		).resolves.toBeUndefined();
		const failedRow = await taskRow(failed.id);
		expect(failedRow).toMatchObject({
			status: "failed",
			error: "旧失败原因",
		});
		expect(storage.hasObject(targetConn.id, file.objectKey)).toBe(false);
	});

	it("sync.run 基础设施异常向上冒泡且任务不写成 failed", async () => {
		await createSourceFile({
			name: "worker-infra.txt",
			content: "worker-infra",
		});
		const task = await startTask();
		const failingDb = new Proxy(db, {
			get(target, prop, receiver) {
				if (prop === "update") {
					return () => {
						throw new Error("注入的数据库故障");
					};
				}
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as Database;
		const failingDeps = buildServices(failingDb);
		await expect(
			handleWorkerJob(failingDeps, {
				name: "sync.run",
				data: { taskId: task.id },
			}),
		).rejects.toThrow("注入的数据库故障");
		const row = await taskRow(task.id);
		expect(row.status).toBe("queued");
		expect(row.error).toBeNull();
		expect(row.finishedAt).toBeNull();
	});
});
