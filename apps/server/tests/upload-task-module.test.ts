import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Context } from "@cloudstorage/api/context";
import { uploadsRouter } from "@cloudstorage/api/routers/uploads";
import {
	type CreateUploadResult,
	createUploadTaskModule,
	UPLOAD_LEASE_HEARTBEAT_MS,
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
			if (match?.[1]) {
				return match[1].trim().replace(/^["']|["']$/g, "");
			}
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行上传任务模块测试");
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

function buildContext(input: {
	db: Database;
	userId: string;
	storage: MemoryStorageService;
	queue: MemoryQueuePort;
}): Context {
	const nowIso = new Date().toISOString();
	return {
		db: input.db,
		auth: {} as Context["auth"],
		session: {
			session: {
				id: "sess_uplmodule",
				userId: input.userId,
				token: "tok_uplmodule",
				expiresAt: new Date(Date.now() + 3600_000),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			user: {
				id: input.userId,
				name: "Upload Module Admin",
				email: `${input.userId}@example.test`,
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		} as unknown as NonNullable<Context["session"]>,
		user: {
			id: input.userId,
			name: "Upload Module Admin",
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
		now: () => new Date(),
	};
}

describe("upload task module", () => {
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
		testUserId = `usr_uplmodule_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "Upload Module Admin",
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
			const id = `conn_uplmodule_${randomUUID().replace(/-/g, "")}`;
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "上传模块测试默认连接",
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
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-uplmodule-"));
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

		rootId = `node_uplmodule_${randomUUID().replace(/-/g, "")}`;
		const name = `__upl_module_${rootId}__`;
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

	async function createTask(name = "sample.txt", size = 12) {
		const result = await module.create({
			userId: testUserId,
			actorName: "Upload Module Admin",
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

	it("创建任务使用注入的时钟，租约有效期为 2 分钟", async () => {
		expect(UPLOAD_LEASE_TTL_MS).toBe(2 * 60 * 1000);
		expect(UPLOAD_LEASE_HEARTBEAT_MS).toBe(30 * 1000);

		const task = await createTask();
		expect(task.createdAt.toISOString()).toBe(clock.now().toISOString());
		expect(task.updatedAt.toISOString()).toBe(clock.now().toISOString());

		const lease = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
		});
		expect(lease.held).toBe(true);
		expect(lease.leaseId).toBeTruthy();

		const leased = await taskRow(task.id);
		expect(leased.status).toBe("uploading");
		expect(leased.leaseExpiresAt?.toISOString()).toBe(
			new Date(clock.now().getTime() + UPLOAD_LEASE_TTL_MS).toISOString(),
		);

		clock.advance(UPLOAD_LEASE_HEARTBEAT_MS);
		const renewed = await module.renewLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: lease.leaseId,
		});
		expect(renewed.held).toBe(true);
		const renewedRow = await taskRow(task.id);
		expect(renewedRow.leaseExpiresAt?.toISOString()).toBe(
			new Date(clock.now().getTime() + UPLOAD_LEASE_TTL_MS).toISOString(),
		);
	});

	it("已完成与已取消的任务不可再取租约，也不会被改回上传中", async () => {
		const completed = await createTask("completed.txt");
		await db
			.update(uploadTasks)
			.set({ status: "completed" })
			.where(eq(uploadTasks.id, completed.id));

		await expect(
			module.acquireLease({
				taskId: completed.id,
				userId: testUserId,
				leaseId: "lease-after-complete",
			}),
		).rejects.toMatchObject({ code: "status_not_allowed" });
		await expect(
			module.renewLease({
				taskId: completed.id,
				userId: testUserId,
				leaseId: "lease-after-complete",
			}),
		).rejects.toMatchObject({ code: "status_not_allowed" });

		const completedRow = await taskRow(completed.id);
		expect(completedRow.status).toBe("completed");
		expect(completedRow.leaseId).toBeNull();

		const cancelled = await createTask("cancelled.txt");
		await module.cancel({ taskId: cancelled.id, userId: testUserId });
		await expect(
			module.acquireLease({
				taskId: cancelled.id,
				userId: testUserId,
				leaseId: "lease-after-cancel",
			}),
		).rejects.toMatchObject({ code: "status_not_allowed" });

		const cancelledRow = await taskRow(cancelled.id);
		expect(cancelledRow.status).toBe("cancelled");
		expect(cancelledRow.leaseId).toBeNull();
	});

	it("任务被另一个租约持有时取消被拒，持有者仍可取消", async () => {
		const task = await createTask("cancel-lease.txt");
		await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-owner",
		});

		await expect(
			module.cancel({
				taskId: task.id,
				userId: testUserId,
				leaseId: "lease-other-tab",
			}),
		).rejects.toMatchObject({ code: "lease_lost" });
		expect((await taskRow(task.id)).status).toBe("uploading");

		await expect(
			module.cancel({
				taskId: task.id,
				userId: testUserId,
				leaseId: "lease-owner",
			}),
		).resolves.toBeUndefined();
		const cancelled = await taskRow(task.id);
		expect(cancelled.status).toBe("cancelled");
		expect(cancelled.leaseId).toBeNull();
	});

	it("租约过期后取消照旧放行", async () => {
		const task = await createTask("cancel-expired.txt");
		await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-stale",
		});
		await db
			.update(uploadTasks)
			.set({ leaseExpiresAt: new Date(0) })
			.where(eq(uploadTasks.id, task.id));

		await expect(
			module.cancel({ taskId: task.id, userId: testUserId }),
		).resolves.toBeUndefined();
		expect((await taskRow(task.id)).status).toBe("cancelled");
	});

	it("取消后不可续传", async () => {
		const task = await createTask("no-resume.txt");
		await module.cancel({ taskId: task.id, userId: testUserId });

		await expect(
			module.resume({ taskId: task.id, userId: testUserId }),
		).rejects.toMatchObject({ code: "status_not_allowed" });

		const row = await taskRow(task.id);
		expect(row.status).toBe("cancelled");
		expect(row.leaseId).toBeNull();
	});

	it("暂停会清掉租约，旧租约的心跳不会把任务改回上传中", async () => {
		const task = await createTask("pause.txt");
		const lease = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
		});
		expect(lease.held).toBe(true);

		const paused = await module.pause({
			taskId: task.id,
			userId: testUserId,
		});
		expect(paused.task.status).toBe("paused");
		expect(paused.task.leaseId).toBeNull();
		expect(paused.task.leaseExpiresAt).toBeNull();

		const heartbeat = await module.renewLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: lease.leaseId,
		});
		expect(heartbeat.held).toBe(false);

		const row = await taskRow(task.id);
		expect(row.status).toBe("paused");
		expect(row.leaseId).toBeNull();
	});

	it("释放租约永远放行，即使租约已变化或任务已结束", async () => {
		const task = await createTask("release.txt");
		const lease = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
		});

		await expect(
			module.releaseLease({
				taskId: task.id,
				userId: testUserId,
				leaseId: "another-lease",
			}),
		).resolves.toMatchObject({ held: false });
		expect((await taskRow(task.id)).leaseId).toBe(lease.leaseId);

		await expect(
			module.releaseLease({
				taskId: task.id,
				userId: testUserId,
				leaseId: lease.leaseId,
			}),
		).resolves.toMatchObject({ held: false });
		expect((await taskRow(task.id)).leaseId).toBeNull();

		await module.cancel({ taskId: task.id, userId: testUserId });
		await expect(
			module.releaseLease({
				taskId: task.id,
				userId: testUserId,
				leaseId: lease.leaseId,
			}),
		).resolves.toMatchObject({ held: false });
		expect((await taskRow(task.id)).status).toBe("cancelled");
	});

	it("过期租约不能被心跳续期", async () => {
		const task = await createTask("expired-heartbeat.txt");
		const lease = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-expired",
		});
		expect(lease.held).toBe(true);

		clock.advance(UPLOAD_LEASE_TTL_MS + 1);

		const renewed = await module.renewLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-expired",
		});
		expect(renewed.held).toBe(false);

		const row = await taskRow(task.id);
		expect(row.leaseId).toBe("lease-expired");
		expect(row.leaseExpiresAt?.getTime()).toBeLessThan(clock.now().getTime());
	});

	it("释放租约缺少标识时不动别人的租约", async () => {
		const task = await createTask("release-no-id.txt");
		const lease = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-owner",
		});
		expect(lease.held).toBe(true);

		await expect(
			module.releaseLease({ taskId: task.id, userId: testUserId }),
		).resolves.toMatchObject({ held: false });
		// 旧标签页卸载时只剩 undefined：不能把接管者的租约一起清掉。
		expect((await taskRow(task.id)).leaseId).toBe("lease-owner");
	});

	it("任务已删除时释放租约仍然放行", async () => {
		await expect(
			module.releaseLease({
				taskId: "upl_missing",
				userId: testUserId,
				leaseId: "lease-missing",
			}),
		).resolves.toEqual({ held: false, uploadedBytes: 0 });
	});

	it("租约过期后另一个写入者可以接管", async () => {
		const task = await createTask("takeover.txt");
		const first = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-first",
		});
		expect(first.held).toBe(true);

		const blocked = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-second",
		});
		expect(blocked.held).toBe(false);

		clock.advance(UPLOAD_LEASE_TTL_MS + 1);

		const second = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
			leaseId: "lease-second",
		});
		expect(second.held).toBe(true);
		expect(second.leaseId).toBe("lease-second");
	});

	it("暂停后恢复进入 resuming，随后可重新取租约", async () => {
		const task = await createTask("resume.txt");
		await module.acquireLease({ taskId: task.id, userId: testUserId });
		await module.pause({ taskId: task.id, userId: testUserId });

		const resumed = await module.resume({
			taskId: task.id,
			userId: testUserId,
		});
		expect(resumed.task.status).toBe("resuming");
		expect(resumed.task.leaseId).toBeNull();

		const lease = await module.acquireLease({
			taskId: task.id,
			userId: testUserId,
		});
		expect(lease.held).toBe(true);
		expect((await taskRow(task.id)).status).toBe("uploading");
	});

	it("路由把模块的终态拒绝映射为 BAD_REQUEST", async () => {
		const task = await createTask("router.txt");
		await module.cancel({ taskId: task.id, userId: testUserId });
		const context = buildContext({
			db,
			userId: testUserId,
			storage,
			queue,
		});

		await expect(
			call(
				uploadsRouter.lease,
				{ id: task.id, action: "acquire" },
				{ context },
			),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "上传任务已取消",
		});
	});
});
