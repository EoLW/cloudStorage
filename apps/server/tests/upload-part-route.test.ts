import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { RedisPort } from "@cloudstorage/api/context";
import { createUploadTaskModule } from "@cloudstorage/api/uploads";
import { createAuth, hashAuthPassword } from "@cloudstorage/auth";
import {
	account,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	type StorageConnectionRow,
	storageConnections,
	syncTasks,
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

import { createApp } from "../src/app";
import type { Services } from "../src/services";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

const TEST_SECRET = "chunk-route-test-better-auth-secret-key-0123456789";
const TEST_ENCRYPTION_KEY = "chunk-route-test-storage-encryption-key-0123";
const TEST_PASSWORD = "ChunkRoute!123";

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
	throw new Error("未配置 DATABASE_URL，无法运行分片路由测试");
}

const memoryRedis: RedisPort = {
	async ping() {
		return true;
	},
	async get() {
		return null;
	},
	async set() {},
	async setNx() {
		return true;
	},
	async del() {},
	async incr() {
		return 1;
	},
	async pexpire() {},
	async pttl() {
		return -1;
	},
};

describe("data plane part route", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let testUserId: string;
	let testUsername: string;
	let otherUserId: string;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let tempRootDir: string;
	let rootId: string;
	let app: ReturnType<typeof createApp>;
	let cookie: string;
	const trackedTaskIds = new Set<string>();
	const trackedSyncTaskIds = new Set<string>();
	const taskLeases = new Map<string, string>();

	function buildServices(): Services {
		const env = {
			NODE_ENV: "test",
			PORT: "3000",
			WEB_PORT: "3001",
			BETTER_AUTH_SECRET: TEST_SECRET,
			CORS_ORIGIN: "*",
			COOKIE_SECURE: "auto",
			API_URL: "",
			API_INTERNAL_URL: "http://127.0.0.1:3000",
			DATABASE_URL: resolveDatabaseUrl(),
			REDIS_URL: "redis://127.0.0.1:6379",
			STORAGE_ROOT: storage.rootDir,
			STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
		};
		return {
			env,
			db,
			auth: createAuth(env, db),
			redis: memoryRedis,
			redisClient: null,
			queue,
			queueConnection: null as unknown as Services["queueConnection"],
			mailer: {
				async send() {},
				async verify() {
					return { ok: true, message: "ok" };
				},
			} as unknown as Services["mailer"],
			storage,
			async close() {},
		};
	}

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		const tag = randomUUID().replace(/-/g, "").slice(0, 12);
		testUserId = `usr_chunkroute_${tag}`;
		// 用户名受插件 3–32 字符限制，登录 identifier 也用它。
		testUsername = `cr_${tag}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "Chunk Route Admin",
			email: `${testUsername}@example.test`,
			emailVerified: true,
			username: testUsername,
			displayUsername: testUsername,
			role: "founder",
			mustChangePassword: false,
			disabled: false,
			createdAt: now,
			updatedAt: now,
		});
		otherUserId = `usr_chunkother_${tag}`;
		await db.insert(user).values({
			id: otherUserId,
			name: "Other Admin",
			email: `other_${tag}@example.test`,
			emailVerified: true,
			username: `other_${tag}`,
			displayUsername: `other_${tag}`,
			role: "admin",
			mustChangePassword: false,
			disabled: false,
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(account).values({
			id: `acc_${randomUUID().replace(/-/g, "")}`,
			accountId: testUserId,
			providerId: "credential",
			userId: testUserId,
			password: await hashAuthPassword(TEST_PASSWORD),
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
					id: `conn_chunkroute_${randomUUID().replace(/-/g, "")}`,
					name: "分片路由测试默认连接",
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
		await db.delete(uploadTasks).where(eq(uploadTasks.userId, otherUserId));
		await db.delete(user).where(eq(user.id, testUserId));
		await db.delete(user).where(eq(user.id, otherUserId));
		if (createdDefaultConnection && defaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-chunkroute-"));
		storage = createMemoryStorageService(tempRootDir);
		queue = createMemoryQueuePort();
		trackedTaskIds.clear();
		trackedSyncTaskIds.clear();
		taskLeases.clear();
		app = createApp(buildServices());

		const login = await app.request("http://localhost:3000/rpc/auth/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				json: { identifier: testUsername, password: TEST_PASSWORD },
			}),
		});
		expect(login.status).toBe(200);
		const cookies = login.headers.getSetCookie?.() ?? [];
		cookie = cookies.map((item) => item.split(";")[0]).join("; ");

		rootId = `node_chunkroute_${randomUUID().replace(/-/g, "")}`;
		const rootName = `__chunk_route_${rootId}__`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id: rootId,
			parentId: null,
			parentKey: "root",
			name: rootName,
			nameNormalized: rootName.toLowerCase(),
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
		if (trackedSyncTaskIds.size > 0) {
			await db
				.delete(syncTasks)
				.where(inArray(syncTasks.id, [...trackedSyncTaskIds]));
		}
		await db.delete(driveNodes).where(eq(driveNodes.id, rootId));
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	async function creatingTask(size: number) {
		const module = createUploadTaskModule({
			db,
			storage,
			queue,
			now: () => new Date(),
		});
		const result = await module.create({
			userId: testUserId,
			actorName: "Chunk Route Admin",
			parentId: rootId,
			name: "route-chunk.txt",
			size,
			mimeType: "text/plain",
			conflict: "keepBoth",
		});
		if (result.skipped) throw new Error("expected a task");
		trackedTaskIds.add(result.task.id);
		return { module, taskId: result.task.id };
	}

	async function uploadingTask(size: number) {
		const { module, taskId } = await creatingTask(size);
		const lease = await module.acquireLease({ taskId, userId: testUserId });
		if (!lease.leaseId) throw new Error("租约获取失败");
		taskLeases.set(taskId, lease.leaseId);
		return { module, taskId, leaseId: lease.leaseId };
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

	function tempPath(taskId: string) {
		return join(storage.rootDir, ".uploads", `${taskId}.part`);
	}

	async function chunk(
		taskId: string,
		offset: number,
		body: Uint8Array,
		headers: Record<string, string> = {},
	) {
		const leaseId = taskLeases.get(taskId);
		return app.request(
			`http://localhost:3000/data/uploads/${taskId}/chunks?offset=${offset}`,
			{
				method: "POST",
				headers: {
					cookie,
					"content-type": "application/octet-stream",
					...(leaseId ? { "x-upload-lease": leaseId } : {}),
					...headers,
				},
				body,
			},
		);
	}

	it("成功写入返回当前进度与完成标记，并把字节落到临时文件", async () => {
		const { taskId } = await uploadingTask(11);
		const payload = Buffer.from("hello world", "utf8");
		const checksum = createHash("sha256").update(payload).digest("hex");
		const response = await chunk(taskId, 0, payload, {
			"content-length": String(payload.length),
			"x-chunk-checksum": checksum,
		});
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			uploadedBytes: 11,
			completed: true,
		});
		expect(await readFile(tempPath(taskId))).toEqual(payload);
		expect((await taskRow(taskId)).status).toBe("uploading");
	});

	it("缺少租约标识返回 403 租约失效，且不落盘", async () => {
		const { taskId } = await uploadingTask(4);
		const response = await app.request(
			`http://localhost:3000/data/uploads/${taskId}/chunks?offset=0`,
			{
				method: "POST",
				headers: {
					cookie,
					"content-type": "application/octet-stream",
					"content-length": "4",
				},
				body: Buffer.from("abcd", "utf8"),
			},
		);
		expect(response.status).toBe(403);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe("lease_lost");
		expect(existsSync(tempPath(taskId))).toBe(false);
		expect(Number((await taskRow(taskId)).uploadedBytes)).toBe(0);
	});

	it("租约标识不符返回 403 租约失效，正确租约仍可继续写入", async () => {
		const { taskId } = await uploadingTask(4);
		const wrong = await chunk(taskId, 0, Buffer.from("abcd", "utf8"), {
			"content-length": "4",
			"x-upload-lease": "lease-another-tab",
		});
		expect(wrong.status).toBe(403);
		const body = (await wrong.json()) as { error: string };
		expect(body.error).toBe("lease_lost");
		expect(existsSync(tempPath(taskId))).toBe(false);
		expect(Number((await taskRow(taskId)).uploadedBytes)).toBe(0);

		const ok = await chunk(taskId, 0, Buffer.from("abcd", "utf8"), {
			"content-length": "4",
		});
		expect(ok.status).toBe(200);
		await expect(ok.json()).resolves.toEqual({
			uploadedBytes: 4,
			completed: true,
		});
	});

	it("暂停的任务写分片返回 409 状态码与稳定错误码，且状态不变", async () => {
		const { module, taskId } = await uploadingTask(4);
		await module.pause({ taskId, userId: testUserId });

		const response = await chunk(taskId, 0, Buffer.from("abcd", "utf8"), {
			"content-length": "4",
		});
		expect(response.status).toBe(409);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe("status_not_allowed");
		expect((await taskRow(taskId)).status).toBe("paused");
		expect(existsSync(tempPath(taskId))).toBe(false);
	});

	it("只读窗口返回 403，且临时数据没有增长", async () => {
		const { taskId } = await uploadingTask(4);
		const syncId = `syn_${randomUUID().replace(/-/g, "")}`;
		trackedSyncTaskIds.add(syncId);
		await db.insert(syncTasks).values({
			id: syncId,
			sourceConnectionId: defaultConnection.id,
			targetConnectionId: defaultConnection.id,
			status: "running",
		});

		const response = await chunk(taskId, 0, Buffer.from("abcd", "utf8"), {
			"content-length": "4",
		});
		expect(response.status).toBe(403);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe("read_only");
		expect(existsSync(tempPath(taskId))).toBe(false);
		expect(Number((await taskRow(taskId)).uploadedBytes)).toBe(0);
	});

	it("超过声明大小返回 400 且不落盘", async () => {
		const { taskId } = await uploadingTask(8);
		const response = await chunk(
			taskId,
			0,
			Buffer.from("hello world!", "utf8"),
			{
				"content-length": "12",
			},
		);
		expect(response.status).toBe(400);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe("invalid_part");
		expect(existsSync(tempPath(taskId))).toBe(false);
	});

	it("偏移落后时按 200 返回当前进度（幂等）", async () => {
		const { taskId } = await uploadingTask(10);
		await chunk(taskId, 0, Buffer.from("12345", "utf8"), {
			"content-length": "5",
		});

		const replay = await chunk(taskId, 0, Buffer.from("12345", "utf8"), {
			"content-length": "5",
		});
		expect(replay.status).toBe(200);
		await expect(replay.json()).resolves.toEqual({
			uploadedBytes: 5,
			completed: false,
		});
		expect(await readFile(tempPath(taskId), "utf8")).toBe("12345");
	});

	it("偏移跳跃返回 409 偏移错位", async () => {
		const { taskId } = await uploadingTask(10);
		const response = await chunk(taskId, 5, Buffer.from("12345", "utf8"), {
			"content-length": "5",
		});
		expect(response.status).toBe(409);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe("offset_conflict");
	});

	it("临时数据缺失返回 409 数据缺失并提示重新开始", async () => {
		const { taskId } = await uploadingTask(10);
		await chunk(taskId, 0, Buffer.from("12345", "utf8"), {
			"content-length": "5",
		});
		await rm(tempPath(taskId), { force: true });

		const response = await chunk(taskId, 5, Buffer.from("67890", "utf8"), {
			"content-length": "5",
		});
		expect(response.status).toBe(409);
		const body = (await response.json()) as { error: string; message: string };
		expect(body.error).toBe("temp_missing");
		expect(body.message).toContain("重新开始");
	});

	it("未登录的分片请求返回 401", async () => {
		const { taskId } = await uploadingTask(4);
		const response = await app.request(
			`http://localhost:3000/data/uploads/${taskId}/chunks?offset=0`,
			{ method: "POST", body: Buffer.from("abcd", "utf8") },
		);
		expect(response.status).toBe(401);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe("UNAUTHORIZED");
		expect(existsSync(tempPath(taskId))).toBe(false);
	});

	it("偏移不合法返回 400 分片无效", async () => {
		const { taskId } = await uploadingTask(4);
		const response = await app.request(
			`http://localhost:3000/data/uploads/${taskId}/chunks?offset=abc`,
			{
				method: "POST",
				headers: { cookie, "content-type": "application/octet-stream" },
				body: Buffer.from("abcd", "utf8"),
			},
		);
		expect(response.status).toBe(400);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe("invalid_part");
		expect(existsSync(tempPath(taskId))).toBe(false);
	});

	it("不存在的任务返回 404 task_not_found", async () => {
		const response = await chunk("upl_missing", 0, Buffer.from("abcd", "utf8"));
		expect(response.status).toBe(404);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe("task_not_found");
	});

	it("别人的任务返回 404 forbidden，不泄露任务是否存在", async () => {
		const foreignTaskId = `upl_foreign_${randomUUID().replace(/-/g, "")}`;
		trackedTaskIds.add(foreignTaskId);
		const now = new Date();
		await db.insert(uploadTasks).values({
			id: foreignTaskId,
			userId: otherUserId,
			parentId: null,
			connectionId: defaultConnection.id,
			name: "foreign.txt",
			nameNormalized: "foreign.txt",
			size: 4,
			uploadedBytes: 0,
			status: "uploading",
			mode: "local",
			chunkSize: 4 * 1024 * 1024,
			conflictPolicy: "keepBoth",
			createdAt: now,
			updatedAt: now,
		});

		const response = await chunk(
			foreignTaskId,
			0,
			Buffer.from("abcd", "utf8"),
			{ "content-length": "4" },
		);
		expect(response.status).toBe(404);
		const body = (await response.json()) as { error: string; message: string };
		expect(body.error).toBe("forbidden");
		expect(body.message).toContain("无权操作");
		expect(existsSync(tempPath(foreignTaskId))).toBe(false);
	});
});
