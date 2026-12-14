import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { ApiUser, RedisPort } from "@cloudstorage/api/context";
import type { FileSpace } from "@cloudstorage/api/file-space";
import {
	DOMAIN_ERROR_STATUS,
	gone,
	httpStatusForDomainError,
	notFound,
} from "@cloudstorage/api/lib/errors";
import { normalizeNameKey } from "@cloudstorage/api/lib/names";
import {
	createWebdavProtocolHandler,
	type LockStore,
	type WebdavRequestContext,
} from "@cloudstorage/api/webdav";
import { createAuth, hashAuthPassword } from "@cloudstorage/auth";
import {
	account,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	shareLinks,
	storageConnections,
	user,
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";
import { ORPCError } from "@orpc/server";
import unzipper from "unzipper";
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
import { createUserContext } from "../src/context";
import type { Services } from "../src/services";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

const TEST_SECRET = "error-status-test-better-auth-secret-key-0123456789";
const TEST_ENCRYPTION_KEY = "error-status-test-storage-encryption-key-0123";
const TEST_PASSWORD = "ErrorStatus!123";
const TEST_USER_NAME = "错误状态测试管理员";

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
	throw new Error("未配置 DATABASE_URL，无法运行错误状态用例");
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

const fakeLockStore: LockStore = {
	async get() {
		return null;
	},
	async setIfAbsent() {
		return true;
	},
	async compareAndRenew() {
		return true;
	},
	async compareAndDelete() {
		return true;
	},
};

const stubAuth = {
	api: {
		getSession: async () => null,
	},
} as unknown as Services["auth"];

async function errorBody(response: Response) {
	return (await response.json()) as { error: string; message: string };
}

/** 读取 ZIP 响应：返回按归档顺序排列的条目名与文本内容（目录条 content 为空串）。 */
async function readZipEntries(response: Response) {
	const buffer = Buffer.from(await response.arrayBuffer());
	const directory = await unzipper.Open.buffer(buffer);
	const entries: { path: string; content: string }[] = [];
	for (const file of directory.files) {
		entries.push({
			path: file.path,
			content:
				file.type === "Directory" ? "" : (await file.buffer()).toString("utf8"),
		});
	}
	return entries;
}

describe("共享领域错误状态表", () => {
	it("所有标准领域错误码映射到约定状态，GONE 为 410", () => {
		const expected: Record<string, number> = {
			BAD_REQUEST: 400,
			UNAUTHORIZED: 401,
			FORBIDDEN: 403,
			NOT_FOUND: 404,
			CONFLICT: 409,
			GONE: 410,
			TOO_MANY_REQUESTS: 429,
			INTERNAL_SERVER_ERROR: 500,
		};
		for (const [code, status] of Object.entries(expected)) {
			expect(
				DOMAIN_ERROR_STATUS[code as keyof typeof DOMAIN_ERROR_STATUS],
			).toBe(status);
			expect(httpStatusForDomainError(code)).toBe(status);
		}
	});

	it("未知码、空码、大小写不符码与上传专属码统一回退 500", () => {
		for (const code of [
			"METHOD_NOT_SUPPORTED",
			"UPLOAD_LEASE_LOST",
			"lease_lost",
			"generated",
			"",
			"gone",
			"not_found",
			"toString",
			"constructor",
			"__proto__",
		]) {
			expect(httpStatusForDomainError(code), code).toBe(500);
		}
	});

	it("gone() 返回 ORPCError(GONE) 且保留默认/自定义文案与 data", () => {
		const fallback = gone();
		expect(fallback).toBeInstanceOf(ORPCError);
		expect(fallback.code).toBe("GONE");
		expect(fallback.message).toBe("资源已删除");

		const custom = gone("文件已被删除", { nodeId: "node-1" });
		expect(custom.code).toBe("GONE");
		expect(custom.message).toBe("文件已被删除");
		expect(custom.data).toEqual({ nodeId: "node-1" });
	});
});

describe("错误状态两入口一致性（真实 PostgreSQL + 内存端口）", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let testUserId: string;
	let testUsername: string;
	let apiUser: ApiUser;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let deps: Services;
	let tempRootDir: string;
	let rootId: string;
	let rootName: string;
	let cookie: string;
	let failStorageRead = false;
	let app: ReturnType<typeof createApp>;
	const trackedNodeIds = new Set<string>();

	function buildServices(
		overrides: { db?: Database; auth?: Services["auth"] } = {},
	): Services {
		const activeDb = overrides.db ?? db;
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
			db: activeDb,
			auth: overrides.auth ?? createAuth(env, activeDb),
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

	/**
	 * 包一层可开关的存储适配器：打开开关后 statObject/getObject 抛出普通 Error，
	 * 模拟存储适配器故障，用来验证文件数据面未知错误统一为 500 且不泄漏内部细节。
	 */
	function wrapFailingStorage(raw: MemoryStorageService): MemoryStorageService {
		return {
			...raw,
			adapterFor(connection) {
				const inner = raw.adapterFor(connection);
				return {
					...inner,
					async statObject(key) {
						if (failStorageRead) {
							throw new Error("simulated storage adapter failure");
						}
						return inner.statObject(key);
					},
					async getObject(key, range) {
						if (failStorageRead) {
							throw new Error("simulated storage adapter failure");
						}
						return inner.getObject(key, range);
					},
					putObject: inner.putObject.bind(inner),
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

	async function insertNode(input: {
		parentId: string | null;
		name: string;
		type: "file" | "folder";
		size?: number;
		mimeType?: string | null;
		checksum?: string | null;
		deletedAt?: Date | null;
	}): Promise<string> {
		const id = `node_errstat_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id,
			parentId: input.parentId,
			parentKey: input.parentId ?? "root",
			name: input.name,
			nameNormalized: normalizeNameKey(input.name),
			type: input.type,
			size: input.size ?? 0,
			mimeType: input.mimeType ?? (input.type === "file" ? "text/plain" : null),
			extension: input.type === "file" ? ".txt" : null,
			checksum: input.checksum ?? null,
			deletedAt: input.deletedAt ?? null,
			createdAt: now,
			updatedAt: now,
		});
		trackedNodeIds.add(id);
		return id;
	}

	async function insertPlacement(
		nodeId: string,
		input: { objectKey?: string; size?: number; checksum?: string | null } = {},
	): Promise<void> {
		const now = new Date();
		await db.insert(objectPlacements).values({
			id: `pal_errstat_${randomUUID().replace(/-/g, "")}`,
			nodeId,
			connectionId: defaultConnection.id,
			objectKey: input.objectKey ?? `objects/${nodeId}`,
			size: input.size ?? 0,
			checksum: input.checksum ?? null,
			status: "active",
			createdAt: now,
			updatedAt: now,
		});
	}

	async function insertShare(nodeId: string) {
		const id = `shr_errstat_${randomUUID().replace(/-/g, "")}`;
		const token = randomUUID().replace(/-/g, "");
		const now = new Date();
		await db.insert(shareLinks).values({
			id,
			nodeId,
			tokenHash: sha256Hex(token),
			createdAt: now,
			updatedAt: now,
		});
		return { id, token };
	}

	async function dataRequest(
		path: string,
		init: RequestInit = {},
	): Promise<Response> {
		return app.request(`http://localhost:3000${path}`, {
			...init,
			headers: { cookie, ...(init.headers ?? {}) },
		});
	}

	function webdavContext(): WebdavRequestContext {
		const context = createUserContext({
			deps,
			user: apiUser,
			headers: new Headers(),
			ip: "127.0.0.1",
			requestId: "error-status-test",
		});
		return { ...context, user: apiUser };
	}

	function buildWebdavHandler(
		fileSpace: Partial<FileSpace> = {},
	): ReturnType<typeof createWebdavProtocolHandler> {
		return createWebdavProtocolHandler({
			lockStore: fakeLockStore,
			createFileSpace: () =>
				({
					isWritable: async () => true,
					...fileSpace,
				}) as unknown as FileSpace,
			audit: async () => undefined,
			streamFile: async () => new Response(null, { status: 200 }),
		});
	}

	function webdavRequest(
		handler: ReturnType<typeof createWebdavProtocolHandler>,
		path: string,
		init: RequestInit & { method: string },
	): Promise<Response> {
		return handler(
			new Request(`http://localhost${path}`, init),
			webdavContext(),
		);
	}

	/** 让 /data/shares 路由内部的数据库查询抛出指定错误，用来验证 shareErrorResponse。 */
	function shareAppThrowing(error: unknown): ReturnType<typeof createApp> {
		const failingDb = {
			select() {
				throw error;
			},
		} as unknown as Database;
		return createApp(buildServices({ db: failingDb, auth: stubAuth }));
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
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id: `conn_errstat_${randomUUID().replace(/-/g, "")}`,
					name: "错误状态测试默认连接",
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

		const tag = randomUUID().replace(/-/g, "").slice(0, 12);
		testUserId = `usr_errstat_${tag}`;
		testUsername = `es_${tag}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: TEST_USER_NAME,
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
		await db.insert(account).values({
			id: `acc_${randomUUID().replace(/-/g, "")}`,
			accountId: testUserId,
			providerId: "credential",
			userId: testUserId,
			password: await hashAuthPassword(TEST_PASSWORD),
			createdAt: now,
			updatedAt: now,
		});
		apiUser = {
			id: testUserId,
			name: TEST_USER_NAME,
			email: `${testUsername}@example.test`,
			emailVerified: true,
			username: testUsername,
			displayUsername: testUsername,
			role: "founder",
			mustChangePassword: false,
			disabled: false,
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
		};
	});

	afterAll(async () => {
		await db.delete(shareLinks).where(eq(shareLinks.createdById, testUserId));
		await db.delete(account).where(eq(account.userId, testUserId));
		await db.delete(user).where(eq(user.id, testUserId));
		if (createdDefaultConnection && defaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		failStorageRead = false;
		trackedNodeIds.clear();
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-errstat-"));
		storage = wrapFailingStorage(createMemoryStorageService(tempRootDir));
		queue = createMemoryQueuePort();
		deps = buildServices();
		app = createApp(deps);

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

		rootId = `node_errstat_root_${randomUUID().replace(/-/g, "")}`;
		rootName = `__errstat_${rootId}__`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id: rootId,
			parentId: null,
			parentKey: "root",
			name: rootName,
			nameNormalized: normalizeNameKey(rootName),
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
		trackedNodeIds.add(rootId);
	});

	afterEach(async () => {
		failStorageRead = false;
		const ids = [...trackedNodeIds];
		if (ids.length > 0) {
			await db.delete(shareLinks).where(inArray(shareLinks.nodeId, ids));
			await db
				.delete(objectPlacements)
				.where(inArray(objectPlacements.nodeId, ids));
			await db.delete(driveNodes).where(inArray(driveNodes.id, ids));
		}
		trackedNodeIds.clear();
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	describe("WebDAV 入口（直调协议处理器 + 抛错端口）", () => {
		it("fileSpace 端口抛 gone() 时 MKCOL 返回 410 纯文本", async () => {
			const defaultGone = buildWebdavHandler({
				createFolder: async () => {
					throw gone();
				},
			});
			const res = await webdavRequest(
				defaultGone,
				`/webdav/errstat-${randomUUID()}`,
				{ method: "MKCOL" },
			);
			expect(res.status).toBe(410);
			expect(res.headers.get("content-type")).toBe("text/plain; charset=UTF-8");
			expect(await res.text()).toBe("资源已删除");

			const customGone = buildWebdavHandler({
				createFolder: async () => {
					throw gone("文件已被删除");
				},
			});
			const customRes = await webdavRequest(
				customGone,
				`/webdav/errstat-${randomUUID()}`,
				{ method: "MKCOL" },
			);
			expect(customRes.status).toBe(410);
			expect(await customRes.text()).toBe("文件已被删除");
		});

		it("PUT 写方法抛 gone() 时同样返回 410 纯文本", async () => {
			const handler = buildWebdavHandler({
				commitFile: async () => {
					throw gone("文件已被移入回收站");
				},
			});
			const res = await webdavRequest(
				handler,
				`/webdav/${rootName}/put-${randomUUID()}.txt`,
				{
					method: "PUT",
					headers: {
						"content-type": "text/plain",
						"content-length": "3",
					},
					body: "abc",
				},
			);
			expect(res.status).toBe(410);
			expect(await res.text()).toBe("文件已被移入回收站");
		});

		it("未知 ORPC 码与非 ORPC 错误统一 500 纯文本", async () => {
			const cases: Array<{ name: string; error: unknown; body: string }> = [
				{
					name: "未知 ORPC 码",
					error: new ORPCError("METHOD_NOT_SUPPORTED", {
						message: "不支持的领域操作",
					}),
					body: "不支持的领域操作",
				},
				{
					name: "上传专属语义码不被 WebDAV 特判",
					error: new ORPCError("UPLOAD_LEASE_LOST", {
						message: "租约失效语义不应被 WebDAV 识别",
					}),
					body: "租约失效语义不应被 WebDAV 识别",
				},
				{
					name: "普通 Error",
					error: new Error("数据库连接中断"),
					body: "数据库连接中断",
				},
				{
					name: "空消息 Error",
					error: new Error(""),
					body: "服务器内部错误",
				},
				{
					name: "非 Error 抛出值",
					error: "not-an-error",
					body: "服务器内部错误",
				},
			];
			for (const testCase of cases) {
				const handler = buildWebdavHandler({
					createFolder: async () => {
						throw testCase.error;
					},
				});
				const res = await webdavRequest(
					handler,
					`/webdav/errstat-${randomUUID()}`,
					{ method: "MKCOL" },
				);
				expect(res.status, testCase.name).toBe(500);
				expect(res.headers.get("content-type"), testCase.name).toBe(
					"text/plain; charset=UTF-8",
				);
				expect(await res.text(), testCase.name).toBe(testCase.body);
			}
		});

		it("既有 BAD_REQUEST/CONFLICT 等映射与 UNAUTHORIZED 认证挑战保持不变", async () => {
			const cases: Array<{
				name: string;
				error: unknown;
				status: number;
				body: string;
				contentType: string;
				challenge?: string;
			}> = [
				{
					name: "BAD_REQUEST",
					error: new ORPCError("BAD_REQUEST", { message: "名称不合法" }),
					status: 400,
					body: "名称不合法",
					contentType: "text/plain; charset=UTF-8",
				},
				{
					name: "UNAUTHORIZED",
					error: new ORPCError("UNAUTHORIZED", { message: "原消息被丢弃" }),
					status: 401,
					body: "需要 WebDAV 认证",
					contentType: "text/plain; charset=utf-8",
					challenge: 'Basic realm="CloudStorage WebDAV", charset="UTF-8"',
				},
				{
					name: "FORBIDDEN",
					error: new ORPCError("FORBIDDEN", { message: "禁止写入" }),
					status: 403,
					body: "禁止写入",
					contentType: "text/plain; charset=UTF-8",
				},
				{
					name: "NOT_FOUND",
					error: new ORPCError("NOT_FOUND", { message: "对象不存在" }),
					status: 404,
					body: "对象不存在",
					contentType: "text/plain; charset=UTF-8",
				},
				{
					name: "CONFLICT",
					error: new ORPCError("CONFLICT", { message: "存在冲突" }),
					status: 409,
					body: "存在冲突",
					contentType: "text/plain; charset=UTF-8",
				},
				{
					name: "TOO_MANY_REQUESTS",
					error: new ORPCError("TOO_MANY_REQUESTS", { message: "太快了" }),
					status: 429,
					body: "太快了",
					contentType: "text/plain; charset=UTF-8",
				},
				{
					name: "INTERNAL_SERVER_ERROR",
					error: new ORPCError("INTERNAL_SERVER_ERROR", {
						message: "内部故障",
					}),
					status: 500,
					body: "内部故障",
					contentType: "text/plain; charset=UTF-8",
				},
			];
			for (const testCase of cases) {
				const handler = buildWebdavHandler({
					createFolder: async () => {
						throw testCase.error;
					},
				});
				const res = await webdavRequest(
					handler,
					`/webdav/errstat-${randomUUID()}`,
					{ method: "MKCOL" },
				);
				expect(res.status, testCase.name).toBe(testCase.status);
				expect(res.headers.get("content-type"), testCase.name).toBe(
					testCase.contentType,
				);
				if (testCase.challenge) {
					expect(res.headers.get("www-authenticate"), testCase.name).toBe(
						testCase.challenge,
					);
				}
				expect(await res.text(), testCase.name).toBe(testCase.body);
			}
		});
	});

	describe("文件数据面入口（createApp + 登录 Cookie）", () => {
		it("软删文件按 ID 读取内容与下载均返回 410 JSON GONE", async () => {
			const deletedFileId = await insertNode({
				parentId: rootId,
				name: "已删除文件.txt",
				type: "file",
				deletedAt: new Date(),
			});

			const content = await dataRequest(`/data/nodes/${deletedFileId}/content`);
			expect(content.status).toBe(410);
			expect(content.headers.get("content-type")).toContain("application/json");
			await expect(errorBody(content)).resolves.toEqual({
				error: "GONE",
				message: "资源已删除",
			});

			const download = await dataRequest(
				`/data/nodes/${deletedFileId}/download`,
			);
			expect(download.status).toBe(410);
			await expect(errorBody(download)).resolves.toEqual({
				error: "GONE",
				message: "资源已删除",
			});
		});

		it("不存在的节点按 ID 读取返回 404 JSON 且保留原有文案", async () => {
			const content = await dataRequest(
				`/data/nodes/node_missing_${randomUUID()}/content`,
			);
			expect(content.status).toBe(404);
			await expect(errorBody(content)).resolves.toEqual({
				error: "NOT_FOUND",
				message: "文件不存在",
			});

			const download = await dataRequest(
				`/data/nodes/node_missing_${randomUUID()}/download`,
			);
			expect(download.status).toBe(404);
			await expect(errorBody(download)).resolves.toEqual({
				error: "NOT_FOUND",
				message: "文件不存在",
			});
		});

		it("活跃文件夹走内容路由返回 400 JSON，活跃文件无 placement 返回 404 JSON", async () => {
			const folderId = await insertNode({
				parentId: rootId,
				name: "普通文件夹",
				type: "folder",
			});
			const folderRes = await dataRequest(`/data/nodes/${folderId}/content`);
			expect(folderRes.status).toBe(400);
			await expect(errorBody(folderRes)).resolves.toEqual({
				error: "BAD_REQUEST",
				message: "该节点不是文件",
			});

			const fileId = await insertNode({
				parentId: rootId,
				name: "无对象文件.txt",
				type: "file",
			});
			const noPlacement = await dataRequest(`/data/nodes/${fileId}/content`);
			expect(noPlacement.status).toBe(404);
			await expect(errorBody(noPlacement)).resolves.toEqual({
				error: "NOT_FOUND",
				message: "文件不存在",
			});
		});

		it("活跃文件按 ID 读取仍返回 200，成功路径不受错误映射改造影响", async () => {
			const fileId = await insertNode({
				parentId: rootId,
				name: "正常文件.txt",
				type: "file",
				size: 11,
			});
			const objectKey = `objects/${fileId}`;
			await storage
				.adapterFor(defaultConnection)
				.putObject(objectKey, Buffer.from("hello world", "utf8"));
			await insertPlacement(fileId, { objectKey, size: 11 });

			const res = await dataRequest(`/data/nodes/${fileId}/content`);
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/plain");
			expect(await res.text()).toBe("hello world");
		});

		it("存储适配器抛未知错误时内容路由返回 500 JSON 且不泄漏内部细节", async () => {
			const fileId = await insertNode({
				parentId: rootId,
				name: "读取故障.txt",
				type: "file",
				size: 5,
			});
			await insertPlacement(fileId, { size: 5 });
			failStorageRead = true;

			const res = await dataRequest(`/data/nodes/${fileId}/content`);
			expect(res.status).toBe(500);
			expect(res.headers.get("content-type")).toContain("application/json");
			const body = await errorBody(res);
			expect(body).toEqual({
				error: "INTERNAL_SERVER_ERROR",
				message: "服务器处理请求失败",
			});
			expect(JSON.stringify(body)).not.toContain("simulated");
			expect(JSON.stringify(body)).not.toContain("storage adapter");
		});

		it("文件夹 ZIP：软删文件夹 410、不存在 404、活跃文件 400", async () => {
			const deletedFolderId = await insertNode({
				parentId: rootId,
				name: "已删除文件夹",
				type: "folder",
				deletedAt: new Date(),
			});
			const deletedRes = await dataRequest(
				`/data/folders/${deletedFolderId}/zip`,
			);
			expect(deletedRes.status).toBe(410);
			await expect(errorBody(deletedRes)).resolves.toEqual({
				error: "GONE",
				message: "资源已删除",
			});

			const missingRes = await dataRequest(
				`/data/folders/node_missing_${randomUUID()}/zip`,
			);
			expect(missingRes.status).toBe(404);
			await expect(errorBody(missingRes)).resolves.toEqual({
				error: "NOT_FOUND",
				message: "文件夹不存在",
			});

			const activeFileId = await insertNode({
				parentId: rootId,
				name: "不是文件夹.txt",
				type: "file",
			});
			const notFolderRes = await dataRequest(
				`/data/folders/${activeFileId}/zip`,
			);
			expect(notFolderRes.status).toBe(400);
			await expect(errorBody(notFolderRes)).resolves.toEqual({
				error: "BAD_REQUEST",
				message: "该节点不是文件夹",
			});
		});

		it("/data/download：缺 ids 400；仅软删项 410 GONE；无活跃项且不存在 404；仅活跃项正常打包", async () => {
			const missingIds = await dataRequest("/data/download");
			expect(missingIds.status).toBe(400);
			await expect(errorBody(missingIds)).resolves.toEqual({
				error: "BAD_REQUEST",
				message: "缺少下载项目",
			});

			const deletedFileId = await insertNode({
				parentId: rootId,
				name: "待下载已删除.txt",
				type: "file",
				deletedAt: new Date(),
			});
			const deletedOnly = await dataRequest(
				`/data/download?ids=${deletedFileId}`,
			);
			expect(deletedOnly.status).toBe(410);
			expect(deletedOnly.headers.get("content-type")).toContain(
				"application/json",
			);
			await expect(errorBody(deletedOnly)).resolves.toEqual({
				error: "GONE",
				message: "资源已删除",
			});

			const absent = await dataRequest(
				`/data/download?ids=node_missing_${randomUUID()}`,
			);
			expect(absent.status).toBe(404);
			await expect(errorBody(absent)).resolves.toEqual({
				error: "NOT_FOUND",
				message: "下载内容不存在",
			});

			// 混合活跃项 + 已软删项：只要存在已软删节点就统一 410，不静默丢弃已删除项。
			const mixed = await dataRequest(
				`/data/download?ids=${deletedFileId},${rootId}`,
			);
			expect(mixed.status).toBe(410);
			expect(mixed.headers.get("content-type")).toContain("application/json");
			await expect(errorBody(mixed)).resolves.toEqual({
				error: "GONE",
				message: "资源已删除",
			});

			// 仅活跃项（可混合不存在的 id）仍正常打包 200。
			const activeOnly = await dataRequest(
				`/data/download?ids=${rootId},node_missing_${randomUUID()}`,
			);
			expect(activeOnly.status).toBe(200);
			expect(activeOnly.headers.get("content-type")).toContain(
				"application/zip",
			);
			await activeOnly.arrayBuffer();
		});

		it("ZIP 成功路径：文件夹 ZIP、/data/download 与分享 ZIP 保留根目录条目与命名，缺放置条目跳过", async () => {
			const folderId = await insertNode({
				parentId: rootId,
				name: "打包目录",
				type: "folder",
			});
			const fileA = await insertNode({
				parentId: folderId,
				name: "a.txt",
				type: "file",
				size: 2,
			});
			const objectKeyA = `objects/${fileA}`;
			await storage
				.adapterFor(defaultConnection)
				.putObject(objectKeyA, Buffer.from("aa"));
			await insertPlacement(fileA, { objectKey: objectKeyA, size: 2 });
			const nestedFolderId = await insertNode({
				parentId: folderId,
				name: "子目录",
				type: "folder",
			});
			const nestedFile = await insertNode({
				parentId: nestedFolderId,
				name: "b.txt",
				type: "file",
				size: 2,
			});
			const objectKeyB = `objects/${nestedFile}`;
			await storage
				.adapterFor(defaultConnection)
				.putObject(objectKeyB, Buffer.from("bb"));
			await insertPlacement(nestedFile, { objectKey: objectKeyB, size: 2 });
			// 无活跃放置的文件条目跳过且不进入 ZIP，其余内容仍完成打包。
			const orphanId = await insertNode({
				parentId: folderId,
				name: "缺放置.txt",
				type: "file",
			});
			const expectedEntries = [
				{ path: "打包目录/", content: "" },
				{ path: "打包目录/a.txt", content: "aa" },
				{ path: "打包目录/子目录/b.txt", content: "bb" },
			];

			const folderRes = await dataRequest(`/data/folders/${folderId}/zip`);
			expect(folderRes.status).toBe(200);
			expect(folderRes.headers.get("content-type")).toContain(
				"application/zip",
			);
			expect(folderRes.headers.get("content-disposition")).toContain(
				encodeURIComponent("打包目录.zip"),
			);
			expect(await readZipEntries(folderRes)).toEqual(expectedEntries);

			const downloadRes = await dataRequest(
				`/data/download?ids=${folderId},${orphanId}`,
			);
			expect(downloadRes.status).toBe(200);
			expect(downloadRes.headers.get("content-type")).toContain(
				"application/zip",
			);
			expect(downloadRes.headers.get("content-disposition")).toContain(
				"download.zip",
			);
			expect(await readZipEntries(downloadRes)).toEqual(expectedEntries);

			const share = await insertShare(folderId);
			const shareRes = await dataRequest(
				`/data/shares/${share.token}/zip?nodeId=${folderId}`,
			);
			expect(shareRes.status).toBe(200);
			expect(shareRes.headers.get("content-type")).toContain("application/zip");
			expect(shareRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
			expect(shareRes.headers.get("content-disposition")).toContain(
				encodeURIComponent("打包目录.zip"),
			);
			expect(await readZipEntries(shareRes)).toEqual(expectedEntries);
		});

		it("ZIP 读取失败：文件夹 ZIP、/data/download 与分享 ZIP 返回 500 JSON 且不泄漏内部细节", async () => {
			const folderId = await insertNode({
				parentId: rootId,
				name: "读取故障目录",
				type: "folder",
			});
			const fileId = await insertNode({
				parentId: folderId,
				name: "坏文件.txt",
				type: "file",
				size: 5,
			});
			const objectKey = `objects/${fileId}`;
			await storage
				.adapterFor(defaultConnection)
				.putObject(objectKey, Buffer.from("hello"));
			await insertPlacement(fileId, { objectKey, size: 5 });
			const share = await insertShare(folderId);
			failStorageRead = true;

			const responses = await Promise.all([
				dataRequest(`/data/folders/${folderId}/zip`),
				dataRequest(`/data/download?ids=${folderId}`),
				dataRequest(`/data/shares/${share.token}/zip?nodeId=${folderId}`),
			]);
			for (const res of responses) {
				expect(res.status).toBe(500);
				expect(res.headers.get("content-type")).toContain("application/json");
				const body = await errorBody(res);
				expect(body).toEqual({
					error: "INTERNAL_SERVER_ERROR",
					message: "服务器处理请求失败",
				});
				expect(JSON.stringify(body)).not.toContain("simulated");
				expect(JSON.stringify(body)).not.toContain("storage adapter");
			}
		});

		it("缩略图：软删节点 410、缺失 404 既有文案、活跃节点 200", async () => {
			const thumbDir = join(tempRootDir, ".thumbnails");
			await mkdir(thumbDir, { recursive: true });

			// 软删节点即使缩略图文件仍在也返回 410。
			const deletedId = await insertNode({
				parentId: rootId,
				name: "已删除缩略图.txt",
				type: "file",
				deletedAt: new Date(),
			});
			await writeFile(join(thumbDir, `${deletedId}.webp`), "stale-thumb");
			const deletedRes = await dataRequest(
				`/data/nodes/${deletedId}/thumbnail`,
			);
			expect(deletedRes.status).toBe(410);
			expect(deletedRes.headers.get("content-type")).toContain(
				"application/json",
			);
			await expect(errorBody(deletedRes)).resolves.toEqual({
				error: "GONE",
				message: "资源已删除",
			});

			// 活跃节点缩略图缺失 → 404 既有文案。
			const activeId = await insertNode({
				parentId: rootId,
				name: "活跃缩略图.txt",
				type: "file",
			});
			const missingRes = await dataRequest(`/data/nodes/${activeId}/thumbnail`);
			expect(missingRes.status).toBe(404);
			await expect(errorBody(missingRes)).resolves.toEqual({
				error: "NOT_FOUND",
				message: "缩略图不存在",
			});

			// 不存在的节点同样按缩略图缺失 404。
			const absentRes = await dataRequest(
				`/data/nodes/node_missing_${randomUUID()}/thumbnail`,
			);
			expect(absentRes.status).toBe(404);
			await expect(errorBody(absentRes)).resolves.toEqual({
				error: "NOT_FOUND",
				message: "缩略图不存在",
			});

			// 活跃节点已有缩略图 → 200 image/webp。
			await writeFile(join(thumbDir, `${activeId}.webp`), "thumb-bytes");
			const ok = await dataRequest(`/data/nodes/${activeId}/thumbnail`);
			expect(ok.status).toBe(200);
			expect(ok.headers.get("content-type")).toBe("image/webp");
			expect(await ok.text()).toBe("thumb-bytes");
		});

		it("缩略图意外错误返回 500 JSON 且不泄漏内部细节", async () => {
			const nodeId = await insertNode({
				parentId: rootId,
				name: "缩略图故障.txt",
				type: "file",
			});
			// 让根路径含 NUL：stat 抛出非 ENOENT 的意外错误（ERR_INVALID_ARG_VALUE）。
			(storage as { rootDir: string }).rootDir = "bad\0root";
			const res = await dataRequest(`/data/nodes/${nodeId}/thumbnail`);
			expect(res.status).toBe(500);
			expect(res.headers.get("content-type")).toContain("application/json");
			const text = await res.text();
			expect(JSON.parse(text)).toEqual({
				error: "INTERNAL_SERVER_ERROR",
				message: "服务器处理请求失败",
			});
			expect(text).not.toContain("ERR_INVALID_ARG_VALUE");
			expect(text).not.toContain("bad");
		});

		it("/data/shares：失效链接与软删目标仍为 404 NOT_FOUND", async () => {
			const invalidRes = await dataRequest(
				`/data/shares/invalid-${randomUUID()}`,
			);
			expect(invalidRes.status).toBe(404);
			await expect(errorBody(invalidRes)).resolves.toEqual({
				error: "NOT_FOUND",
				message: "分享链接不存在或已失效",
			});

			const fileId = await insertNode({
				parentId: rootId,
				name: "分享目标.txt",
				type: "file",
			});
			const share = await insertShare(fileId);
			await db
				.update(driveNodes)
				.set({ deletedAt: new Date() })
				.where(eq(driveNodes.id, fileId));

			const deletedTarget = await dataRequest(`/data/shares/${share.token}`);
			expect(deletedTarget.status).toBe(404);
			await expect(errorBody(deletedTarget)).resolves.toEqual({
				error: "NOT_FOUND",
				message: "分享内容不存在",
			});
		});

		it("/data/shares：非 ORPC 未知错误返回 500 JSON 且用 fallback 文案、不泄漏内部细节", async () => {
			const res = await shareAppThrowing(
				new Error("simulated share db outage"),
			).request("http://localhost:3000/data/shares/any-token");
			expect(res.status).toBe(500);
			expect(res.headers.get("content-type")).toContain("application/json");
			const body = await errorBody(res);
			expect(body).toEqual({
				error: "INTERNAL_SERVER_ERROR",
				message: "分享链接不存在或已失效",
			});
			expect(JSON.stringify(body)).not.toContain("simulated");
		});

		it("/data/shares：ORPC GONE 映射 410、未知码 500（而非旧 404）、NOT_FOUND 保持 404", async () => {
			const cases: Array<{
				name: string;
				error: unknown;
				status: number;
				body: { error: string; message: string };
			}> = [
				{
					name: "GONE",
					error: gone("分享内容已删除"),
					status: 410,
					body: { error: "GONE", message: "分享内容已删除" },
				},
				{
					name: "未知 ORPC 码",
					error: new ORPCError("SOME_UNKNOWN_CODE", {
						message: "未知领域码",
					}),
					status: 500,
					body: { error: "SOME_UNKNOWN_CODE", message: "未知领域码" },
				},
				{
					name: "NOT_FOUND",
					error: notFound("分享内容不存在"),
					status: 404,
					body: { error: "NOT_FOUND", message: "分享内容不存在" },
				},
			];
			for (const testCase of cases) {
				const res = await shareAppThrowing(testCase.error).request(
					"http://localhost:3000/data/shares/any-token",
				);
				expect(res.status, testCase.name).toBe(testCase.status);
				expect(res.headers.get("content-type"), testCase.name).toContain(
					"application/json",
				);
				await expect(errorBody(res), testCase.name).resolves.toEqual(
					testCase.body,
				);
			}
		});
	});

	describe("两入口一致性", () => {
		it("同一未知错误在 WebDAV 与文件数据面均为 500，响应体形状各自保留", async () => {
			const fileId = await insertNode({
				parentId: rootId,
				name: "一致性未知错误.txt",
				type: "file",
				size: 1,
			});
			await insertPlacement(fileId, { size: 1 });
			failStorageRead = true;
			const dataRes = await dataRequest(`/data/nodes/${fileId}/content`);
			expect(dataRes.status).toBe(500);
			expect(dataRes.headers.get("content-type")).toContain("application/json");
			await expect(errorBody(dataRes)).resolves.toEqual({
				error: "INTERNAL_SERVER_ERROR",
				message: "服务器处理请求失败",
			});

			const webdavHandler = buildWebdavHandler({
				createFolder: async () => {
					throw new Error("共享适配器故障");
				},
			});
			const webdavRes = await webdavRequest(
				webdavHandler,
				`/webdav/errstat-${randomUUID()}`,
				{ method: "MKCOL" },
			);
			expect(webdavRes.status).toBe(500);
			expect(webdavRes.headers.get("content-type")).toBe(
				"text/plain; charset=UTF-8",
			);
			expect(await webdavRes.text()).toBe("共享适配器故障");
		});

		it("已删除资源：文件数据面按 ID 为 410，WebDAV 注入 GONE 为 410，按路径仍为 404（R1）", async () => {
			const deletedFileId = await insertNode({
				parentId: rootId,
				name: "一致性已删除.txt",
				type: "file",
				deletedAt: new Date(),
			});
			const dataRes = await dataRequest(`/data/nodes/${deletedFileId}/content`);
			expect(dataRes.status).toBe(410);
			await expect(errorBody(dataRes)).resolves.toEqual({
				error: "GONE",
				message: "资源已删除",
			});

			const webdavGone = buildWebdavHandler({
				createFolder: async () => {
					throw gone();
				},
			});
			const goneRes = await webdavRequest(
				webdavGone,
				`/webdav/errstat-${randomUUID()}`,
				{ method: "MKCOL" },
			);
			expect(goneRes.status).toBe(410);
			expect(goneRes.headers.get("content-type")).toBe(
				"text/plain; charset=UTF-8",
			);
			expect(await goneRes.text()).toBe("资源已删除");

			// R1：软删节点不在 WebDAV 命名空间内，按路径仍按找不到处理为 404，不改为 410。
			const resolveHandler = buildWebdavHandler();
			const pathRes = await webdavRequest(
				resolveHandler,
				`/webdav/${rootName}/${encodeURIComponent("一致性已删除.txt")}`,
				{ method: "DELETE" },
			);
			expect(pathRes.status).toBe(404);
			expect(await pathRes.text()).toBe("资源不存在");
		});
	});
});
