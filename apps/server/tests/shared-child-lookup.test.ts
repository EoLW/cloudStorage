import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { RedisPort } from "@cloudstorage/api/context";
import { normalizeNameKey } from "@cloudstorage/api/lib/names";
import {
	findActiveChildByName,
	getChildren,
} from "@cloudstorage/api/lib/nodes";
import {
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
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
	vi,
} from "vitest";

import type { Services } from "../src/services";
import { registerWebdav } from "../src/webdav";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

vi.mock("@cloudstorage/api/lib/nodes", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@cloudstorage/api/lib/nodes")>();
	return {
		...actual,
		findActiveChildByName: vi.fn(actual.findActiveChildByName),
		getChildren: vi.fn(actual.getChildren),
	};
});

const lookupMock = vi.mocked(findActiveChildByName);
const childrenMock = vi.mocked(getChildren);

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
	throw new Error("未配置 DATABASE_URL，无法运行共享子节点查询集成测试");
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

type InsertNodeInput = {
	parentId: string | null;
	name: string;
	type: "file" | "folder";
	deletedAt?: Date | null;
	size?: number;
	mimeType?: string | null;
	extension?: string | null;
	checksum?: string | null;
};

async function insertDriveNode(
	db: Database,
	tracked: Set<string>,
	input: InsertNodeInput,
): Promise<string> {
	const id = `node_lookup_${randomUUID().replace(/-/g, "")}`;
	const timestamp = new Date();
	await db.insert(driveNodes).values({
		id,
		parentId: input.parentId,
		parentKey: input.parentId ?? "root",
		name: input.name,
		nameNormalized: normalizeNameKey(input.name),
		type: input.type,
		size: input.size ?? 0,
		mimeType: input.mimeType ?? null,
		extension: input.extension ?? null,
		checksum: input.checksum ?? null,
		deletedAt: input.deletedAt ?? null,
		createdAt: timestamp,
		updatedAt: timestamp,
	});
	tracked.add(id);
	return id;
}

describe("共享按名查活跃子节点查询", () => {
	let db: Database;
	let testRootId: string;
	let testRootName: string;
	const trackedNodeIds = new Set<string>();

	const insertNode = (input: InsertNodeInput) =>
		insertDriveNode(db, trackedNodeIds, input);

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
	});

	afterAll(async () => {
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		trackedNodeIds.clear();
		testRootName = `lookup-root-${randomUUID().slice(0, 8)}`;
		testRootId = await insertNode({
			parentId: null,
			name: testRootName,
			type: "folder",
		});
	});

	afterEach(async () => {
		const roots = [...trackedNodeIds];
		if (roots.length === 0) return;
		const allIds = await collectSubtreeIds(db, roots);
		await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
		trackedNodeIds.clear();
	});

	it("按父节点与名称命中活跃子节点", async () => {
		const folderId = await insertNode({
			parentId: testRootId,
			name: "Reports",
			type: "folder",
		});
		const fileId = await insertNode({
			parentId: testRootId,
			name: "Report.TXT",
			type: "file",
		});
		const nestedId = await insertNode({
			parentId: folderId,
			name: "nested.txt",
			type: "file",
		});

		const foundFile = await findActiveChildByName(db, testRootId, "Report.TXT");
		expect(foundFile).toMatchObject({
			id: fileId,
			parentId: testRootId,
			name: "Report.TXT",
			type: "file",
		});
		expect((await findActiveChildByName(db, testRootId, "Reports"))?.id).toBe(
			folderId,
		);
		expect((await findActiveChildByName(db, folderId, "nested.txt"))?.id).toBe(
			nestedId,
		);
	});

	it("大小写等价的名称命中同一节点", async () => {
		const fileId = await insertNode({
			parentId: testRootId,
			name: "Report.TXT",
			type: "file",
		});
		for (const variant of ["report.txt", "REPORT.TXT", "rEpOrT.tXt"]) {
			expect((await findActiveChildByName(db, testRootId, variant))?.id).toBe(
				fileId,
			);
		}
	});

	it("首尾空白等价的名称命中同一节点", async () => {
		const fileId = await insertNode({
			parentId: testRootId,
			name: "Trim.txt",
			type: "file",
		});
		for (const variant of ["Trim.txt ", " Trim.txt", " trim.txt "]) {
			expect((await findActiveChildByName(db, testRootId, variant))?.id).toBe(
				fileId,
			);
		}
	});

	it("Unicode 等价（NFC/NFD）的名称命中同一节点", async () => {
		const storedName = "Café-报告.txt";
		const decomposedName = "Cafe\u0301-报告.txt";
		expect(storedName).toBe(storedName.normalize("NFC"));
		expect(decomposedName).not.toBe(storedName);
		const fileId = await insertNode({
			parentId: testRootId,
			name: storedName,
			type: "file",
		});
		for (const variant of [
			storedName,
			decomposedName,
			decomposedName.toUpperCase(),
		]) {
			expect((await findActiveChildByName(db, testRootId, variant))?.id).toBe(
				fileId,
			);
		}
	});

	it("名称不存在或父节点不匹配时返回 null", async () => {
		const rootOnlyName = `RootOnly-${randomUUID().slice(0, 8)}.txt`;
		const rootOnlyId = await insertNode({
			parentId: null,
			name: rootOnlyName,
			type: "file",
		});
		const fileId = await insertNode({
			parentId: testRootId,
			name: "Exists.txt",
			type: "file",
		});
		const otherFolderId = await insertNode({
			parentId: testRootId,
			name: "Other",
			type: "folder",
		});

		expect(
			await findActiveChildByName(db, testRootId, "Missing.txt"),
		).toBeNull();
		expect(
			(await findActiveChildByName(db, testRootId, "Exists.txt"))?.id,
		).toBe(fileId);
		expect(
			await findActiveChildByName(db, otherFolderId, "Exists.txt"),
		).toBeNull();
		expect((await findActiveChildByName(db, null, rootOnlyName))?.id).toBe(
			rootOnlyId,
		);
		expect(
			await findActiveChildByName(db, testRootId, rootOnlyName),
		).toBeNull();
	});

	it("已删除节点不计入，同名活跃节点仍能命中", async () => {
		const name = "Ghost.txt";
		await insertNode({
			parentId: testRootId,
			name,
			type: "file",
			deletedAt: new Date(),
		});
		expect(await findActiveChildByName(db, testRootId, name)).toBeNull();

		// 唯一索引仅约束活跃行，同名活跃节点可以在已删除节点存在时创建并命中。
		const activeId = await insertNode({
			parentId: testRootId,
			name,
			type: "file",
		});
		expect((await findActiveChildByName(db, testRootId, name))?.id).toBe(
			activeId,
		);
	});

	it("查询限定在指定父节点下，不返回其他父节点的同名子节点", async () => {
		const folderA = await insertNode({
			parentId: testRootId,
			name: "A",
			type: "folder",
		});
		const folderB = await insertNode({
			parentId: testRootId,
			name: "B",
			type: "folder",
		});
		const fileId = await insertNode({
			parentId: folderA,
			name: "same.txt",
			type: "file",
		});
		expect((await findActiveChildByName(db, folderA, "same.txt"))?.id).toBe(
			fileId,
		);
		expect(await findActiveChildByName(db, folderB, "same.txt")).toBeNull();
		expect(await findActiveChildByName(db, testRootId, "same.txt")).toBeNull();
	});
});

describe("WebDAV 路径解析使用共享子节点查询", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let redis: RedisPort;
	let testUserId: string;
	let davCredentialId: string;
	let authHeader: string;
	let app: Hono;
	let deps: Services;
	let testRootId: string;
	let testRootName: string;
	const trackedNodeIds = new Set<string>();

	const insertNode = (input: InsertNodeInput) =>
		insertDriveNode(db, trackedNodeIds, input);

	function buildServices(): Services {
		return {
			env: {
				DATABASE_URL: "",
				REDIS_URL: "",
				CORS_ORIGIN: "*",
				COOKIE_SECURE: "auto",
				BETTER_AUTH_SECRET: "test-secret-key-for-shared-lookup",
				STORAGE_ENCRYPTION_KEY: "test-encryption-key-for-shared-lookup",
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
			const id = `conn_lookuptest_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "共享查询测试默认连接",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			const row = inserted[0];
			if (!row) throw new Error("无法创建默认存储连接");
			defaultConnection = row;
			createdDefaultConnection = true;
		}

		const suffix = randomUUID().slice(0, 8);
		testUserId = `user_lookuptest_${suffix}`;
		const davUsername = `dav_lookup_${suffix}`;
		const davPassword = `pass_${randomUUID().replace(/-/g, "")}`;
		davCredentialId = `davcred_lookup_${suffix}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "共享查询测试用户",
			email: `lookup-test-${suffix}@example.local`,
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
			name: "Lookup Test",
			username: davUsername,
			passwordHash: await hashPassword(davPassword),
			createdAt: now,
		});
		authHeader = `Basic ${Buffer.from(`${davUsername}:${davPassword}`, "utf8").toString("base64")}`;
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

	beforeEach(async () => {
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		redis = createMemoryRedisPort();
		deps = buildServices();
		app = new Hono();
		registerWebdav(app, deps);
		trackedNodeIds.clear();
		lookupMock.mockClear();
		childrenMock.mockClear();
		testRootName = `DavLookup-${randomUUID().slice(0, 8)}`;
		testRootId = await insertNode({
			parentId: null,
			name: testRootName,
			type: "folder",
		});
	});

	afterEach(async () => {
		const roots = [...trackedNodeIds];
		if (roots.length > 0) {
			const allIds = await collectSubtreeIds(db, roots);
			await db
				.delete(objectPlacements)
				.where(inArray(objectPlacements.nodeId, allIds));
			await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
		}
		trackedNodeIds.clear();
	});

	it("GET 逐段按名解析大小写与 Unicode 等价路径，不拉取整层子节点", async () => {
		const docsId = await insertNode({
			parentId: testRootId,
			name: "Docs",
			type: "folder",
		});
		const fileId = await insertNode({
			parentId: docsId,
			name: "Café.txt",
			type: "file",
			size: 5,
			mimeType: "text/plain",
			extension: "txt",
			checksum: "cafe-checksum",
		});
		const objectKey = `lookup/${randomUUID().replace(/-/g, "")}.txt`;
		await storage
			.adapterFor(defaultConnection)
			.putObject(objectKey, Buffer.from("hello"), {
				contentType: "text/plain",
				contentLength: 5,
			});
		await db.insert(objectPlacements).values({
			id: `plc_lookup_${randomUUID().replace(/-/g, "")}`,
			nodeId: fileId,
			connectionId: defaultConnection.id,
			objectKey,
			size: 5,
			checksum: "cafe-checksum",
			status: "active",
			createdAt: new Date(),
			updatedAt: new Date(),
		});

		const requestedRoot = testRootName.toLowerCase();
		const requestedFolder = "docs";
		const requestedFile = "CAFE\u0301.TXT";
		const url = `/webdav/${encodeURIComponent(requestedRoot)}/${encodeURIComponent(requestedFolder)}/${encodeURIComponent(requestedFile)}`;
		lookupMock.mockClear();
		childrenMock.mockClear();

		const res = await app.request(url, {
			method: "GET",
			headers: { Authorization: authHeader },
		});
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("hello");
		expect(
			lookupMock.mock.calls.map(([, parentId, name]) => [parentId, name]),
		).toEqual([
			[null, requestedRoot],
			[testRootId, requestedFolder],
			[docsId, requestedFile],
		]);
		expect(childrenMock).not.toHaveBeenCalled();
	});

	it("GET 将带尾随空白的路径段按 trim 归一化命中既有节点", async () => {
		const fileId = await insertNode({
			parentId: testRootId,
			name: "Trim.txt",
			type: "file",
			size: 5,
			mimeType: "text/plain",
			extension: "txt",
			checksum: "trim-checksum",
		});
		const objectKey = `lookup/${randomUUID().replace(/-/g, "")}.txt`;
		await storage
			.adapterFor(defaultConnection)
			.putObject(objectKey, Buffer.from("hello"), {
				contentType: "text/plain",
				contentLength: 5,
			});
		await db.insert(objectPlacements).values({
			id: `plc_lookup_${randomUUID().replace(/-/g, "")}`,
			nodeId: fileId,
			connectionId: defaultConnection.id,
			objectKey,
			size: 5,
			checksum: "trim-checksum",
			status: "active",
			createdAt: new Date(),
			updatedAt: new Date(),
		});

		lookupMock.mockClear();
		childrenMock.mockClear();
		const res = await app.request(
			`/webdav/${encodeURIComponent(testRootName)}/Trim.txt%20`,
			{ method: "GET", headers: { Authorization: authHeader } },
		);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("hello");
		expect(
			lookupMock.mock.calls.map(([, parentId, name]) => [parentId, name]),
		).toEqual([
			[null, testRootName],
			[testRootId, "Trim.txt "],
		]);
	});

	it("取父路径时只逐段解析父段一次，不重复解析整条路径", async () => {
		lookupMock.mockClear();
		childrenMock.mockClear();

		const res = await app.request(
			`/webdav/${encodeURIComponent(testRootName)}/missing/leaf`,
			{ method: "MKCOL", headers: { Authorization: authHeader } },
		);
		expect(res.status).toBe(409);
		expect(await res.text()).toBe("父目录不存在");
		expect(
			lookupMock.mock.calls.map(([, parentId, name]) => [parentId, name]),
		).toEqual([
			[null, testRootName],
			[testRootId, "missing"],
		]);
		expect(childrenMock).not.toHaveBeenCalled();
	});
});
