import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Context } from "@cloudstorage/api/context";
import { createFileSpace } from "@cloudstorage/api/file-space";
import { uploadsRouter } from "@cloudstorage/api/routers/uploads";
import { createUploadTaskModule } from "@cloudstorage/api/uploads";
import {
	adminFavorites,
	adminRecentItems,
	auditLogs,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	shareLinks,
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

function requireValue<T>(value: T | null | undefined, label = "value"): T {
	if (value === null || value === undefined) {
		throw new Error(`Expected ${label} to be present`);
	}
	return value;
}

async function* bodyOf(input: Buffer) {
	yield input;
}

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
	throw new Error("未配置 DATABASE_URL，无法运行 uploads 覆盖上传集成测试");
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

describe("uploadsRouter overwrite transaction integration", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let testUserId: string;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let tempRootDir: string;
	let testRootId: string;
	const trackedNodeIds = new Set<string>();
	const trackedTaskIds = new Set<string>();

	function buildContext(): Context {
		const nowIso = new Date().toISOString();
		return {
			db,
			auth: {} as Context["auth"],
			session: {
				session: {
					id: "sess_test",
					userId: testUserId,
					token: "tok_test",
					expiresAt: new Date(Date.now() + 3600_000),
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				user: {
					id: testUserId,
					name: "Upload Test Admin",
					email: `${testUserId}@example.test`,
					emailVerified: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			} as unknown as NonNullable<Context["session"]>,
			user: {
				id: testUserId,
				name: "Upload Test Admin",
				email: `${testUserId}@example.test`,
				emailVerified: true,
				username: testUserId,
				displayUsername: testUserId,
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
			storage,
			queue,
			mailer: {
				send: async () => undefined,
				verify: async () => ({ ok: true, message: "ok" }),
			},
			redis: null,
			now: () => new Date(),
		};
	}

	async function prepareCompletion(
		context: Context,
		taskId: string,
		bytes: Buffer,
	): Promise<string> {
		const lease = await call(
			uploadsRouter.lease,
			{ id: taskId, action: "acquire" },
			{ context },
		);
		const leaseId = requireValue(lease.leaseId, "leaseId");
		const module = createUploadTaskModule({
			db: context.db,
			storage: context.storage,
			queue: context.queue,
			now: context.now,
		});
		await module.appendPart({
			taskId,
			userId: testUserId,
			leaseId,
			offset: 0,
			contentLength: bytes.length,
			checksum: null,
			body: bodyOf(bytes),
		});
		return leaseId;
	}

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		testUserId = `usr_upltest_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "Upload Test Admin",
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
			const id = `conn_upltest_${randomUUID().replace(/-/g, "")}`;
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "Upload 测试默认连接",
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
		await db.delete(auditLogs).where(eq(auditLogs.actorId, testUserId));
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
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-upltest-"));
		storage = createMemoryStorageService(tempRootDir);
		queue = createMemoryQueuePort();
		trackedNodeIds.clear();
		trackedTaskIds.clear();

		testRootId = `node_uplroot_${randomUUID().replace(/-/g, "")}`;
		const name = `__upl_test_${testRootId}__`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id: testRootId,
			parentId: null,
			parentKey: "root",
			name,
			nameNormalized: name.toLowerCase(),
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
		trackedNodeIds.add(testRootId);
	});

	afterEach(async () => {
		if (trackedTaskIds.size > 0) {
			await db
				.delete(uploadTasks)
				.where(inArray(uploadTasks.id, [...trackedTaskIds]));
		}
		const roots = [...trackedNodeIds];
		if (roots.length > 0) {
			const allIds = await collectSubtreeIds(db, roots);
			await db.delete(shareLinks).where(inArray(shareLinks.nodeId, allIds));
			await db
				.delete(adminFavorites)
				.where(inArray(adminFavorites.nodeId, allIds));
			await db
				.delete(adminRecentItems)
				.where(inArray(adminRecentItems.nodeId, allIds));
			await db
				.delete(objectPlacements)
				.where(inArray(objectPlacements.nodeId, allIds));
			await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
		}
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	it("conflict=overwrite 下创建上传任务后立即取消，原文件仍完好保留在原目录且未被移入回收站", async () => {
		const context = buildContext();
		const fileSpace = createFileSpace({ db, storage, queue });

		const initial = await fileSpace.commitFile({
			parentId: testRootId,
			name: "report.txt",
			mimeType: "text/plain",
			conflict: "fail",
			source: { kind: "bytes", content: Buffer.from("v1-content") },
			actorId: testUserId,
			actorName: "Upload Test Admin",
		});
		expect(initial.skipped).toBe(false);
		const originalNode = requireValue(initial.node, "originalNode");

		const shareId = `shr_upltest_${randomUUID().replace(/-/g, "")}`;
		await db.insert(shareLinks).values({
			id: shareId,
			nodeId: originalNode.id,
			tokenHash: `hash_${shareId}`,
			displayName: "report.txt",
			createdById: testUserId,
			createdByName: "Upload Test Admin",
		});

		const created = await call(
			uploadsRouter.create,
			{
				parentId: testRootId,
				name: "report.txt",
				size: 10,
				mimeType: "text/plain",
				conflict: "overwrite",
			},
			{ context },
		);
		expect(created.skipped).toBe(false);
		if (created.skipped) throw new Error("expected task");
		trackedTaskIds.add(created.task.id);
		expect(created.conflict).toBe(true);
		expect(created.existingId).toBe(originalNode.id);

		// 取消前原文件不应被提前移入回收站
		const beforeCancelRows = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, originalNode.id));
		expect(beforeCancelRows[0]?.deletedAt).toBeNull();
		expect(beforeCancelRows[0]?.parentId).toBe(testRootId);

		await call(uploadsRouter.cancel, { id: created.task.id }, { context });

		// 取消后原文件与分享链接仍完好无损
		const afterCancelRows = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, originalNode.id));
		expect(afterCancelRows[0]?.deletedAt).toBeNull();
		expect(afterCancelRows[0]?.parentId).toBe(testRootId);
		expect(afterCancelRows[0]?.originalParentId).toBeNull();

		const shareRows = await db
			.select()
			.from(shareLinks)
			.where(eq(shareLinks.id, shareId));
		expect(shareRows[0]?.revokedAt).toBeNull();
	});

	it("conflict=overwrite 下完成本地上传时，原子将旧文件移入回收站（含 originalParentId）、撤销分享并提交新文件", async () => {
		const context = buildContext();
		const fileSpace = createFileSpace({ db, storage, queue });

		const initial = await fileSpace.commitFile({
			parentId: testRootId,
			name: "photo.png",
			mimeType: "image/png",
			conflict: "fail",
			source: { kind: "bytes", content: Buffer.from("old-image-bytes") },
			actorId: testUserId,
			actorName: "Upload Test Admin",
		});
		expect(initial.skipped).toBe(false);
		const originalNode = requireValue(initial.node, "originalNode");
		queue.clear();

		const shareId = `shr_upltest_${randomUUID().replace(/-/g, "")}`;
		await db.insert(shareLinks).values({
			id: shareId,
			nodeId: originalNode.id,
			tokenHash: `hash_${shareId}`,
			displayName: "photo.png",
			createdById: testUserId,
			createdByName: "Upload Test Admin",
		});

		const newBytes = Buffer.from("new-image-bytes-v2");
		const created = await call(
			uploadsRouter.create,
			{
				parentId: testRootId,
				name: "photo.png",
				size: newBytes.length,
				mimeType: "image/png",
				conflict: "overwrite",
			},
			{ context },
		);
		expect(created.skipped).toBe(false);
		if (created.skipped) throw new Error("expected task");
		trackedTaskIds.add(created.task.id);

		// 经模块写入分片并取得租约，完成时校验账本
		const leaseId = await prepareCompletion(context, created.task.id, newBytes);

		const completed = await call(
			uploadsRouter.complete,
			{ id: created.task.id, leaseId },
			{ context },
		);
		expect(completed.node.id).not.toBe(originalNode.id);
		expect(completed.node.name).toBe("photo.png");
		expect(completed.node.size).toBe(newBytes.length);

		// 旧文件已进入回收站且保留正确 originalParentId
		const oldRows = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, originalNode.id));
		expect(oldRows[0]?.deletedAt).not.toBeNull();
		expect(oldRows[0]?.originalParentId).toBe(testRootId);

		// 旧分享已撤销
		const shareRows = await db
			.select()
			.from(shareLinks)
			.where(eq(shareLinks.id, shareId));
		expect(shareRows[0]?.revokedAt).not.toBeNull();

		// upload_tasks 标记为 completed
		const taskRows = await db
			.select()
			.from(uploadTasks)
			.where(eq(uploadTasks.id, created.task.id));
		expect(taskRows[0]?.status).toBe("completed");

		// 新图片缩略图已通过 FileSpace 入队
		expect(
			queue.jobs.some(
				(job) =>
					job.name === "thumbnail.generate" &&
					job.payload.nodeId === completed.node.id,
			),
		).toBe(true);
	});

	it("complete 事务提交失败时应补偿清理新物理对象，且原文件保持完好", async () => {
		const context = buildContext();
		const fileSpace = createFileSpace({ db, storage, queue });

		const initial = await fileSpace.commitFile({
			parentId: testRootId,
			name: "doc.txt",
			mimeType: "text/plain",
			conflict: "fail",
			source: { kind: "bytes", content: Buffer.from("v1-doc") },
			actorId: testUserId,
			actorName: "Upload Test Admin",
		});
		expect(initial.skipped).toBe(false);
		const originalNode = requireValue(initial.node, "originalNode");
		const keysBefore = new Set(storage.listKeys(defaultConnection.id));

		const newBytes = Buffer.from("v2-doc-tx-fail");
		const created = await call(
			uploadsRouter.create,
			{
				parentId: testRootId,
				name: "doc.txt",
				size: newBytes.length,
				mimeType: "text/plain",
				conflict: "overwrite",
			},
			{ context },
		);
		expect(created.skipped).toBe(false);
		if (created.skipped) throw new Error("expected task");
		trackedTaskIds.add(created.task.id);

		const leaseId = await prepareCompletion(context, created.task.id, newBytes);

		// 模拟 commitFile 落库事务失败
		const failingDb = Object.assign(Object.create(db), {
			transaction: async () => {
				throw new Error("simulated commit tx failure");
			},
		}) as Database;
		const failingContext: Context = { ...context, db: failingDb };

		await expect(
			call(
				uploadsRouter.complete,
				{ id: created.task.id, leaseId },
				{ context: failingContext },
			),
		).rejects.toThrow("simulated commit tx failure");

		// 新写入的物理对象已被补偿清理
		const keysAfter = storage.listKeys(defaultConnection.id);
		expect(keysAfter).toEqual([...keysBefore]);

		// 原文件仍完好保留
		const oldRows = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, originalNode.id));
		expect(oldRows[0]?.deletedAt).toBeNull();
	});

	it("uploads.create 支持 relativePath 委托 ensureFolderPath，并保持 skip 与 keepBoth 语义", async () => {
		const context = buildContext();

		const first = await call(
			uploadsRouter.create,
			{
				parentId: testRootId,
				name: "notes.txt",
				size: 5,
				mimeType: "text/plain",
				relativePath: "docs/2026/notes.txt",
				conflict: "keepBoth",
			},
			{ context },
		);
		expect(first.skipped).toBe(false);
		if (first.skipped) throw new Error("expected task");
		trackedTaskIds.add(first.task.id);
		expect(first.task.parentId).not.toBe(testRootId);

		const leaseId = await prepareCompletion(
			context,
			first.task.id,
			Buffer.from("hello"),
		);
		const completed = await call(
			uploadsRouter.complete,
			{ id: first.task.id, leaseId },
			{ context },
		);
		expect(completed.node.parentId).toBe(first.task.parentId);

		// 同名 skip 直接返回 skipped: true
		const skipped = await call(
			uploadsRouter.create,
			{
				parentId: testRootId,
				name: "notes.txt",
				size: 5,
				mimeType: "text/plain",
				relativePath: "docs/2026/notes.txt",
				conflict: "skip",
			},
			{ context },
		);
		expect(skipped.skipped).toBe(true);

		// 同名 keepBoth 自动生成带后缀的新名称
		const keepBoth = await call(
			uploadsRouter.create,
			{
				parentId: testRootId,
				name: "notes.txt",
				size: 5,
				mimeType: "text/plain",
				relativePath: "docs/2026/notes.txt",
				conflict: "keepBoth",
			},
			{ context },
		);
		expect(keepBoth.skipped).toBe(false);
		if (keepBoth.skipped) throw new Error("expected task");
		trackedTaskIds.add(keepBoth.task.id);
		expect(keepBoth.conflict).toBe(true);
		expect(keepBoth.task.name).not.toBe("notes.txt");
		expect(keepBoth.task.name).toMatch(/^notes \(\d+\)\.txt$/);
	});

	it("completeCloud 在 conflict=overwrite 下通过 FileSpace 原子替换旧文件并保留 originalParentId", async () => {
		const cloudConnId = `conn_uplcloud_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		const insertedConn = await db
			.insert(storageConnections)
			.values({
				id: cloudConnId,
				name: "Upload 云端测试连接",
				type: "s3",
				isDefault: false,
				basePath: "cloud-test",
				bucket: "test-bucket",
				region: "us-east-1",
				enabled: true,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		const cloudConn = requireValue(insertedConn[0], "cloudConn");

		try {
			// 为云端连接准备一个可模拟 multipart 完成的适配器
			const cloudBytes = Buffer.from("cloud-v2-content");
			const baseStorage = storage;
			const cloudContext: Context = {
				...buildContext(),
				storage: {
					...baseStorage,
					adapterFor(connection) {
						const inner = baseStorage.adapterFor(connection);
						if (connection.id !== cloudConnId) return inner;
						return Object.assign(Object.create(inner), {
							async completeMultipart(key: string) {
								await inner.putObject(key, cloudBytes, {
									contentType: "text/plain",
									contentLength: cloudBytes.length,
								});
							},
						});
					},
				},
			};

			const fileSpace = createFileSpace({
				db,
				storage: cloudContext.storage,
				queue,
			});
			const initial = await fileSpace.commitFile({
				parentId: testRootId,
				name: "cloud.txt",
				mimeType: "text/plain",
				conflict: "fail",
				source: { kind: "bytes", content: Buffer.from("cloud-v1") },
				actorId: testUserId,
				actorName: "Upload Test Admin",
			});
			expect(initial.skipped).toBe(false);
			const originalNode = requireValue(initial.node, "originalNode");

			const shareId = `shr_uplcloud_${randomUUID().replace(/-/g, "")}`;
			await db.insert(shareLinks).values({
				id: shareId,
				nodeId: originalNode.id,
				tokenHash: `hash_${shareId}`,
				displayName: "cloud.txt",
				createdById: testUserId,
				createdByName: "Upload Test Admin",
			});

			const taskId = `upl_cloud_${randomUUID().replace(/-/g, "")}`;
			const objectKey = `objects/cloud-${randomUUID().replace(/-/g, "")}.txt`;
			const cloudLeaseId = `lease-cloud-${randomUUID().replace(/-/g, "")}`;
			await db.insert(uploadTasks).values({
				id: taskId,
				userId: testUserId,
				parentId: testRootId,
				connectionId: cloudConn.id,
				name: "cloud.txt",
				nameNormalized: "cloud.txt",
				size: cloudBytes.length,
				uploadedBytes: 0,
				status: "uploading",
				mimeType: "text/plain",
				mode: "cloud",
				chunkSize: 4 * 1024 * 1024,
				objectKey,
				storageUploadId: "upload-session-1",
				conflictPolicy: "overwrite",
				leaseId: cloudLeaseId,
				leaseExpiresAt: new Date(now.getTime() + 2 * 60 * 1000),
				createdAt: now,
				updatedAt: now,
			});
			trackedTaskIds.add(taskId);

			const completed = await call(
				uploadsRouter.completeCloud,
				{
					id: taskId,
					leaseId: cloudLeaseId,
					parts: [{ partNumber: 1, etag: "etag-1" }],
				},
				{ context: cloudContext },
			);
			expect(completed.node.id).not.toBe(originalNode.id);
			expect(completed.node.size).toBe(cloudBytes.length);

			const oldRows = await db
				.select()
				.from(driveNodes)
				.where(eq(driveNodes.id, originalNode.id));
			expect(oldRows[0]?.deletedAt).not.toBeNull();
			expect(oldRows[0]?.originalParentId).toBe(testRootId);

			const shareRows = await db
				.select()
				.from(shareLinks)
				.where(eq(shareLinks.id, shareId));
			expect(shareRows[0]?.revokedAt).not.toBeNull();

			const taskRows = await db
				.select()
				.from(uploadTasks)
				.where(eq(uploadTasks.id, taskId));
			expect(taskRows[0]?.status).toBe("completed");
		} finally {
			// 先清理引用该云端连接的任务与 placement，再删除连接
			await db
				.delete(uploadTasks)
				.where(eq(uploadTasks.connectionId, cloudConnId));
			await db
				.delete(objectPlacements)
				.where(eq(objectPlacements.connectionId, cloudConnId));
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, cloudConnId));
		}
	});

	it("completeCloud 在 commitFile 成功后若后置更新失败，绝不能误删已提交的物理对象", async () => {
		const cloudConnId = `conn_uplpost_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		const insertedConn = await db
			.insert(storageConnections)
			.values({
				id: cloudConnId,
				name: "Upload 后置失败测试连接",
				type: "s3",
				isDefault: false,
				basePath: "cloud-post-fail",
				bucket: "test-bucket",
				region: "us-east-1",
				enabled: true,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		const cloudConn = requireValue(insertedConn[0], "cloudConn");

		try {
			const cloudBytes = Buffer.from("cloud-committed-bytes");
			const baseStorage = storage;
			const taskId = `upl_postfail_${randomUUID().replace(/-/g, "")}`;
			const objectKey = `objects/cloud-postfail-${randomUUID().replace(/-/g, "")}.txt`;
			const cloudLeaseId = `lease-postfail-${randomUUID().replace(/-/g, "")}`;

			await db.insert(uploadTasks).values({
				id: taskId,
				userId: testUserId,
				parentId: testRootId,
				connectionId: cloudConn.id,
				name: "committed.txt",
				nameNormalized: "committed.txt",
				size: cloudBytes.length,
				uploadedBytes: 0,
				status: "uploading",
				mimeType: "text/plain",
				mode: "cloud",
				chunkSize: 4 * 1024 * 1024,
				objectKey,
				storageUploadId: "upload-session-postfail",
				conflictPolicy: "keepBoth",
				leaseId: cloudLeaseId,
				leaseExpiresAt: new Date(now.getTime() + 2 * 60 * 1000),
				createdAt: now,
				updatedAt: now,
			});
			trackedTaskIds.add(taskId);

			// 模拟 commitFile 成功后，markCompleted 事务里更新 uploadTasks 抛出异常。
			// 只拦事务回调的 tx.update：commitFile 自身的事务仍要正常提交。
			const failingPostDb = new Proxy(db, {
				get(target, prop, receiver) {
					if (prop === "transaction") {
						return (callback: (tx: unknown) => Promise<unknown>) =>
							target.transaction((tx) => {
								const failingTx = new Proxy(tx, {
									get(txTarget, txProp, txReceiver) {
										if (txProp === "update") {
											return (table: unknown) => {
												if (table === uploadTasks) {
													throw new Error(
														"simulated post-commit uploadTasks failure",
													);
												}
												return txTarget.update(table as never);
											};
										}
										return Reflect.get(txTarget, txProp, txReceiver);
									},
								});
								return callback(failingTx);
							});
					}
					return Reflect.get(target, prop, receiver);
				},
			});

			const cloudContext: Context = {
				...buildContext(),
				db: failingPostDb,
				storage: {
					...baseStorage,
					adapterFor(connection) {
						const inner = baseStorage.adapterFor(connection);
						if (connection.id !== cloudConnId) return inner;
						return Object.assign(Object.create(inner), {
							async completeMultipart(key: string) {
								await inner.putObject(key, cloudBytes, {
									contentType: "text/plain",
									contentLength: cloudBytes.length,
								});
							},
						});
					},
				},
			};

			await expect(
				call(
					uploadsRouter.completeCloud,
					{
						id: taskId,
						leaseId: cloudLeaseId,
						parts: [{ partNumber: 1, etag: "etag-1" }],
					},
					{ context: cloudContext },
				),
			).rejects.toThrow("simulated post-commit uploadTasks failure");

			// 已提交的物理对象必须完好保留，不能被误删
			expect(storage.hasObject(cloudConnId, objectKey)).toBe(true);
			expect(storage.readObject(cloudConnId, objectKey)?.toString("utf8")).toBe(
				"cloud-committed-bytes",
			);

			// 已落库的节点与 placement 依然存在
			const placements = await db
				.select()
				.from(objectPlacements)
				.where(eq(objectPlacements.objectKey, objectKey));
			expect(placements).toHaveLength(1);
		} finally {
			await db
				.delete(uploadTasks)
				.where(eq(uploadTasks.connectionId, cloudConnId));
			await db
				.delete(objectPlacements)
				.where(eq(objectPlacements.connectionId, cloudConnId));
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, cloudConnId));
		}
	});
});
