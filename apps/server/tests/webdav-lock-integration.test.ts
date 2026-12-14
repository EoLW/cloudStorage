import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { RedisPort } from "@cloudstorage/api/context";
import { normalizeNameKey } from "@cloudstorage/api/lib/names";
import { lockKey } from "@cloudstorage/api/webdav";
import {
	and,
	auditLogs,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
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
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";
import {
	createMemoryRedisPort,
	type MemoryRedisPort,
} from "./helpers/memory-redis";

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
	throw new Error("未配置 DATABASE_URL，无法运行 WebDAV 锁集成测试");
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

describe("WebDAV 锁端口接入（Hono + 内存 Services + 真实数据库）", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let redis: MemoryRedisPort;
	let deps: Services;
	let app: Hono;
	let testUserId: string;
	let davUsername: string;
	let davPassword: string;
	let davCredentialId: string;
	let authHeader: string;
	let testRootName: string;
	let rootId: string;

	const trackedNodeIds = new Set<string>();
	const trackedSyncTaskIds = new Set<string>();

	function buildServices(
		overrides: {
			redis?: RedisPort | null;
			redisClient?: Services["redisClient"];
		} = {},
	): Services {
		return {
			env: {
				DATABASE_URL: "",
				REDIS_URL: "",
				CORS_ORIGIN: "*",
				COOKIE_SECURE: "auto",
				BETTER_AUTH_SECRET: "test-secret-key-for-webdav-lock",
				STORAGE_ENCRYPTION_KEY: "test-encryption-key-for-webdav-lock",
				STORAGE_ROOT: storage.rootDir,
				NODE_ENV: "test",
				PORT: "3000",
				WEB_PORT: "3001",
				API_URL: "",
				API_INTERNAL_URL: "http://127.0.0.1:3000",
			},
			db,
			auth: {} as Services["auth"],
			storage,
			queue,
			mailer: {
				async send() {},
				async verify() {
					return { ok: true, message: "ok" };
				},
			} as unknown as Services["mailer"],
			redis: overrides.redis === undefined ? redis : overrides.redis,
			redisClient: overrides.redisClient ?? null,
			queueConnection: null as unknown as Services["queueConnection"],
			async close() {},
		};
	}

	function createWebdavApp(
		overrides: {
			redis?: RedisPort | null;
			redisClient?: Services["redisClient"];
		} = {},
	): Hono {
		const instance = new Hono();
		registerWebdav(instance, buildServices(overrides));
		return instance;
	}

	function lockRoot(suffix = ""): string {
		return `/webdav/${testRootName}${suffix}`;
	}

	function lockHeaders(
		extra: Record<string, string> = {},
	): Record<string, string> {
		return { Authorization: authHeader, ...extra };
	}

	async function putRequest(
		appInstance: Hono,
		path: string,
		content: string,
		extraHeaders: Record<string, string> = {},
	): Promise<Response> {
		return appInstance.request(path, {
			method: "PUT",
			headers: {
				Authorization: authHeader,
				"Content-Type": "text/plain",
				"Content-Length": String(Buffer.byteLength(content)),
				...extraHeaders,
			},
			body: content,
		});
	}

	async function insertFolder(
		parentId: string | null,
		name: string,
	): Promise<string> {
		const id = `node_lock_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id,
			parentId,
			parentKey: parentId ?? "root",
			name,
			nameNormalized: normalizeNameKey(name),
			type: "folder",
			size: 0,
			mimeType: null,
			checksum: null,
			createdAt: now,
			updatedAt: now,
		});
		trackedNodeIds.add(id);
		return id;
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
			const id = `conn_lock_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "锁集成测试默认连接",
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
		testUserId = `user_lock_${suffix}`;
		davUsername = `dav_lock_${suffix}`;
		davPassword = `pass_${randomUUID().replace(/-/g, "")}`;
		davCredentialId = `davcred_lock_${suffix}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "WebDAV 锁测试用户",
			email: `lock-test-${suffix}@example.local`,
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
			name: "Lock Integration Test",
			username: davUsername,
			passwordHash: await hashPassword(davPassword),
			createdAt: now,
		});
		authHeader = `Basic ${Buffer.from(`${davUsername}:${davPassword}`, "utf8").toString("base64")}`;
	});

	beforeEach(async () => {
		trackedNodeIds.clear();
		trackedSyncTaskIds.clear();
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		redis = createMemoryRedisPort();
		deps = buildServices();
		app = new Hono();
		registerWebdav(app, deps);
		testRootName = `dav-lock-${randomUUID().slice(0, 8)}`;
		rootId = await insertFolder(null, testRootName);
	});

	afterEach(async () => {
		if (trackedSyncTaskIds.size > 0) {
			await db
				.delete(syncTasks)
				.where(inArray(syncTasks.id, [...trackedSyncTaskIds]));
			trackedSyncTaskIds.clear();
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
		storage.clear();
		queue.clear();
		redis.clear();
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

	it("LOCK 返回 200 + Lock-Token + 锁 XML，超时夹在 60–3600 秒且缺省 1800", async () => {
		const cases = [
			{ name: "default.txt", timeout: undefined, seconds: 1800 },
			{ name: "min.txt", timeout: "Second-30", seconds: 60 },
			{ name: "max.txt", timeout: "Second-9999", seconds: 3600 },
			{ name: "mid.txt", timeout: "Second-600", seconds: 600 },
		];
		for (const item of cases) {
			const headers: Record<string, string> = {};
			if (item.timeout) headers.Timeout = item.timeout;
			const res = await app.request(lockRoot(`/${item.name}`), {
				method: "LOCK",
				headers: lockHeaders(headers),
			});
			expect(res.status, item.name).toBe(200);
			expect(res.headers.get("content-type")).toBe(
				"application/xml; charset=utf-8",
			);
			const lockTokenHeader = res.headers.get("lock-token");
			expect(lockTokenHeader).toMatch(/^<opaquelocktoken:[0-9a-f-]{36}>$/);
			const token = lockTokenHeader?.slice(1, -1) ?? "";
			const xml = await res.text();
			expect(xml).toContain("<D:lockdiscovery>");
			expect(xml).toContain(
				`<D:locktoken><D:href>${token}</D:href></D:locktoken>`,
			);
			expect(xml).toContain(`<D:timeout>Second-${item.seconds}</D:timeout>`);
			expect(xml).toContain(
				`<D:lockroot><D:href>/webdav/${testRootName}/${item.name}</D:href></D:lockroot>`,
			);
			const key = lockKey([testRootName, item.name]);
			expect(await redis.get(key)).toBe(token);
			const ttl = await redis.pttl(key);
			expect(ttl).toBeGreaterThan(item.seconds * 1000 - 5000);
			expect(ttl).toBeLessThanOrEqual(item.seconds * 1000);
		}
	});

	it("续期令牌不变且延长 TTL；令牌不符不得续期、原锁值与 TTL 不变", async () => {
		const path = lockRoot("/renew.txt");
		const key = lockKey([testRootName, "renew.txt"]);
		const first = await app.request(path, {
			method: "LOCK",
			headers: lockHeaders({ Timeout: "Second-120" }),
		});
		expect(first.status).toBe(200);
		const token = (first.headers.get("lock-token") ?? "").slice(1, -1);
		expect(token).toMatch(/^opaquelocktoken:/);
		const ttl1 = await redis.pttl(key);
		expect(ttl1).toBeGreaterThan(115_000);

		// 错误令牌：即使 Timeout 更大也不得续期或改值
		const wrong = await app.request(path, {
			method: "LOCK",
			headers: lockHeaders({
				If: "(<opaquelocktoken:00000000-0000-4000-8000-000000000000>)",
				Timeout: "Second-3600",
			}),
		});
		expect(wrong.status).toBe(423);
		expect(await wrong.text()).toBe("资源已被锁定");
		expect(await redis.get(key)).toBe(token);
		const ttlAfterWrong = await redis.pttl(key);
		expect(ttlAfterWrong).toBeLessThanOrEqual(ttl1);
		expect(ttlAfterWrong).toBeGreaterThan(110_000);

		// 正确令牌续期：令牌不变、TTL 重置为 300 秒
		const renewed = await app.request(path, {
			method: "LOCK",
			headers: lockHeaders({
				If: `(<${token}>)`,
				Timeout: "Second-300",
			}),
		});
		expect(renewed.status).toBe(200);
		expect(renewed.headers.get("lock-token")).toBe(`<${token}>`);
		const renewedXml = await renewed.text();
		expect(renewedXml).toContain(
			`<D:locktoken><D:href>${token}</D:href></D:locktoken>`,
		);
		expect(renewedXml).toContain("<D:timeout>Second-300</D:timeout>");
		expect(await redis.get(key)).toBe(token);
		const ttlAfterRenew = await redis.pttl(key);
		expect(ttlAfterRenew).toBeGreaterThan(295_000);
		expect(ttlAfterRenew).toBeLessThanOrEqual(300_000);
	});

	it("大小写与 Unicode NFC/NFD 等价路径映射同一锁键，可带令牌写入并解锁", async () => {
		const nfdName = "Cafe\u0301.txt";
		const nfcName = "Caf\u00e9.txt";
		const upperNfcName = nfcName.toUpperCase();
		const upperNfdName = nfdName.toUpperCase();
		const canonicalKey = `webdav:lock:${testRootName}/caf\u00e9.txt`;
		expect(lockKey([testRootName, nfdName])).toBe(canonicalKey);
		expect(lockKey([testRootName, upperNfcName])).toBe(canonicalKey);

		const lockRes = await app.request(
			lockRoot(`/${encodeURIComponent(nfdName)}`),
			{
				method: "LOCK",
				headers: lockHeaders({ Timeout: "Second-300" }),
			},
		);
		expect(lockRes.status).toBe(200);
		const token = (lockRes.headers.get("lock-token") ?? "").slice(1, -1);
		expect(redis.keys()).toEqual([canonicalKey]);
		expect(await redis.get(canonicalKey)).toBe(token);

		// 用 NFC 大写等价写法写入：命中同一把锁 → 423，且不落对象
		const blocked = await putRequest(
			app,
			lockRoot(`/${encodeURIComponent(upperNfcName)}`),
			"blocked",
		);
		expect(blocked.status).toBe(423);
		expect(await blocked.text()).toBe("资源已被锁定");
		expect(storage.listKeys(defaultConnection.id)).toEqual([]);

		// 带令牌写入成功
		const allowed = await putRequest(
			app,
			lockRoot(`/${encodeURIComponent(upperNfcName)}`),
			"allowed",
			{ If: `(<${token}>)` },
		);
		expect(allowed.status).toBe(201);
		expect(storage.listKeys(defaultConnection.id)).toHaveLength(1);

		// 用 NFD 大写等价写法解锁命中同一把锁
		const unlockRes = await app.request(
			lockRoot(`/${encodeURIComponent(upperNfdName)}`),
			{
				method: "UNLOCK",
				headers: lockHeaders({ "Lock-Token": `<${token}>` }),
			},
		);
		expect(unlockRes.status).toBe(204);
		expect(redis.keys()).toEqual([]);

		// 解锁后可无令牌写入（覆盖 → 204）
		const afterUnlock = await putRequest(
			app,
			lockRoot(`/${encodeURIComponent(nfcName.toLowerCase())}`),
			"after-unlock",
		);
		expect(afterUnlock.status).toBe(204);
	});

	it("已被锁定的路径：无令牌写入/删除返回 423，If 或 Lock-Token 匹配后放行", async () => {
		const path = lockRoot("/write.txt");
		const key = lockKey([testRootName, "write.txt"]);
		const lockRes = await app.request(path, {
			method: "LOCK",
			headers: lockHeaders(),
		});
		expect(lockRes.status).toBe(200);
		const token = (lockRes.headers.get("lock-token") ?? "").slice(1, -1);

		const conflictingLock = await app.request(path, {
			method: "LOCK",
			headers: lockHeaders(),
		});
		expect(conflictingLock.status).toBe(423);
		expect(await conflictingLock.text()).toBe("资源已被锁定");

		const blockedPut = await putRequest(app, path, "x");
		expect(blockedPut.status).toBe(423);
		expect(await blockedPut.text()).toBe("资源已被锁定");

		// 锁 423 优先于业务校验 404：目标文件尚不存在
		const blockedDelete = await app.request(path, {
			method: "DELETE",
			headers: lockHeaders(),
		});
		expect(blockedDelete.status).toBe(423);

		const putWithIf = await putRequest(app, path, "v1", {
			If: `(<${token}>)`,
		});
		expect(putWithIf.status).toBe(201);

		const putWithLockToken = await putRequest(app, path, "v2", {
			"Lock-Token": `<${token}>`,
		});
		expect(putWithLockToken.status).toBe(204);

		const wrongIfPut = await putRequest(app, path, "v3", {
			If: "(<opaquelocktoken:00000000-0000-4000-8000-000000000000>)",
		});
		expect(wrongIfPut.status).toBe(423);
		expect(await redis.get(key)).toBe(token);
	});

	it("UNLOCK 缺令牌 400、错令牌 409 且不释放，匹配令牌 204 后恢复可写", async () => {
		const path = lockRoot("/unlock.txt");
		const key = lockKey([testRootName, "unlock.txt"]);
		const lockRes = await app.request(path, {
			method: "LOCK",
			headers: lockHeaders(),
		});
		expect(lockRes.status).toBe(200);
		const token = (lockRes.headers.get("lock-token") ?? "").slice(1, -1);

		const missing = await app.request(path, {
			method: "UNLOCK",
			headers: lockHeaders(),
		});
		expect(missing.status).toBe(400);
		expect(await missing.text()).toBe("缺少 Lock-Token");

		const wrong = await app.request(path, {
			method: "UNLOCK",
			headers: lockHeaders({
				"Lock-Token": "<opaquelocktoken:00000000-0000-4000-8000-000000000000>",
			}),
		});
		expect(wrong.status).toBe(409);
		expect(await wrong.text()).toBe("锁令牌不匹配");
		expect(await redis.get(key)).toBe(token);

		// 错令牌后锁仍在：无令牌写入仍 423
		const stillBlocked = await putRequest(app, path, "x");
		expect(stillBlocked.status).toBe(423);

		const ok = await app.request(path, {
			method: "UNLOCK",
			headers: lockHeaders({ "Lock-Token": `<${token}>` }),
		});
		expect(ok.status).toBe(204);
		expect(await ok.text()).toBe("");
		expect(await redis.get(key)).toBeNull();

		const after = await putRequest(app, path, "free");
		expect(after.status).toBe(201);
	});

	it("写门顺序：只读窗口 403 先于 Redis 不可用 500；锁 423 先于业务 404", async () => {
		const syncId = `sync_lock_${randomUUID().replace(/-/g, "")}`;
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
		const noStoreApp = createWebdavApp({ redis: null, redisClient: null });
		const readonly = await putRequest(
			noStoreApp,
			lockRoot("/readonly.txt"),
			"x",
		);
		expect(readonly.status).toBe(403);
		expect(await readonly.text()).toBe("文件空间正在同步，暂时处于只读状态");

		await db.delete(syncTasks).where(eq(syncTasks.id, syncId));
		trackedSyncTaskIds.delete(syncId);
		const noStore = await putRequest(
			noStoreApp,
			lockRoot("/readonly.txt"),
			"x",
		);
		expect(noStore.status).toBe(500);
		expect(await noStore.text()).toBe(
			"Redis 不可用，无法安全执行 WebDAV 写操作",
		);

		// 锁 423 优先于业务校验 404
		const ghostPath = lockRoot("/ghost.txt");
		const lockRes = await app.request(ghostPath, {
			method: "LOCK",
			headers: lockHeaders(),
		});
		expect(lockRes.status).toBe(200);
		const token = (lockRes.headers.get("lock-token") ?? "").slice(1, -1);
		const deleteMissing = await app.request(ghostPath, {
			method: "DELETE",
			headers: lockHeaders(),
		});
		expect(deleteMissing.status).toBe(423);
		const deleteWithToken = await app.request(ghostPath, {
			method: "DELETE",
			headers: lockHeaders({ If: `(<${token}>)` }),
		});
		expect(deleteWithToken.status).toBe(404);
		expect(await deleteWithToken.text()).toBe("资源不存在");
	});

	it("锁存储不可用（redis 与 redisClient 均为空）：LOCK/UNLOCK/五个写方法返回 500 且不落库", async () => {
		const noStoreApp = createWebdavApp({ redis: null, redisClient: null });
		const lock = await noStoreApp.request(lockRoot("/nolock.txt"), {
			method: "LOCK",
			headers: lockHeaders(),
		});
		expect(lock.status).toBe(500);
		expect(await lock.text()).toBe("Redis 不可用，无法提供 WebDAV 锁");

		const unlock = await noStoreApp.request(lockRoot("/nolock.txt"), {
			method: "UNLOCK",
			headers: lockHeaders({
				"Lock-Token": "<opaquelocktoken:any>",
			}),
		});
		expect(unlock.status).toBe(500);
		expect(await unlock.text()).toBe("Redis 不可用，无法释放 WebDAV 锁");

		const writeCases: {
			method: string;
			path: string;
			headers?: Record<string, string>;
			body?: string;
		}[] = [
			{
				method: "PUT",
				path: lockRoot("/put.txt"),
				headers: { "Content-Length": "1" },
				body: "x",
			},
			{ method: "MKCOL", path: lockRoot("/mkcol") },
			{ method: "DELETE", path: lockRoot("/put.txt") },
			{
				method: "COPY",
				path: lockRoot("/src.txt"),
				headers: {
					Destination: `http://localhost${lockRoot("/copy.txt")}`,
				},
			},
			{
				method: "MOVE",
				path: lockRoot("/src.txt"),
				headers: {
					Destination: `http://localhost${lockRoot("/move.txt")}`,
				},
			},
		];
		for (const item of writeCases) {
			const res = await noStoreApp.request(item.path, {
				method: item.method,
				headers: lockHeaders(item.headers ?? {}),
				...(item.body === undefined ? {} : { body: item.body }),
			});
			expect(res.status, item.method).toBe(500);
			expect(await res.text()).toBe("Redis 不可用，无法安全执行 WebDAV 写操作");
		}

		// 不静默放行：没有创建任何子节点或对象
		const children = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(
				and(eq(driveNodes.parentId, rootId), isNull(driveNodes.deletedAt)),
			);
		expect(children).toEqual([]);
		expect(storage.listKeys(defaultConnection.id)).toEqual([]);
	});

	it("锁存储存在但操作失败时返回 500 文案，不静默放行", async () => {
		const failingRedis: RedisPort = {
			async ping() {
				return false;
			},
			async get() {
				throw new Error("redis down");
			},
			async set() {
				throw new Error("redis down");
			},
			async setNx() {
				throw new Error("redis down");
			},
			async del() {
				throw new Error("redis down");
			},
			async incr() {
				throw new Error("redis down");
			},
			async pexpire() {
				throw new Error("redis down");
			},
			async pttl() {
				throw new Error("redis down");
			},
		};
		const failingApp = createWebdavApp({
			redis: failingRedis,
			redisClient: null,
		});

		const lock = await failingApp.request(lockRoot("/fail-lock.txt"), {
			method: "LOCK",
			headers: lockHeaders(),
		});
		expect(lock.status).toBe(500);
		expect(await lock.text()).toBe("Redis 不可用，无法提供 WebDAV 锁");

		const unlock = await failingApp.request(lockRoot("/fail-lock.txt"), {
			method: "UNLOCK",
			headers: lockHeaders({
				"Lock-Token": "<opaquelocktoken:any>",
			}),
		});
		expect(unlock.status).toBe(500);
		expect(await unlock.text()).toBe("Redis 不可用，无法释放 WebDAV 锁");

		const put = await putRequest(failingApp, lockRoot("/fail-put.txt"), "x");
		expect(put.status).toBe(500);
		expect(await put.text()).toBe("Redis 不可用，无法校验 WebDAV 锁");

		const children = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(
				and(eq(driveNodes.parentId, rootId), isNull(driveNodes.deletedAt)),
			);
		expect(children).toEqual([]);
		expect(storage.listKeys(defaultConnection.id)).toEqual([]);
	});
});
