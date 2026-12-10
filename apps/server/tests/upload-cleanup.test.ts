import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { newId } from "@cloudstorage/api/lib/audit";
import {
	ensureUploadsDir,
	tempUploadPath,
} from "@cloudstorage/api/lib/uploads";
import {
	type CreateUploadResult,
	createUploadTaskModule,
	UPLOAD_LEASE_TTL_MS,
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
			if (match?.[1]) {
				return match[1].trim().replace(/^["']|["']$/g, "");
			}
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行上传清理测试");
}

const DAY_MS = 24 * 60 * 60 * 1000;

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

describe("upload cleanup", () => {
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

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		testUserId = `usr_uplcleanup_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "Upload Cleanup Admin",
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
			const id = `conn_uplcleanup_${randomUUID().replace(/-/g, "")}`;
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "上传清理测试默认连接",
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
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-uplcleanup-"));
		storage = createMemoryStorageService(tempRootDir);
		queue = createMemoryQueuePort();
		clock = createFakeClock("2026-01-02T03:04:05.000Z");
		module = createUploadTaskModule({
			db,
			storage,
			queue,
			now: clock.now,
		});
		trackedTaskIds.clear();

		rootId = `node_uplcleanup_${randomUUID().replace(/-/g, "")}`;
		const name = `__upl_cleanup_${rootId}__`;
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
		await db.delete(driveNodes).where(eq(driveNodes.id, rootId));
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	async function createTask(name = "sample.txt", size = 1024) {
		const result = await module.create({
			userId: testUserId,
			actorName: "Upload Cleanup Admin",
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

	async function updateTask(
		taskId: string,
		patch: Partial<typeof uploadTasks.$inferInsert>,
	) {
		await db.update(uploadTasks).set(patch).where(eq(uploadTasks.id, taskId));
	}

	async function writeTemp(taskId: string, content = "partial-bytes") {
		await ensureUploadsDir(tempRootDir);
		await writeFile(tempUploadPath(tempRootDir, taskId), content);
	}

	async function pathExists(path: string) {
		return stat(path)
			.then((info) => info.isFile())
			.catch(() => false);
	}

	async function tempExists(taskId: string) {
		return pathExists(tempUploadPath(tempRootDir, taskId));
	}

	async function addPart(taskId: string, partNumber = 1, size = 13) {
		await db.insert(uploadParts).values({
			id: newId("part"),
			taskId,
			partNumber,
			offset: 0,
			size,
			checksum: null,
			completedAt: clock.now(),
		});
		// 真实写入分片时进度与账本一起前进，回收按进度判断是否还占着临时分片。
		await updateTask(taskId, { uploadedBytes: size });
	}

	async function partCount(taskId: string) {
		const rows = await db
			.select({ id: uploadParts.id })
			.from(uploadParts)
			.where(eq(uploadParts.taskId, taskId));
		return rows.length;
	}

	it("孤儿扫描删除任务表里没有的陈旧临时分片，跳过 2 小时内新建的文件", async () => {
		const owned = await createTask("owned.txt");
		await writeTemp(owned.id);
		const ownedPath = tempUploadPath(tempRootDir, owned.id);
		const threeHoursAgo = new Date(clock.now().getTime() - 3 * 60 * 60 * 1000);
		await utimes(ownedPath, threeHoursAgo, threeHoursAgo);

		const staleOrphan = tempUploadPath(tempRootDir, "upl_orphan_stale");
		const freshOrphan = tempUploadPath(tempRootDir, "upl_orphan_fresh");
		await writeFile(staleOrphan, "orphan-bytes");
		await writeFile(freshOrphan, "orphan-bytes");
		await utimes(staleOrphan, threeHoursAgo, threeHoursAgo);

		const report = await module.cleanup({ mode: "orphans" });
		expect(report.removedOrphans).toBe(1);
		expect(await pathExists(staleOrphan)).toBe(false);
		expect(await pathExists(freshOrphan)).toBe(true);
		expect(await pathExists(ownedPath)).toBe(true);

		// 重复执行不报错、不重复删。
		const again = await module.cleanup({ mode: "orphans" });
		expect(again.removedOrphans).toBe(0);
	});

	it("启动孤儿扫描不会误删任务表里仍存在的临时分片", async () => {
		const task = await createTask("still-uploading.txt");
		await writeTemp(task.id);
		const taskPath = tempUploadPath(tempRootDir, task.id);
		const threeHoursAgo = new Date(clock.now().getTime() - 3 * 60 * 60 * 1000);
		await utimes(taskPath, threeHoursAgo, threeHoursAgo);

		const report = await module.cleanup({ mode: "orphans" });
		expect(report.removedOrphans).toBe(0);
		expect(await pathExists(taskPath)).toBe(true);
		expect((await taskRow(task.id)).status).toBe("queued");
	});

	it("同一窗口重复执行幂等，不报错也不重复删", async () => {
		const now = clock.now();
		const eightDaysAgo = new Date(now.getTime() - 8 * DAY_MS);
		const thirtyOneDaysAgo = new Date(now.getTime() - 31 * DAY_MS);

		const uploading = await createTask("idempotent-uploading.txt");
		await module.acquireLease({
			taskId: uploading.id,
			userId: testUserId,
			leaseId: "lease-idempotent",
		});
		const paused = await createTask("idempotent-paused.txt");
		const terminalTemp = await createTask("idempotent-terminal.txt");
		const terminalRow = await createTask("idempotent-row.txt");
		for (const task of [uploading, paused, terminalTemp, terminalRow]) {
			await writeTemp(task.id);
			await addPart(task.id);
		}
		await updateTask(paused.id, {
			status: "paused",
			updatedAt: eightDaysAgo,
		});
		await updateTask(terminalTemp.id, {
			status: "completed",
			completedAt: eightDaysAgo,
			updatedAt: eightDaysAgo,
		});
		await updateTask(terminalRow.id, {
			status: "cancelled",
			cancelledAt: thirtyOneDaysAgo,
			updatedAt: thirtyOneDaysAgo,
		});
		clock.advance(UPLOAD_LEASE_TTL_MS + 6 * 60 * 1000);

		const first = await module.cleanup();
		expect(first.failedExpired).toBe(1);
		expect(first.reclaimedStale).toBe(1);
		// 30 天前的终态任务也会在 7 天窗口里回收一次临时分片，再进入删行。
		expect(first.reclaimedTerminal).toBe(2);
		expect(first.deletedRows).toBe(1);

		const second = await module.cleanup();
		expect(second).toEqual({
			failedExpired: 0,
			reclaimedStale: 0,
			reclaimedTerminal: 0,
			deletedRows: 0,
			removedOrphans: 0,
		});
		expect((await taskRow(uploading.id)).status).toBe("failed");
		expect((await taskRow(paused.id)).status).toBe("paused");
		expect((await taskRow(terminalTemp.id)).status).toBe("completed");
		await expect(taskRow(terminalRow.id)).rejects.toThrow("task row missing");
	});

	it("终态任务行 30 天后删除，未满 30 天的保留", async () => {
		const now = clock.now();
		const thirtyOneDaysAgo = new Date(now.getTime() - 31 * DAY_MS);
		const twentyNineDaysAgo = new Date(now.getTime() - 29 * DAY_MS);

		const completed = await createTask("row-completed.txt");
		const cancelled = await createTask("row-cancelled.txt");
		const recent = await createTask("row-recent.txt");
		await writeTemp(completed.id);
		await updateTask(completed.id, {
			status: "completed",
			completedAt: thirtyOneDaysAgo,
			updatedAt: thirtyOneDaysAgo,
		});
		await updateTask(cancelled.id, {
			status: "cancelled",
			cancelledAt: thirtyOneDaysAgo,
			updatedAt: thirtyOneDaysAgo,
		});
		await updateTask(recent.id, {
			status: "completed",
			completedAt: twentyNineDaysAgo,
			updatedAt: twentyNineDaysAgo,
		});

		const report = await module.cleanup();
		expect(report.deletedRows).toBe(2);
		await expect(taskRow(completed.id)).rejects.toThrow("task row missing");
		await expect(taskRow(cancelled.id)).rejects.toThrow("task row missing");
		expect(await tempExists(completed.id)).toBe(false);
		expect((await taskRow(recent.id)).status).toBe("completed");
	});

	it("排队、暂停、失败超过 7 天的任务回收临时分片，任务行保留原状态", async () => {
		const now = clock.now();
		const eightDaysAgo = new Date(now.getTime() - 8 * DAY_MS);
		const sixDaysAgo = new Date(now.getTime() - 6 * DAY_MS);

		const queued = await createTask("queued-old.txt");
		const paused = await createTask("paused-old.txt");
		const failed = await createTask("failed-old.txt");
		const resuming = await createTask("resuming-old.txt");
		const freshPaused = await createTask("paused-fresh.txt");
		for (const task of [queued, paused, failed, resuming, freshPaused]) {
			await writeTemp(task.id);
			await addPart(task.id);
		}
		await updateTask(queued.id, { updatedAt: eightDaysAgo });
		await updateTask(paused.id, {
			status: "paused",
			updatedAt: eightDaysAgo,
		});
		await updateTask(failed.id, {
			status: "failed",
			updatedAt: eightDaysAgo,
		});
		await updateTask(resuming.id, {
			status: "resuming",
			updatedAt: eightDaysAgo,
		});
		await updateTask(freshPaused.id, {
			status: "paused",
			updatedAt: sixDaysAgo,
		});

		const report = await module.cleanup();
		expect(report.reclaimedStale).toBe(4);
		for (const task of [queued, paused, failed, resuming]) {
			expect(await tempExists(task.id)).toBe(false);
			expect(await partCount(task.id)).toBe(0);
		}
		expect(await tempExists(freshPaused.id)).toBe(true);
		expect(await partCount(freshPaused.id)).toBe(1);
		expect((await taskRow(queued.id)).status).toBe("queued");
		expect((await taskRow(paused.id)).status).toBe("paused");
		expect((await taskRow(failed.id)).status).toBe("failed");
		expect((await taskRow(resuming.id)).status).toBe("resuming");
	});

	it("云端未完成的分段上传随临时分片一起中止", async () => {
		const eightDaysAgo = new Date(clock.now().getTime() - 8 * DAY_MS);
		const objectKey = `objects/cloud-cleanup-${randomUUID()}.txt`;
		const adapter = storage.adapterFor(defaultConnection);
		const multipart = await adapter.createMultipart(objectKey, "text/plain");
		await expect(
			adapter.presignUploadPart(objectKey, multipart.uploadId, 1),
		).resolves.toBeTruthy();

		const taskId = `upl_cloudcleanup_${randomUUID().replace(/-/g, "")}`;
		await db.insert(uploadTasks).values({
			id: taskId,
			userId: testUserId,
			parentId: rootId,
			connectionId: defaultConnection.id,
			name: "cloud-failed.txt",
			nameNormalized: "cloud-failed.txt",
			size: 1024,
			uploadedBytes: 0,
			status: "failed",
			mimeType: "text/plain",
			mode: "cloud",
			chunkSize: 4 * 1024 * 1024,
			objectKey,
			storageUploadId: multipart.uploadId,
			conflictPolicy: "keepBoth",
			createdAt: eightDaysAgo,
			updatedAt: eightDaysAgo,
		});
		trackedTaskIds.add(taskId);

		const report = await module.cleanup();
		expect(report.reclaimedStale).toBe(1);
		const row = await taskRow(taskId);
		expect(row.status).toBe("failed");
		expect(row.storageUploadId).toBeNull();
		await expect(
			adapter.presignUploadPart(objectKey, multipart.uploadId, 1),
		).rejects.toThrow();
	});

	it("写入进度没来得及落库的临时分片也会被回收", async () => {
		const task = await createTask("crash-before-progress.txt");
		// 崩在「字节已落盘、进度还没记」之间：文件在，uploadedBytes 仍是 0。
		await writeTemp(task.id);
		await updateTask(task.id, {
			status: "failed",
			updatedAt: new Date(clock.now().getTime() - 8 * DAY_MS),
		});

		const report = await module.cleanup();
		expect(report.reclaimedStale).toBe(1);
		expect(await tempExists(task.id)).toBe(false);
		expect((await taskRow(task.id)).status).toBe("failed");
	});
	it("终态任务的临时分片保留 7 天后删除，任务行保留", async () => {
		const now = clock.now();
		const eightDaysAgo = new Date(now.getTime() - 8 * DAY_MS);
		const sixDaysAgo = new Date(now.getTime() - 6 * DAY_MS);

		const completed = await createTask("completed-leftover.txt");
		const cancelled = await createTask("cancelled-leftover.txt");
		const freshCompleted = await createTask("completed-fresh.txt");
		for (const task of [completed, cancelled, freshCompleted]) {
			await writeTemp(task.id);
			await addPart(task.id);
		}
		await updateTask(completed.id, {
			status: "completed",
			completedAt: eightDaysAgo,
			updatedAt: eightDaysAgo,
		});
		await updateTask(cancelled.id, {
			status: "cancelled",
			cancelledAt: eightDaysAgo,
			updatedAt: eightDaysAgo,
		});
		await updateTask(freshCompleted.id, {
			status: "completed",
			completedAt: sixDaysAgo,
			updatedAt: sixDaysAgo,
		});

		const report = await module.cleanup();
		expect(report.reclaimedTerminal).toBe(2);
		expect(await tempExists(completed.id)).toBe(false);
		expect(await partCount(completed.id)).toBe(0);
		expect(await tempExists(cancelled.id)).toBe(false);
		expect(await partCount(cancelled.id)).toBe(0);
		expect(await tempExists(freshCompleted.id)).toBe(true);
		expect((await taskRow(completed.id)).status).toBe("completed");
		expect((await taskRow(cancelled.id)).status).toBe("cancelled");
	});

	it("上传中任务的租约过期满 5 分钟才标记失败，本轮保留临时分片，下一轮再回收", async () => {
		const task = await createTask("lease-expired.txt");
		await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-expired",
		});
		await writeTemp(task.id);
		await addPart(task.id);

		clock.advance(UPLOAD_LEASE_TTL_MS + 4 * 60 * 1000);
		await module.cleanup();
		expect((await taskRow(task.id)).status).toBe("uploading");
		expect(await tempExists(task.id)).toBe(true);

		clock.advance(2 * 60 * 1000);
		const report = await module.cleanup();
		expect(report.failedExpired).toBe(1);
		const failed = await taskRow(task.id);
		expect(failed.status).toBe("failed");
		expect(failed.leaseId).toBeNull();
		expect(failed.leaseExpiresAt).toBeNull();
		expect(failed.error).toContain("租约");
		expect(await tempExists(task.id)).toBe(true);
		expect(await partCount(task.id)).toBe(1);

		clock.advance(7 * DAY_MS + 1000);
		await module.cleanup();
		expect(await tempExists(task.id)).toBe(false);
		expect(await partCount(task.id)).toBe(0);
		expect((await taskRow(task.id)).status).toBe("failed");
	});
});
