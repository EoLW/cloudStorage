import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { RedisPort } from "@cloudstorage/api/context";
import {
	and,
	archiveTasks,
	auditLogs,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	isNotNull,
	isNull,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
	syncTasks,
	user,
	webdavCredentials,
} from "@cloudstorage/db";
import { hashPassword } from "@cloudstorage/storage";
import { Hono } from "hono";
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
import { registerWebdav } from "../src/webdav";
import { handleWorkerJob, runTrashCleanup } from "../src/worker";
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
	throw new Error("未配置 DATABASE_URL，无法运行 WebDAV/Worker 集成测试");
}

function createMemoryRedisPort(): RedisPort {
	const store = new Map<string, { value: string; expiresAt?: number }>();
	const isExpired = (key: string) => {
		const entry = store.get(key);
		if (!entry) return true;
		if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
			store.delete(key);
			return true;
		}
		return false;
	};
	return {
		async ping() {
			return true;
		},
		async get(key) {
			if (isExpired(key)) return null;
			return store.get(key)?.value ?? null;
		},
		async set(key, value, options) {
			store.set(key, {
				value,
				expiresAt: options?.px ? Date.now() + options.px : undefined,
			});
		},
		async setNx(key, value, px) {
			if (!isExpired(key)) return false;
			store.set(key, { value, expiresAt: Date.now() + px });
			return true;
		},
		async del(...keys) {
			for (const key of keys) store.delete(key);
		},
		async incr(key) {
			const current = isExpired(key) ? 0 : Number(store.get(key)?.value ?? 0);
			const next = current + 1;
			store.set(key, { value: String(next) });
			return next;
		},
		async pexpire(key, ms) {
			const entry = store.get(key);
			if (entry) entry.expiresAt = Date.now() + ms;
		},
		async pttl(key) {
			if (isExpired(key)) return -2;
			const entry = store.get(key);
			if (!entry?.expiresAt) return -1;
			return Math.max(0, entry.expiresAt - Date.now());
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

describe("WebDAV & Worker FileSpace integration", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let redis: RedisPort;
	let testUserId: string;
	let davUsername: string;
	let davPassword: string;
	let davCredentialId: string;
	let authHeader: string;
	let app: Hono;
	let deps: Services;
	let testRootName: string;
	let failNextPut = false;

	const trackedSyncTaskIds = new Set<string>();
	const trackedArchiveTaskIds = new Set<string>();
	const trackedRootNames = new Set<string>();
	const trackedNodeIds = new Set<string>();

	function buildServices(): Services {
		const wrappedStorage: MemoryStorageService = {
			...storage,
			adapterFor(connection) {
				const inner = storage.adapterFor(connection);
				return {
					...inner,
					async putObject(key, body, options) {
						if (failNextPut) {
							failNextPut = false;
							throw new Error("simulated storage write failure");
						}
						return inner.putObject(key, body, options);
					},
					getObject: inner.getObject.bind(inner),
					statObject: inner.statObject.bind(inner),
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

		return {
			env: {
				DATABASE_URL: "",
				REDIS_URL: "",
				CORS_ORIGIN: "*",
				COOKIE_SECURE: "auto",
				BETTER_AUTH_SECRET: "test-secret-key-for-webdav-worker",
				STORAGE_ENCRYPTION_KEY: "test-encryption-key-for-webdav-worker",
				STORAGE_ROOT: storage.rootDir,
				NODE_ENV: "test",
				PORT: "3000",
				WEB_PORT: "3001",
				API_URL: "",
				API_INTERNAL_URL: "http://127.0.0.1:3000",
			},
			db,
			auth: {} as Services["auth"],
			storage: wrappedStorage,
			queue,
			mailer: {
				async send() {},
				async verify() {
					return { ok: true, message: "ok" };
				},
			} as unknown as Services["mailer"],
			redis,
			redisClient: null as unknown as Services["redisClient"],
			queueConnection: null as unknown as Services["queueConnection"],
			async close() {},
		};
	}

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		const existing = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existing[0]) {
			defaultConnection = existing[0];
		} else {
			const id = `conn_davtest_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "WebDAV 测试默认连接",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (!inserted[0]) throw new Error("无法创建默认存储连接");
			defaultConnection = inserted[0];
			createdDefaultConnection = true;
		}

		const suffix = randomUUID().slice(0, 8);
		testUserId = `user_davtest_${suffix}`;
		davUsername = `dav_test_${suffix}`;
		davPassword = `pass_${randomUUID().replace(/-/g, "")}`;
		davCredentialId = `davcred_${suffix}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "WebDAV 测试用户",
			email: `dav-test-${suffix}@example.local`,
			emailVerified: true,
			username: davUsername,
			displayUsername: davUsername,
			role: "admin",
			mustChangePassword: false,
			disabled: false,
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(webdavCredentials).values({
			id: davCredentialId,
			userId: testUserId,
			name: "Integration Test",
			username: davUsername,
			passwordHash: await hashPassword(davPassword),
			createdAt: now,
		});
		authHeader = `Basic ${Buffer.from(`${davUsername}:${davPassword}`, "utf8").toString("base64")}`;
	});

	beforeEach(() => {
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		redis = createMemoryRedisPort();
		failNextPut = false;
		deps = buildServices();
		app = new Hono();
		registerWebdav(app, deps);
		testRootName = `dav-int-${randomUUID().slice(0, 8)}`;
		trackedRootNames.add(testRootName);
	});

	afterEach(async () => {
		if (trackedSyncTaskIds.size > 0) {
			await db
				.delete(syncTasks)
				.where(inArray(syncTasks.id, [...trackedSyncTaskIds]));
			trackedSyncTaskIds.clear();
		}
		if (trackedArchiveTaskIds.size > 0) {
			await db
				.delete(archiveTasks)
				.where(inArray(archiveTasks.id, [...trackedArchiveTaskIds]));
			trackedArchiveTaskIds.clear();
		}
		if (trackedRootNames.size > 0) {
			const roots = await db
				.select({ id: driveNodes.id })
				.from(driveNodes)
				.where(inArray(driveNodes.name, [...trackedRootNames]));
			for (const r of roots) trackedNodeIds.add(r.id);
			trackedRootNames.clear();
		}
		if (trackedNodeIds.size > 0) {
			const allIds = await collectSubtreeIds(db, [...trackedNodeIds]);
			await db
				.delete(objectPlacements)
				.where(inArray(objectPlacements.nodeId, allIds));
			await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
			trackedNodeIds.clear();
		}
		await db.delete(auditLogs).where(eq(auditLogs.actorId, testUserId));
	});

	afterAll(async () => {
		await db
			.delete(webdavCredentials)
			.where(eq(webdavCredentials.id, davCredentialId));
		await db.delete(user).where(eq(user.id, testUserId));
		if (createdDefaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	it("WebDAV PUT 写入物理对象失败时保留旧文件完好，覆盖成功时旧节点进回收站并保留 originalParentId", async () => {
		const mkcolRes = await app.request(`/webdav/${testRootName}/`, {
			method: "MKCOL",
			headers: { Authorization: authHeader },
		});
		expect(mkcolRes.status).toBe(201);

		const putV1 = await app.request(`/webdav/${testRootName}/report.txt`, {
			method: "PUT",
			headers: {
				Authorization: authHeader,
				"Content-Type": "text/plain",
				"Content-Length": String(Buffer.byteLength("version-1")),
			},
			body: "version-1",
		});
		expect(putV1.status).toBe(201);

		const [rootFolderRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(eq(driveNodes.name, testRootName), isNull(driveNodes.deletedAt)),
			);
		const rootFolder = requireValue(rootFolderRow, "rootFolder");

		const [v1NodeRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(
					eq(driveNodes.parentId, rootFolder.id),
					eq(driveNodes.name, "report.txt"),
					isNull(driveNodes.deletedAt),
				),
			);
		const v1Node = requireValue(v1NodeRow, "v1Node");

		// 模拟覆盖写入时底层存储失败
		failNextPut = true;
		const failedPut = await app.request(`/webdav/${testRootName}/report.txt`, {
			method: "PUT",
			headers: {
				Authorization: authHeader,
				"Content-Type": "text/plain",
				"Content-Length": String(Buffer.byteLength("version-2-failed")),
			},
			body: "version-2-failed",
		});
		expect(failedPut.status).toBe(500);

		// 旧文件必须依然处于活跃状态，不被提前移入回收站
		const [v1AfterFail] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, v1Node.id));
		expect(v1AfterFail?.deletedAt).toBeNull();

		const getAfterFail = await app.request(
			`/webdav/${testRootName}/report.txt`,
			{
				method: "GET",
				headers: { Authorization: authHeader },
			},
		);
		expect(getAfterFail.status).toBe(200);
		expect(await getAfterFail.text()).toBe("version-1");

		// 再次覆盖写入成功 -> 204，旧文件进回收站且保留 originalParentId
		const putV2 = await app.request(`/webdav/${testRootName}/report.txt`, {
			method: "PUT",
			headers: {
				Authorization: authHeader,
				"Content-Type": "text/plain",
				"Content-Length": String(Buffer.byteLength("version-2-ok")),
			},
			body: "version-2-ok",
		});
		expect(putV2.status).toBe(204);

		const [v1Trashed] = await db
			.select()
			.from(driveNodes)
			.where(
				and(eq(driveNodes.id, v1Node.id), isNotNull(driveNodes.deletedAt)),
			);
		expect(v1Trashed).toBeTruthy();
		expect(v1Trashed?.originalParentId).toBe(rootFolder.id);

		const getAfterSuccess = await app.request(
			`/webdav/${testRootName}/report.txt`,
			{
				method: "GET",
				headers: { Authorization: authHeader },
			},
		);
		expect(getAfterSuccess.status).toBe(200);
		expect(await getAfterSuccess.text()).toBe("version-2-ok");
	});

	it("WebDAV DELETE 软删目录及子节点并各自保留 originalParentId", async () => {
		expect(
			(
				await app.request(`/webdav/${testRootName}/`, {
					method: "MKCOL",
					headers: { Authorization: authHeader },
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(`/webdav/${testRootName}/docs/`, {
					method: "MKCOL",
					headers: { Authorization: authHeader },
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(`/webdav/${testRootName}/docs/readme.md`, {
					method: "PUT",
					headers: {
						Authorization: authHeader,
						"Content-Length": String(Buffer.byteLength("# hello")),
					},
					body: "# hello",
				})
			).status,
		).toBe(201);

		const [rootFolderRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(eq(driveNodes.name, testRootName), isNull(driveNodes.deletedAt)),
			);
		const rootFolder = requireValue(rootFolderRow, "rootFolder");
		const [docsFolderRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(
					eq(driveNodes.parentId, rootFolder.id),
					eq(driveNodes.name, "docs"),
					isNull(driveNodes.deletedAt),
				),
			);
		const docsFolder = requireValue(docsFolderRow, "docsFolder");
		const [readmeNodeRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(
					eq(driveNodes.parentId, docsFolder.id),
					eq(driveNodes.name, "readme.md"),
					isNull(driveNodes.deletedAt),
				),
			);
		const readmeNode = requireValue(readmeNodeRow, "readmeNode");

		const delRes = await app.request(`/webdav/${testRootName}/docs/`, {
			method: "DELETE",
			headers: { Authorization: authHeader },
		});
		expect(delRes.status).toBe(204);

		const [docsTrashed] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, docsFolder.id));
		const [readmeTrashed] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, readmeNode.id));
		expect(docsTrashed?.deletedAt).not.toBeNull();
		expect(docsTrashed?.originalParentId).toBe(rootFolder.id);
		expect(readmeTrashed?.deletedAt).not.toBeNull();
		expect(readmeTrashed?.originalParentId).toBe(docsFolder.id);
	});

	it("WebDAV COPY 与 MOVE 支持跨目录重命名、Overwrite: F (412) 与覆盖保留 originalParentId", async () => {
		expect(
			(
				await app.request(`/webdav/${testRootName}/`, {
					method: "MKCOL",
					headers: { Authorization: authHeader },
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(`/webdav/${testRootName}/dest/`, {
					method: "MKCOL",
					headers: { Authorization: authHeader },
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(`/webdav/${testRootName}/src.txt`, {
					method: "PUT",
					headers: {
						Authorization: authHeader,
						"Content-Length": String(Buffer.byteLength("src-body")),
					},
					body: "src-body",
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(`/webdav/${testRootName}/dest/existing.txt`, {
					method: "PUT",
					headers: {
						Authorization: authHeader,
						"Content-Length": String(Buffer.byteLength("old-target")),
					},
					body: "old-target",
				})
			).status,
		).toBe(201);

		const [rootFolderRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(eq(driveNodes.name, testRootName), isNull(driveNodes.deletedAt)),
			);
		const rootFolder = requireValue(rootFolderRow, "rootFolder");
		const [destFolderRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(
					eq(driveNodes.parentId, rootFolder.id),
					eq(driveNodes.name, "dest"),
					isNull(driveNodes.deletedAt),
				),
			);
		const destFolder = requireValue(destFolderRow, "destFolder");
		const [oldTargetRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(
					eq(driveNodes.parentId, destFolder.id),
					eq(driveNodes.name, "existing.txt"),
					isNull(driveNodes.deletedAt),
				),
			);
		const oldTarget = requireValue(oldTargetRow, "oldTarget");

		// COPY Overwrite: F -> 412
		const copyBlocked = await app.request(`/webdav/${testRootName}/src.txt`, {
			method: "COPY",
			headers: {
				Authorization: authHeader,
				Destination: `http://localhost/webdav/${testRootName}/dest/existing.txt`,
				Overwrite: "F",
			},
		});
		expect(copyBlocked.status).toBe(412);

		// COPY Overwrite: T -> 204，旧目标进回收站且保留 originalParentId
		const copyOverwrite = await app.request(`/webdav/${testRootName}/src.txt`, {
			method: "COPY",
			headers: {
				Authorization: authHeader,
				Destination: `http://localhost/webdav/${testRootName}/dest/existing.txt`,
				Overwrite: "T",
			},
		});
		expect(copyOverwrite.status).toBe(204);

		const [oldTargetTrashed] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, oldTarget.id));
		expect(oldTargetTrashed?.deletedAt).not.toBeNull();
		expect(oldTargetTrashed?.originalParentId).toBe(destFolder.id);

		const getCopied = await app.request(
			`/webdav/${testRootName}/dest/existing.txt`,
			{
				method: "GET",
				headers: { Authorization: authHeader },
			},
		);
		expect(getCopied.status).toBe(200);
		expect(await getCopied.text()).toBe("src-body");

		// MOVE Overwrite: F -> 412
		const moveBlocked = await app.request(`/webdav/${testRootName}/src.txt`, {
			method: "MOVE",
			headers: {
				Authorization: authHeader,
				Destination: `http://localhost/webdav/${testRootName}/dest/existing.txt`,
				Overwrite: "F",
			},
		});
		expect(moveBlocked.status).toBe(412);

		// MOVE 到新名称 -> 201，原路径变为 404
		const moveRenamed = await app.request(`/webdav/${testRootName}/src.txt`, {
			method: "MOVE",
			headers: {
				Authorization: authHeader,
				Destination: `http://localhost/webdav/${testRootName}/dest/moved.txt`,
			},
		});
		expect(moveRenamed.status).toBe(201);
		expect(
			(
				await app.request(`/webdav/${testRootName}/src.txt`, {
					method: "GET",
					headers: { Authorization: authHeader },
				})
			).status,
		).toBe(404);
		const getMoved = await app.request(
			`/webdav/${testRootName}/dest/moved.txt`,
			{
				method: "GET",
				headers: { Authorization: authHeader },
			},
		);
		expect(getMoved.status).toBe(200);
		expect(await getMoved.text()).toBe("src-body");
	});

	it("WebDAV 尊重 X-Forwarded-Prefix：PROPFIND 输出带前缀的 href 且 COPY/MOVE 接受带前缀的 Destination", async () => {
		expect(
			(
				await app.request(`/webdav/${testRootName}/`, {
					method: "MKCOL",
					headers: { Authorization: authHeader },
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(`/webdav/${testRootName}/hello.txt`, {
					method: "PUT",
					headers: {
						Authorization: authHeader,
						"Content-Length": String(Buffer.byteLength("hi")),
					},
					body: "hi",
				})
			).status,
		).toBe(201);

		const propfindDirect = await app.request(`/webdav/${testRootName}/`, {
			method: "PROPFIND",
			headers: { Authorization: authHeader, Depth: "1" },
		});
		expect(propfindDirect.status).toBe(207);
		const directXml = await propfindDirect.text();
		expect(directXml).toContain(`<D:href>/webdav/${testRootName}/</D:href>`);
		expect(directXml).toContain(
			`<D:href>/webdav/${testRootName}/hello.txt</D:href>`,
		);

		const propfindPrefixed = await app.request(`/webdav/${testRootName}/`, {
			method: "PROPFIND",
			headers: {
				Authorization: authHeader,
				Depth: "1",
				"X-Forwarded-Prefix": "/api",
			},
		});
		expect(propfindPrefixed.status).toBe(207);
		const prefixedXml = await propfindPrefixed.text();
		expect(prefixedXml).toContain(
			`<D:href>/api/webdav/${testRootName}/</D:href>`,
		);
		expect(prefixedXml).toContain(
			`<D:href>/api/webdav/${testRootName}/hello.txt</D:href>`,
		);

		const copyPrefixed = await app.request(
			`/webdav/${testRootName}/hello.txt`,
			{
				method: "COPY",
				headers: {
					Authorization: authHeader,
					"X-Forwarded-Prefix": "/api",
					Destination: `https://drive.example.com/api/webdav/${testRootName}/copied.txt`,
				},
			},
		);
		expect(copyPrefixed.status).toBe(201);
	});

	it("同步只读期间 WebDAV 写操作返回 403", async () => {
		const syncId = `sync_davtest_${randomUUID().replace(/-/g, "")}`;
		trackedSyncTaskIds.add(syncId);
		const now = new Date();
		await db.insert(syncTasks).values({
			id: syncId,
			sourceConnectionId: defaultConnection.id,
			targetConnectionId: defaultConnection.id,
			status: "running",
			total: 1,
			completed: 0,
			failed: 0,
			conflicts: 0,
			progress: 0,
			createdAt: now,
			updatedAt: now,
		});

		const res = await app.request(`/webdav/${testRootName}/`, {
			method: "MKCOL",
			headers: { Authorization: authHeader },
		});
		expect(res.status).toBe(403);
	});

	it("Worker cleanup.trash 在同步只读期静默跳过不报错，同步完成后清理过期回收站节点", async () => {
		const expiredId = `node_expired_${randomUUID().replace(/-/g, "")}`;
		trackedNodeIds.add(expiredId);
		const expiredAt = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000);
		const objectKey = `test-expired-${randomUUID().slice(0, 8)}.txt`;
		await storage
			.adapterFor(defaultConnection)
			.putObject(objectKey, Buffer.from("expired-content"), {
				contentType: "text/plain",
			});

		await db.insert(driveNodes).values({
			id: expiredId,
			parentId: null,
			parentKey: "root",
			name: `expired-${randomUUID().slice(0, 6)}.txt`,
			nameNormalized: `expired-${randomUUID().slice(0, 6)}.txt`,
			type: "file",
			size: 15,
			mimeType: "text/plain",
			extension: "txt",
			deletedAt: expiredAt,
			trashBatchId: `trash_${randomUUID().replace(/-/g, "")}`,
			originalParentId: null,
			createdAt: expiredAt,
			updatedAt: expiredAt,
		});
		await db.insert(objectPlacements).values({
			id: `plc_expired_${randomUUID().replace(/-/g, "")}`,
			nodeId: expiredId,
			connectionId: defaultConnection.id,
			objectKey,
			size: 15,
			status: "active",
			createdAt: expiredAt,
			updatedAt: expiredAt,
		});

		const syncId = `sync_trash_${randomUUID().replace(/-/g, "")}`;
		trackedSyncTaskIds.add(syncId);
		const now = new Date();
		await db.insert(syncTasks).values({
			id: syncId,
			sourceConnectionId: defaultConnection.id,
			targetConnectionId: defaultConnection.id,
			status: "running",
			total: 1,
			completed: 0,
			failed: 0,
			conflicts: 0,
			progress: 0,
			createdAt: now,
			updatedAt: now,
		});

		// 同步只读期静默跳过，不抛错且不清理节点和物理对象
		await expect(runTrashCleanup(deps)).resolves.toBeUndefined();

		const [stillThere] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, expiredId));
		expect(stillThere).toBeTruthy();
		expect(storage.hasObject(defaultConnection.id, objectKey)).toBe(true);

		// 同步结束后，再次执行 cleanup.trash 应清除过期节点、物理对象与缩略图
		await db
			.update(syncTasks)
			.set({ status: "completed", updatedAt: new Date() })
			.where(eq(syncTasks.id, syncId));

		await runTrashCleanup(deps);

		const [afterPurge] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, expiredId));
		expect(afterPurge).toBeUndefined();
		expect(storage.hasObject(defaultConnection.id, objectKey)).toBe(false);
		expect(storage.removedThumbnails).toContain(expiredId);
	});

	it("Worker archive.zip 与 archive.extract 经 handleWorkerJob 分发完成打包与解压", async () => {
		expect(
			(
				await app.request(`/webdav/${testRootName}/`, {
					method: "MKCOL",
					headers: { Authorization: authHeader },
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(`/webdav/${testRootName}/bundle/`, {
					method: "MKCOL",
					headers: { Authorization: authHeader },
				})
			).status,
		).toBe(201);
		expect(
			(
				await app.request(`/webdav/${testRootName}/bundle/note.txt`, {
					method: "PUT",
					headers: {
						Authorization: authHeader,
						"Content-Length": String(Buffer.byteLength("zip-payload")),
					},
					body: "zip-payload",
				})
			).status,
		).toBe(201);

		const [rootFolderRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(eq(driveNodes.name, testRootName), isNull(driveNodes.deletedAt)),
			);
		const rootFolder = requireValue(rootFolderRow, "rootFolder");
		const [bundleFolderRow] = await db
			.select()
			.from(driveNodes)
			.where(
				and(
					eq(driveNodes.parentId, rootFolder.id),
					eq(driveNodes.name, "bundle"),
					isNull(driveNodes.deletedAt),
				),
			);
		const bundleFolder = requireValue(bundleFolderRow, "bundleFolder");

		const zipTaskId = `arc_zip_${randomUUID().replace(/-/g, "")}`;
		trackedArchiveTaskIds.add(zipTaskId);
		const now = new Date();
		await db.insert(archiveTasks).values({
			id: zipTaskId,
			userId: testUserId,
			type: "zip",
			status: "queued",
			name: "bundle.zip",
			parentId: rootFolder.id,
			nodeIds: [bundleFolder.id],
			progress: 0,
			createdAt: now,
			updatedAt: now,
		});

		await handleWorkerJob(deps, {
			name: "archive.zip",
			data: { taskId: zipTaskId },
		});

		const [zipTaskRow] = await db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.id, zipTaskId));
		expect(zipTaskRow?.status).toBe("completed");
		const zipResultNodeId = requireValue(
			zipTaskRow?.resultNodeId,
			"zipTaskRow.resultNodeId",
		);

		// 解压刚生成的 ZIP
		const extractTaskId = `arc_ext_${randomUUID().replace(/-/g, "")}`;
		trackedArchiveTaskIds.add(extractTaskId);
		await db.insert(archiveTasks).values({
			id: extractTaskId,
			userId: testUserId,
			type: "extract",
			status: "queued",
			name: "unpacked.zip",
			parentId: rootFolder.id,
			sourceNodeId: zipResultNodeId,
			progress: 0,
			createdAt: new Date(),
			updatedAt: new Date(),
		});

		await handleWorkerJob(deps, {
			name: "archive.extract",
			data: { taskId: extractTaskId },
		});

		const [extractTaskRow] = await db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.id, extractTaskId));
		expect(extractTaskRow?.status).toBe("completed");
		expect(extractTaskRow?.resultNodeId).toBeTruthy();

		const getExtracted = await app.request(
			`/webdav/${testRootName}/unpacked/bundle/note.txt`,
			{
				method: "GET",
				headers: { Authorization: authHeader },
			},
		);
		expect(getExtracted.status).toBe(200);
		expect(await getExtracted.text()).toBe("zip-payload");
	});

	it("Worker handleWorkerJob archive.extract 业务失败不抛错并把任务记为 failed", async () => {
		const folderId = `node_extract_biz_${randomUUID().replace(/-/g, "")}`;
		trackedNodeIds.add(folderId);
		const sourceNodeId = `node_extract_biz_src_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id: folderId,
			parentId: null,
			parentKey: "root",
			name: `extract-biz-${folderId}`,
			nameNormalized: `extract-biz-${folderId}`,
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
		// 源节点存在但没有活跃对象放置：解压执行按业务失败记为 failed，不向队列抛出。
		await db.insert(driveNodes).values({
			id: sourceNodeId,
			parentId: folderId,
			parentKey: folderId,
			name: "broken.zip",
			nameNormalized: "broken.zip",
			type: "file",
			size: 10,
			mimeType: "application/zip",
			extension: "zip",
			createdAt: now,
			updatedAt: now,
		});
		const taskId = `arc_ext_biz_${randomUUID().replace(/-/g, "")}`;
		trackedArchiveTaskIds.add(taskId);
		await db.insert(archiveTasks).values({
			id: taskId,
			userId: testUserId,
			type: "extract",
			status: "queued",
			name: "broken.zip",
			parentId: folderId,
			sourceNodeId,
			progress: 0,
			createdAt: now,
			updatedAt: now,
		});

		await expect(
			handleWorkerJob(deps, {
				name: "archive.extract",
				data: { taskId },
			}),
		).resolves.toBeUndefined();

		const [row] = await db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.id, taskId));
		expect(row?.status).toBe("failed");
		expect(row?.error).toBe("ZIP 文件内容不存在");
		expect(row?.resultNodeId).toBeNull();
		expect(row?.finishedAt).toBeTruthy();
		const childRows = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.parentId, folderId));
		expect(childRows.map((child) => child.id)).toEqual([sourceNodeId]);
	});

	it("Worker handleWorkerJob archive.extract 基础设施异常向上冒泡且任务不写成 failed", async () => {
		const folderId = `node_extract_infra_${randomUUID().replace(/-/g, "")}`;
		trackedNodeIds.add(folderId);
		const now = new Date();
		await db.insert(driveNodes).values({
			id: folderId,
			parentId: null,
			parentKey: "root",
			name: `extract-infra-${folderId}`,
			nameNormalized: `extract-infra-${folderId}`,
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
		const taskId = `arc_ext_infra_${randomUUID().replace(/-/g, "")}`;
		trackedArchiveTaskIds.add(taskId);
		await db.insert(archiveTasks).values({
			id: taskId,
			userId: testUserId,
			type: "extract",
			status: "queued",
			name: "infra.zip",
			parentId: folderId,
			sourceNodeId: `node_missing_${randomUUID().replace(/-/g, "")}`,
			progress: 0,
			createdAt: now,
			updatedAt: now,
		});

		// 注入数据库故障：读取归档任务正常，解析源节点（drive_nodes 查询）时抛基础设施异常。
		const failingDb = new Proxy(db, {
			get(target, prop) {
				if (prop === "select") {
					return (...args: unknown[]) => {
						const builder = Reflect.apply(
							target.select as (...a: unknown[]) => object,
							target,
							args,
						);
						return new Proxy(builder, {
							get(b, key) {
								if (key === "from") {
									return (table: unknown) => {
										if (table === driveNodes) {
											throw new Error("simulated db select failure");
										}
										return Reflect.apply(
											(b as { from: (t: unknown) => object }).from,
											b,
											[table],
										);
									};
								}
								const value = Reflect.get(b, key);
								return typeof value === "function" ? value.bind(b) : value;
							},
						});
					};
				}
				const value = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as Database;

		await expect(
			handleWorkerJob(
				{ ...deps, db: failingDb },
				{ name: "archive.extract", data: { taskId } },
			),
		).rejects.toThrow("simulated db select failure");

		const [row] = await db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.id, taskId));
		expect(row?.status).toBe("running");
		expect(row?.progress).toBe(5);
		expect(row?.error).toBeNull();
		expect(row?.resultNodeId).toBeNull();
		expect(row?.finishedAt).toBeNull();
		const childRows = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.parentId, folderId));
		expect(childRows).toHaveLength(0);
	});

	it("Worker handleWorkerJob archive.zip 业务失败不抛错并把任务记为 failed", async () => {
		const nodeId = `node_arc_biz_${randomUUID().replace(/-/g, "")}`;
		trackedNodeIds.add(nodeId);
		const now = new Date();
		await db.insert(driveNodes).values({
			id: nodeId,
			parentId: null,
			parentKey: "root",
			name: `missing-${nodeId}.txt`,
			nameNormalized: `missing-${nodeId}.txt`,
			type: "file",
			size: 5,
			mimeType: "text/plain",
			extension: "txt",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(objectPlacements).values({
			id: `plc_arc_biz_${randomUUID().replace(/-/g, "")}`,
			nodeId,
			connectionId: defaultConnection.id,
			objectKey: `missing-object-${randomUUID().slice(0, 8)}`,
			size: 5,
			status: "active",
			createdAt: now,
			updatedAt: now,
		});
		const taskId = `arc_biz_${randomUUID().replace(/-/g, "")}`;
		trackedArchiveTaskIds.add(taskId);
		await db.insert(archiveTasks).values({
			id: taskId,
			userId: testUserId,
			type: "zip",
			status: "queued",
			name: "business-fail.zip",
			parentId: null,
			nodeIds: [nodeId],
			progress: 0,
			createdAt: now,
			updatedAt: now,
		});

		await expect(
			handleWorkerJob(deps, {
				name: "archive.zip",
				data: { taskId },
			}),
		).resolves.toBeUndefined();

		const [row] = await db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.id, taskId));
		expect(row?.status).toBe("failed");
		expect(row?.error).toContain("对象不存在");
		expect(row?.resultNodeId).toBeNull();
		expect(row?.finishedAt).toBeTruthy();
	});

	it("Worker handleWorkerJob archive.zip 基础设施异常向上冒泡且任务不写成 failed", async () => {
		const nodeId = `node_arc_infra_${randomUUID().replace(/-/g, "")}`;
		trackedNodeIds.add(nodeId);
		const objectKey = `infra-source-${randomUUID().slice(0, 8)}.txt`;
		await storage
			.adapterFor(defaultConnection)
			.putObject(objectKey, Buffer.from("infra-payload", "utf8"), {
				contentType: "text/plain",
				contentLength: 13,
			});
		const now = new Date();
		await db.insert(driveNodes).values({
			id: nodeId,
			parentId: null,
			parentKey: "root",
			name: `infra-${nodeId}.txt`,
			nameNormalized: `infra-${nodeId}.txt`,
			type: "file",
			size: 13,
			mimeType: "text/plain",
			extension: "txt",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(objectPlacements).values({
			id: `plc_arc_infra_${randomUUID().replace(/-/g, "")}`,
			nodeId,
			connectionId: defaultConnection.id,
			objectKey,
			size: 13,
			status: "active",
			createdAt: now,
			updatedAt: now,
		});
		const taskId = `arc_infra_${randomUUID().replace(/-/g, "")}`;
		trackedArchiveTaskIds.add(taskId);
		await db.insert(archiveTasks).values({
			id: taskId,
			userId: testUserId,
			type: "zip",
			status: "queued",
			name: "infra-fail.zip",
			parentId: null,
			nodeIds: [nodeId],
			progress: 0,
			createdAt: now,
			updatedAt: now,
		});

		failNextPut = true;
		await expect(
			handleWorkerJob(deps, {
				name: "archive.zip",
				data: { taskId },
			}),
		).rejects.toMatchObject({ code: "object_write_failed" });

		const [row] = await db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.id, taskId));
		expect(row?.status).toBe("running");
		expect(row?.error).toBeNull();
		expect(row?.resultNodeId).toBeNull();
		expect(row?.finishedAt).toBeNull();
	});
});
