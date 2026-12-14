import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { ApiUser } from "@cloudstorage/api/context";
import { createFileSpace } from "@cloudstorage/api/file-space";
import { writeAudit } from "@cloudstorage/api/lib/audit";
import { normalizeNameKey } from "@cloudstorage/api/lib/names";
import {
	createWebdavProtocolHandler,
	type LockStore,
	lockKey,
	type WebdavProtocolDeps,
	type WebdavRequestContext,
} from "@cloudstorage/api/webdav";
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

import { createUserContext } from "../src/context";
import { streamNodeContent } from "../src/data-plane";
import type { Services } from "../src/services";
import { createMemoryLockStore } from "./helpers/memory-lock-store";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

const TEST_REQUEST_ID = "destination-validation-test";
const TEST_IP = "127.0.0.1";
const TEST_USER_NAME = "WebDAV 目标锁与目标地址测试用户";
const TEXT_CONTENT_TYPE = "text/plain; charset=UTF-8";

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
	throw new Error("未配置 DATABASE_URL，无法运行 WebDAV 目标校验用例");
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

describe("WebDAV COPY/MOVE 目标锁与 Destination 校验（直调处理器 + 真实 PostgreSQL + 内存端口 + 内存 LockStore）", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let lockStore: ReturnType<typeof createMemoryLockStore>;
	let deps: Services;
	let apiUser: ApiUser;
	let testUserId: string;
	let handler: ReturnType<typeof createWebdavProtocolHandler>;
	let testRootName: string;
	let rootId: string;

	const trackedNodeIds = new Set<string>();

	function buildServices(): Services {
		return {
			env: {
				DATABASE_URL: "",
				REDIS_URL: "",
				CORS_ORIGIN: "*",
				COOKIE_SECURE: "auto",
				BETTER_AUTH_SECRET: "test-secret-key-for-webdav-destination",
				STORAGE_ENCRYPTION_KEY: "test-encryption-key-for-webdav-destination",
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
			redis: null,
			redisClient: null,
			queueConnection: null as unknown as Services["queueConnection"],
			async close() {},
		};
	}

	function buildHandler(
		overrides: Partial<WebdavProtocolDeps> = {},
	): ReturnType<typeof createWebdavProtocolHandler> {
		return createWebdavProtocolHandler({
			lockStore,
			createFileSpace: (context) =>
				createFileSpace({
					db: context.db,
					storage: context.storage,
					queue: context.queue,
					now: context.now,
				}),
			audit: (context, entry) => writeAudit(context, entry),
			streamFile: ({
				context,
				nodeId,
				mode,
				extraHeaders,
				rangeHeader,
				ifNoneMatch,
			}) =>
				streamNodeContent(
					context,
					nodeId,
					mode,
					extraHeaders,
					rangeHeader,
					ifNoneMatch,
				),
			...overrides,
		});
	}

	function buildRequestContext(): WebdavRequestContext {
		const context = createUserContext({
			deps,
			user: apiUser,
			headers: new Headers(),
			ip: TEST_IP,
			requestId: TEST_REQUEST_ID,
		});
		return { ...context, user: apiUser };
	}

	function requestWith(
		target: ReturnType<typeof createWebdavProtocolHandler>,
		urlOrPath: string,
		init: RequestInit & { method: string },
	): Promise<Response> {
		const url = /^https?:\/\//.test(urlOrPath)
			? urlOrPath
			: `http://localhost${urlOrPath}`;
		return target(new Request(url, init), buildRequestContext());
	}

	function request(
		path: string,
		init: RequestInit & { method: string },
	): Promise<Response> {
		return requestWith(handler, path, init);
	}

	function rootPath(suffix = ""): string {
		return `/webdav/${testRootName}${suffix}`;
	}

	function destinationUrl(path: string): string {
		return `http://localhost${path}`;
	}

	function get(path: string): Promise<Response> {
		return request(path, { method: "GET" });
	}

	function put(
		path: string,
		content: string,
		headers: Record<string, string> = {},
	): Promise<Response> {
		return request(path, {
			method: "PUT",
			headers: {
				"Content-Type": "text/plain",
				"Content-Length": String(Buffer.byteLength(content, "utf8")),
				...headers,
			},
			body: content,
		});
	}

	function copyOrMove(
		method: "COPY" | "MOVE",
		sourcePath: string,
		destination: string | undefined,
		headers: Record<string, string> = {},
	): Promise<Response> {
		return request(sourcePath, {
			method,
			headers: {
				...(destination === undefined ? {} : { Destination: destination }),
				...headers,
			},
		});
	}

	async function expectTextResponse(
		res: Response,
		status: number,
		body: string,
	): Promise<void> {
		expect(res.status).toBe(status);
		expect(res.headers.get("content-type")).toBe(TEXT_CONTENT_TYPE);
		expect(await res.text()).toBe(body);
	}

	async function insertNode(input: {
		parentId: string | null;
		name: string;
		type: "file" | "folder";
	}): Promise<string> {
		const id = `node_dest_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id,
			parentId: input.parentId,
			parentKey: input.parentId ?? "root",
			name: input.name,
			nameNormalized: normalizeNameKey(input.name),
			type: input.type,
			size: 0,
			mimeType: null,
			checksum: null,
			createdAt: now,
			updatedAt: now,
		});
		trackedNodeIds.add(id);
		return id;
	}

	async function nodeById(id: string) {
		const rows = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, id))
			.limit(1);
		const row = rows[0];
		if (!row) throw new Error(`未找到节点：${id}`);
		return row;
	}

	async function activeNode(parentId: string | null, name: string) {
		const rows = await db
			.select()
			.from(driveNodes)
			.where(
				and(
					parentId === null
						? isNull(driveNodes.parentId)
						: eq(driveNodes.parentId, parentId),
					eq(driveNodes.nameNormalized, normalizeNameKey(name)),
					isNull(driveNodes.deletedAt),
				),
			)
			.limit(1);
		const row = rows[0];
		if (!row) throw new Error(`未找到活跃节点：${name}`);
		return row;
	}

	async function activeChildCount(parentId: string): Promise<number> {
		const rows = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(
				and(eq(driveNodes.parentId, parentId), isNull(driveNodes.deletedAt)),
			);
		return rows.length;
	}

	async function auditRows() {
		return db.select().from(auditLogs).where(eq(auditLogs.actorId, testUserId));
	}

	function auditMeta(row: { metadata: Record<string, unknown> | null }) {
		return row.metadata ?? {};
	}

	async function getText(path: string): Promise<string> {
		const res = await get(path);
		expect(res.status).toBe(200);
		return res.text();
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
			const id = `conn_dest_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "目标校验测试默认连接",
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
		testUserId = `user_dest_${suffix}`;
		const username = `dest_${suffix}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: TEST_USER_NAME,
			email: `dest-test-${suffix}@example.local`,
			emailVerified: true,
			username,
			displayUsername: username,
			role: "admin",
			mustChangePassword: false,
			disabled: false,
			createdAt: now,
			updatedAt: now,
		});
		apiUser = {
			id: testUserId,
			name: TEST_USER_NAME,
			email: `dest-test-${suffix}@example.local`,
			emailVerified: true,
			username,
			displayUsername: username,
			role: "admin",
			mustChangePassword: false,
			disabled: false,
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
		};
	});

	beforeEach(async () => {
		trackedNodeIds.clear();
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		lockStore = createMemoryLockStore();
		deps = buildServices();
		handler = buildHandler();
		testRootName = `dtest-${randomUUID().slice(0, 8)}`;
		rootId = await insertNode({
			parentId: null,
			name: testRootName,
			type: "folder",
		});
	});

	afterEach(async () => {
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
		lockStore.clear();
	});

	afterAll(async () => {
		await db.delete(user).where(eq(user.id, testUserId));
		if (createdDefaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	it("目标被锁：COPY/MOVE 到已存在被锁文件返回 423，带 If 或 Lock-Token 放行", async () => {
		const token = "opaquelocktoken:aaaaaaaa-1111-4111-8111-111111111111";
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		expect((await put(rootPath("/target.txt"), "old-target")).status).toBe(201);
		expect((await put(rootPath("/src2.txt"), "move-body")).status).toBe(201);
		expect((await put(rootPath("/other.txt"), "other-body")).status).toBe(201);
		await lockStore.setIfAbsent(
			lockKey([testRootName, "target.txt"]),
			token,
			60_000,
		);
		const auditBefore = (await auditRows()).length;
		const keysBefore = [...storage.listKeys(defaultConnection.id)].sort();
		for (const method of ["COPY", "MOVE"] as const) {
			const blocked = await copyOrMove(
				method,
				rootPath("/src.txt"),
				destinationUrl(rootPath("/target.txt")),
			);
			await expectTextResponse(blocked, 423, "资源已被锁定");
		}
		expect(await getText(rootPath("/target.txt"))).toBe("old-target");
		expect(await getText(rootPath("/src.txt"))).toBe("src-body");
		expect(await auditRows()).toHaveLength(auditBefore);
		expect([...storage.listKeys(defaultConnection.id)].sort()).toEqual(
			keysBefore,
		);

		// If 头携带目标锁令牌：允许 COPY 覆盖旧目标（204）
		const copyAllowed = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/target.txt")),
			{ If: `(<${token}>)` },
		);
		expect(copyAllowed.status).toBe(204);
		expect(await copyAllowed.text()).toBe("");
		expect(await getText(rootPath("/target.txt"))).toBe("src-body");
		expect(await auditRows()).toHaveLength(auditBefore + 1);
		expect(
			(await auditRows()).find(
				(row) =>
					auditMeta(row).method === "COPY" &&
					auditMeta(row).to === rootPath("/target.txt"),
			),
		).toMatchObject({ action: "webdav.write", resourceType: "node" });

		// Lock-Token 头携带目标锁令牌：允许 MOVE 覆盖旧目标（204），源消失
		const moveAllowed = await copyOrMove(
			"MOVE",
			rootPath("/src2.txt"),
			destinationUrl(rootPath("/target.txt")),
			{ "Lock-Token": `<${token}>` },
		);
		expect(moveAllowed.status).toBe(204);
		expect(await getText(rootPath("/target.txt"))).toBe("move-body");
		expect((await get(rootPath("/src2.txt"))).status).toBe(404);
		const moveAudit = (await auditRows()).find(
			(row) =>
				auditMeta(row).method === "MOVE" &&
				auditMeta(row).to === rootPath("/target.txt"),
		);
		expect(moveAudit).toBeTruthy();
		expect(auditMeta(moveAudit ?? { metadata: null })).toEqual({
			method: "MOVE",
			from: rootPath("/src2.txt"),
			to: rootPath("/target.txt"),
		});
		// 其它未锁目标仍可正常复制
		expect(
			(
				await copyOrMove(
					"COPY",
					rootPath("/other.txt"),
					destinationUrl(rootPath("/target-2.txt")),
				)
			).status,
		).toBe(201);
	});

	it("目标不存在或祖先目录被锁同样 423；带令牌后放行；目标父缺失 409 先于目标锁", async () => {
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		expect((await put(rootPath("/src2.txt"), "src2-body")).status).toBe(201);
		expect(
			(await request(rootPath("/locked-dir"), { method: "MKCOL" })).status,
		).toBe(201);

		// 目标文件不存在但目标路径本身被锁：仍 423，带令牌后 201
		const ghostToken = "opaquelocktoken:bbbbbbbb-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "ghost.txt"]),
			ghostToken,
			60_000,
		);
		for (const method of ["COPY", "MOVE"] as const) {
			const blocked = await copyOrMove(
				method,
				rootPath("/src.txt"),
				destinationUrl(rootPath("/ghost.txt")),
			);
			await expectTextResponse(blocked, 423, "资源已被锁定");
		}
		const ghostAllowed = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/ghost.txt")),
			{ If: `(<${ghostToken}>)` },
		);
		expect(ghostAllowed.status).toBe(201);
		expect(await getText(rootPath("/ghost.txt"))).toBe("src-body");

		// 目标祖先目录被锁（与源路径无共同祖先锁）：COPY/MOVE 均 423，带令牌放行
		const dirToken = "opaquelocktoken:cccccccc-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "locked-dir"]),
			dirToken,
			60_000,
		);
		const copyIntoLockedDir = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/locked-dir/copied.txt")),
		);
		await expectTextResponse(copyIntoLockedDir, 423, "资源已被锁定");
		const copyIntoLockedDirAllowed = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/locked-dir/copied.txt")),
			{ If: `(<${dirToken}>)` },
		);
		expect(copyIntoLockedDirAllowed.status).toBe(201);
		expect(await getText(rootPath("/locked-dir/copied.txt"))).toBe("src-body");

		const moveIntoLockedDir = await copyOrMove(
			"MOVE",
			rootPath("/src2.txt"),
			destinationUrl(rootPath("/locked-dir/moved.txt")),
		);
		await expectTextResponse(moveIntoLockedDir, 423, "资源已被锁定");
		const moveIntoLockedDirAllowed = await copyOrMove(
			"MOVE",
			rootPath("/src2.txt"),
			destinationUrl(rootPath("/locked-dir/moved.txt")),
			{ "Lock-Token": `<${dirToken}>` },
		);
		expect(moveIntoLockedDirAllowed.status).toBe(201);
		expect(await getText(rootPath("/locked-dir/moved.txt"))).toBe("src2-body");
		expect((await get(rootPath("/src2.txt"))).status).toBe(404);

		// 目标不存在、祖先目录存在且被锁，Overwrite F：父目录校验与 Overwrite 判定先过，再查目标锁 → 423；带令牌后 201。
		const overwriteFIntoLockedDir = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/locked-dir/overwrite-f.txt")),
			{ Overwrite: "F" },
		);
		await expectTextResponse(overwriteFIntoLockedDir, 423, "资源已被锁定");
		const overwriteFIntoLockedDirAllowed = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/locked-dir/overwrite-f.txt")),
			{ Overwrite: "F", If: `(<${dirToken}>)` },
		);
		expect(overwriteFIntoLockedDirAllowed.status).toBe(201);
		expect(await getText(rootPath("/locked-dir/overwrite-f.txt"))).toBe(
			"src-body",
		);

		// 中间目录不存在：目标父校验（409）先于目标锁检查，祖先路径上的锁此时不会被查询；
		// 带锁令牌也仍是 409。
		const ancestorToken =
			"opaquelocktoken:dddddddd-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "ghost-dir"]),
			ancestorToken,
			60_000,
		);
		const missingParentBeforeTargetLock = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/ghost-dir/target.txt")),
		);
		await expectTextResponse(
			missingParentBeforeTargetLock,
			409,
			"目标父目录不存在",
		);
		const missingParentWithToken = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/ghost-dir/target.txt")),
			{ If: `(<${ancestorToken}>)` },
		);
		await expectTextResponse(missingParentWithToken, 409, "目标父目录不存在");
	});

	it("根锁与挂载根目录锁：目标祖先链被锁 423，带根令牌同时放行源与目标", async () => {
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);

		const rootToken = "opaquelocktoken:eeeeeeee-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(lockKey([]), rootToken, 60_000);
		const rootBlocked = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/root-target.txt")),
		);
		await expectTextResponse(rootBlocked, 423, "资源已被锁定");
		const rootAllowed = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/root-target.txt")),
			{ If: `(<${rootToken}>)` },
		);
		expect(rootAllowed.status).toBe(201);
		expect(await getText(rootPath("/root-target.txt"))).toBe("src-body");
		expect(await lockStore.compareAndDelete(lockKey([]), rootToken)).toBe(true);

		const rootDirToken = "opaquelocktoken:ffffffff-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(lockKey([testRootName]), rootDirToken, 60_000);
		const dirBlocked = await copyOrMove(
			"MOVE",
			rootPath("/root-target.txt"),
			destinationUrl(rootPath("/moved-root-target.txt")),
		);
		await expectTextResponse(dirBlocked, 423, "资源已被锁定");
		const dirAllowed = await copyOrMove(
			"MOVE",
			rootPath("/root-target.txt"),
			destinationUrl(rootPath("/moved-root-target.txt")),
			{ If: `(<${rootDirToken}>)` },
		);
		expect(dirAllowed.status).toBe(201);
		expect(await getText(rootPath("/moved-root-target.txt"))).toBe("src-body");
		expect((await get(rootPath("/root-target.txt"))).status).toBe(404);
	});

	it("顺序：源 404 与目标父 409 先于目标锁；Overwrite F 412 先于目标锁；源锁仍优先于 Destination 校验", async () => {
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		expect((await put(rootPath("/existing.txt"), "old-target")).status).toBe(
			201,
		);

		const missingToken = "opaquelocktoken:12121212-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "missing-target.txt"]),
			missingToken,
			60_000,
		);
		// 源不存在：源 404 先于目标锁检查。
		const source404BeforeTargetLock = await copyOrMove(
			"COPY",
			rootPath("/no-source.txt"),
			destinationUrl(rootPath("/missing-target.txt")),
		);
		await expectTextResponse(source404BeforeTargetLock, 404, "资源不存在");

		const existingToken =
			"opaquelocktoken:13131313-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "existing.txt"]),
			existingToken,
			60_000,
		);
		// 目标已存在且被锁 + Overwrite F：Overwrite 前置条件（412）先于目标锁检查，即使被锁也不写；
		// 带令牌同样 412。
		const overwriteBlockedCopy = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/existing.txt")),
			{ Overwrite: "F" },
		);
		await expectTextResponse(overwriteBlockedCopy, 412, "目标已存在");
		const overwriteBlockedCopyWithToken = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/existing.txt")),
			{ Overwrite: "F", If: `(<${existingToken}>)` },
		);
		await expectTextResponse(overwriteBlockedCopyWithToken, 412, "目标已存在");
		const overwriteBlockedMove = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/existing.txt")),
			{ Overwrite: "F", "Lock-Token": `<${existingToken}>` },
		);
		await expectTextResponse(overwriteBlockedMove, 412, "目标已存在");
		expect(await getText(rootPath("/existing.txt"))).toBe("old-target");

		// 目标被锁 + 默认 Overwrite T + 目标已存在：目标锁检查在 Overwrite 判定之后 → 423。
		const lockedWithDefaultOverwrite = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/existing.txt")),
		);
		await expectTextResponse(lockedWithDefaultOverwrite, 423, "资源已被锁定");

		// Destination 校验（主机）先于目标锁：目标被锁但主机不符 → 400
		const hostBeforeLock = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			`https://evil.example${rootPath("/existing.txt")}`,
		);
		await expectTextResponse(hostBeforeLock, 400, "Destination 不合法");

		// 中间目录不存在：目标父 409 先于目标锁检查（即使祖先路径被锁），带令牌也仍是 409。
		const parentToken = "opaquelocktoken:14141414-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "no-parent-dir"]),
			parentToken,
			60_000,
		);
		const parent409BeforeTargetLock = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/no-parent-dir/target.txt")),
		);
		await expectTextResponse(
			parent409BeforeTargetLock,
			409,
			"目标父目录不存在",
		);
		const parent409WithToken = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/no-parent-dir/target.txt")),
			{ If: `(<${parentToken}>)` },
		);
		await expectTextResponse(parent409WithToken, 409, "目标父目录不存在");

		// 源被锁：公共写门先于 Destination 校验（含非法主机）与目标锁检查
		expect((await put(rootPath("/locked-src.txt"), "locked-src")).status).toBe(
			201,
		);
		expect(
			(await put(rootPath("/locked-move-src.txt"), "locked-move-src")).status,
		).toBe(201);
		const sourceToken = "opaquelocktoken:15151515-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "locked-src.txt"]),
			sourceToken,
			60_000,
		);
		const sourceBlocked = await copyOrMove(
			"COPY",
			rootPath("/locked-src.txt"),
			destinationUrl(rootPath("/free-target.txt")),
		);
		await expectTextResponse(sourceBlocked, 423, "资源已被锁定");
		const sourceBeforeDestination = await copyOrMove(
			"COPY",
			rootPath("/locked-src.txt"),
			"https://evil.example/webdav/outside.txt",
		);
		await expectTextResponse(sourceBeforeDestination, 423, "资源已被锁定");
		const sourceAllowed = await copyOrMove(
			"COPY",
			rootPath("/locked-src.txt"),
			destinationUrl(rootPath("/free-target.txt")),
			{ If: `(<${sourceToken}>)` },
		);
		expect(sourceAllowed.status).toBe(201);
		expect(await getText(rootPath("/free-target.txt"))).toBe("locked-src");

		const moveSourceToken =
			"opaquelocktoken:16161616-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "locked-move-src.txt"]),
			moveSourceToken,
			60_000,
		);
		const moveSourceBlocked = await copyOrMove(
			"MOVE",
			rootPath("/locked-move-src.txt"),
			destinationUrl(rootPath("/free-move-target.txt")),
		);
		await expectTextResponse(moveSourceBlocked, 423, "资源已被锁定");
		const moveSourceAllowed = await copyOrMove(
			"MOVE",
			rootPath("/locked-move-src.txt"),
			destinationUrl(rootPath("/free-move-target.txt")),
			{ "Lock-Token": `<${moveSourceToken}>` },
		);
		expect(moveSourceAllowed.status).toBe(201);
		expect(await getText(rootPath("/free-move-target.txt"))).toBe(
			"locked-move-src",
		);
		expect((await get(rootPath("/locked-move-src.txt"))).status).toBe(404);
	});

	it("锁存储缺失或目标祖先链读取失败：500 既有文案，且不落目标节点与审计", async () => {
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		// 目标父目录必须存在：目标父校验先于目标锁检查，才能走到读取目标祖先键的分支。
		expect(
			(await request(rootPath("/flaky-dir"), { method: "MKCOL" })).status,
		).toBe(201);
		const auditBefore = (await auditRows()).length;
		const keysBefore = [...storage.listKeys(defaultConnection.id)].sort();

		const nullStoreHandler = buildHandler({ lockStore: null });
		const missingStore = await requestWith(
			nullStoreHandler,
			rootPath("/src.txt"),
			{
				method: "COPY",
				headers: {
					Destination: destinationUrl(rootPath("/null-store-target.txt")),
				},
			},
		);
		await expectTextResponse(
			missingStore,
			500,
			"Redis 不可用，无法安全执行 WebDAV 写操作",
		);

		// 公共写门读取源路径祖先链正常；目标锁检查读取「目标祖先目录」时抛错 → 500
		const flakyAncestorKey = lockKey([testRootName, "flaky-dir"]);
		const failingTargetStore: LockStore = {
			async get(key) {
				if (key === flakyAncestorKey) throw new Error("redis down on target");
				return null;
			},
			async setIfAbsent() {
				throw new Error("unused");
			},
			async compareAndRenew() {
				throw new Error("unused");
			},
			async compareAndDelete() {
				throw new Error("unused");
			},
		};
		const flakyHandler = buildHandler({ lockStore: failingTargetStore });
		const targetReadFailed = await requestWith(
			flakyHandler,
			rootPath("/src.txt"),
			{
				method: "COPY",
				headers: {
					Destination: destinationUrl(rootPath("/flaky-dir/target.txt")),
				},
			},
		);
		await expectTextResponse(
			targetReadFailed,
			500,
			"Redis 不可用，无法校验 WebDAV 锁",
		);

		// 失败请求没有创建节点/对象/审计；源仍可读
		expect(await getText(rootPath("/src.txt"))).toBe("src-body");
		expect((await get(rootPath("/null-store-target.txt"))).status).toBe(404);
		expect((await get(rootPath("/flaky-dir/target.txt"))).status).toBe(404);
		expect(await activeChildCount(rootId)).toBe(2);
		expect(await auditRows()).toHaveLength(auditBefore);
		expect([...storage.listKeys(defaultConnection.id)].sort()).toEqual(
			keysBefore,
		);
	});

	it("Destination 来源主机：异构主机、协议相对 URL 与非 http/https 被拒；同源/相对/Host 头放行", async () => {
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		const auditBefore = (await auditRows()).length;
		const childrenBefore = await activeChildCount(rootId);

		const rejected: Array<{ destination: string; body: string }> = [
			{
				destination: `http://evil.example${rootPath("/host-http.txt")}`,
				body: "Destination 不合法",
			},
			{
				destination: `https://evil.example${rootPath("/host-https.txt")}`,
				body: "Destination 不合法",
			},
			{
				destination: `//evil.example${rootPath("/proto-relative.txt")}`,
				body: "Destination 不合法",
			},
			{
				destination: `ftp://localhost${rootPath("/ftp.txt")}`,
				body: "Destination 不合法",
			},
			{
				destination: `file:///webdav/${testRootName}/file.txt`,
				body: "Destination 不合法",
			},
		];
		for (const item of rejected) {
			const res = await copyOrMove(
				"COPY",
				rootPath("/src.txt"),
				item.destination,
			);
			await expectTextResponse(res, 400, item.body);
		}
		expect(await activeChildCount(rootId)).toBe(childrenBefore);
		expect(await auditRows()).toHaveLength(auditBefore);
		expect((await get(rootPath("/host-http.txt"))).status).toBe(404);
		expect((await get(rootPath("/proto-relative.txt"))).status).toBe(404);

		// 同主机绝对 URL
		const sameHost = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/same-host.txt")),
		);
		expect(sameHost.status).toBe(201);
		expect(await getText(rootPath("/same-host.txt"))).toBe("src-body");

		// 相对 Destination：以请求 URL 解析，自然同源
		const pathRelative = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			rootPath("/path-relative.txt"),
		);
		expect(pathRelative.status).toBe(201);
		expect(await getText(rootPath("/path-relative.txt"))).toBe("src-body");
		const bareRelative = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			"bare-relative.txt",
		);
		expect(bareRelative.status).toBe(201);
		expect(await getText(rootPath("/bare-relative.txt"))).toBe("src-body");

		// Host 请求头属于允许集合：后端请求 URL 为内部主机，Destination 为 Host 头主机
		const hostHeaderAllowed = await requestWith(
			handler,
			`http://internal.example${rootPath("/src.txt")}`,
			{
				method: "COPY",
				headers: {
					Host: "drive.example.com",
					Destination: `https://drive.example.com${rootPath("/host-header.txt")}`,
				},
			},
		);
		expect(hostHeaderAllowed.status).toBe(201);
		expect(await getText(rootPath("/host-header.txt"))).toBe("src-body");

		const internalHostAllowed = await requestWith(
			handler,
			`http://internal.example${rootPath("/src.txt")}`,
			{
				method: "COPY",
				headers: {
					Host: "drive.example.com",
					Destination: `http://internal.example${rootPath("/internal-host.txt")}`,
				},
			},
		);
		expect(internalHostAllowed.status).toBe(201);
		expect(await getText(rootPath("/internal-host.txt"))).toBe("src-body");

		const hostHeaderRejected = await requestWith(
			handler,
			`http://internal.example${rootPath("/src.txt")}`,
			{
				method: "COPY",
				headers: {
					Host: "drive.example.com",
					Destination: `https://evil.example${rootPath("/host-header-denied.txt")}`,
				},
			},
		);
		await expectTextResponse(hostHeaderRejected, 400, "Destination 不合法");
		expect((await get(rootPath("/host-header-denied.txt"))).status).toBe(404);
	});

	it("X-Forwarded-Host 允许集合与 X-Forwarded-Prefix 兼容策略", async () => {
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);

		// Next 代理场景：请求 URL 内部主机 + x-forwarded-host 外部主机，Destination 为外部主机 → 通过
		const proxied = await requestWith(handler, rootPath("/src.txt"), {
			method: "COPY",
			headers: {
				Destination: `https://drive.example.com${rootPath("/xfh-prefix.txt")}`,
				"X-Forwarded-Host": "drive.example.com",
				"X-Forwarded-Prefix": "/api",
			},
		});
		expect(proxied.status).toBe(201);
		expect(await getText(rootPath("/xfh-prefix.txt"))).toBe("src-body");

		// 无 X-Forwarded-Prefix 但带 x-forwarded-host：同样按允许集合校验
		const xfhOnly = await requestWith(handler, rootPath("/src.txt"), {
			method: "COPY",
			headers: {
				Destination: `https://drive.example.com${rootPath("/xfh-only.txt")}`,
				"X-Forwarded-Host": "drive.example.com",
			},
		});
		expect(xfhOnly.status).toBe(201);
		expect(await getText(rootPath("/xfh-only.txt"))).toBe("src-body");

		// 允许集合包含请求 URL 主机：Destination 使用内部主机也通过
		const xfhInternal = await requestWith(handler, rootPath("/src.txt"), {
			method: "COPY",
			headers: {
				Destination: destinationUrl(rootPath("/xfh-internal.txt")),
				"X-Forwarded-Host": "drive.example.com",
			},
		});
		expect(xfhInternal.status).toBe(201);
		expect(await getText(rootPath("/xfh-internal.txt"))).toBe("src-body");

		// x-forwarded-host 存在时只取第一个值；不一致外部主机 → 400
		const xfhMismatch = await requestWith(handler, rootPath("/src.txt"), {
			method: "COPY",
			headers: {
				Destination: `https://evil.example${rootPath("/xfh-evil.txt")}`,
				"X-Forwarded-Host": "drive.example.com",
			},
		});
		await expectTextResponse(xfhMismatch, 400, "Destination 不合法");
		const xfhMismatchWithPrefix = await requestWith(
			handler,
			rootPath("/src.txt"),
			{
				method: "COPY",
				headers: {
					Destination: `https://evil.example/api/webdav/${testRootName}/xfh-evil-prefix.txt`,
					"X-Forwarded-Host": "drive.example.com",
					"X-Forwarded-Prefix": "/api",
				},
			},
		);
		await expectTextResponse(xfhMismatchWithPrefix, 400, "Destination 不合法");
		const xfhSecondValue = await requestWith(handler, rootPath("/src.txt"), {
			method: "COPY",
			headers: {
				Destination: `https://second.example.com${rootPath("/xfh-second.txt")}`,
				"X-Forwarded-Host": "drive.example.com, second.example.com",
			},
		});
		await expectTextResponse(xfhSecondValue, 400, "Destination 不合法");
		expect((await get(rootPath("/xfh-evil.txt"))).status).toBe(404);
		expect((await get(rootPath("/xfh-evil-prefix.txt"))).status).toBe(404);
		expect((await get(rootPath("/xfh-second.txt"))).status).toBe(404);

		// x-forwarded-host 头存在但首值为空：仍按允许集合校验，不触发 X-Forwarded-Prefix 兼容放行
		const emptyForwardedHost = await requestWith(
			handler,
			rootPath("/src.txt"),
			{
				method: "COPY",
				headers: {
					Destination: `https://drive.example.com/api/webdav/${testRootName}/xfh-empty.txt`,
					"X-Forwarded-Host": "",
					"X-Forwarded-Prefix": "/api",
				},
			},
		);
		await expectTextResponse(emptyForwardedHost, 400, "Destination 不合法");
		expect((await get(rootPath("/xfh-empty.txt"))).status).toBe(404);

		// 兼容策略：无 x-forwarded-host 但 X-Forwarded-Prefix 非空时放行主机校验（既有集成测试场景）
		const prefixCompat = await requestWith(handler, rootPath("/src.txt"), {
			method: "COPY",
			headers: {
				Destination: `https://drive.example.com/api/webdav/${testRootName}/compat.txt`,
				"X-Forwarded-Prefix": "/api",
			},
		});
		expect(prefixCompat.status).toBe(201);
		expect(await getText(rootPath("/compat.txt"))).toBe("src-body");
		const prefixCompatFallback = await requestWith(
			handler,
			rootPath("/src.txt"),
			{
				method: "COPY",
				headers: {
					Destination: `https://drive.example.com${rootPath("/compat-fallback.txt")}`,
					"X-Forwarded-Prefix": "/api",
				},
			},
		);
		expect(prefixCompatFallback.status).toBe(201);
		expect(await getText(rootPath("/compat-fallback.txt"))).toBe("src-body");

		// 兼容分支仅适用于带 http/https scheme 的绝对 URL：
		// protocol-relative（原始或清理后以 // 开头）即使带前缀也按允许主机集合校验 → 400。
		const prefixProtocolRelative = await requestWith(
			handler,
			rootPath("/src.txt"),
			{
				method: "COPY",
				headers: {
					Destination: `//evil.example.com/api/webdav/${testRootName}/compat-protocol-relative.txt`,
					"X-Forwarded-Prefix": "/api",
				},
			},
		);
		await expectTextResponse(prefixProtocolRelative, 400, "Destination 不合法");
		const prefixTabProtocolRelative = await requestWith(
			handler,
			rootPath("/src.txt"),
			{
				method: "COPY",
				headers: {
					Destination: `/\t/evil.example.com/api/webdav/${testRootName}/compat-tab-relative.txt`,
					"X-Forwarded-Prefix": "/api",
				},
			},
		);
		await expectTextResponse(
			prefixTabProtocolRelative,
			400,
			"Destination 不合法",
		);
		// 非 http(s) 的绝对 URL 即使带前缀同样 400。
		const prefixNonHttp = await requestWith(handler, rootPath("/src.txt"), {
			method: "COPY",
			headers: {
				Destination: `ftp://drive.example.com/api/webdav/${testRootName}/compat-ftp.txt`,
				"X-Forwarded-Prefix": "/api",
			},
		});
		await expectTextResponse(prefixNonHttp, 400, "Destination 不合法");
		expect((await get(rootPath("/compat-protocol-relative.txt"))).status).toBe(
			404,
		);
		expect((await get(rootPath("/compat-tab-relative.txt"))).status).toBe(404);
		expect((await get(rootPath("/compat-ftp.txt"))).status).toBe(404);

		// 兼容策略仍要求路径在 WebDAV 根内
		const prefixOutsideRoot = await requestWith(handler, rootPath("/src.txt"), {
			method: "COPY",
			headers: {
				Destination: "https://drive.example.com/other/compat-outside.txt",
				"X-Forwarded-Prefix": "/api",
			},
		});
		await expectTextResponse(
			prefixOutsideRoot,
			400,
			"Destination 不在 WebDAV 根下",
		);

		// 非法 X-Forwarded-Prefix 解析为空串，不触发兼容放行：仍需主机一致
		const invalidPrefix = await requestWith(handler, rootPath("/src.txt"), {
			method: "COPY",
			headers: {
				Destination: `https://evil.example${rootPath("/invalid-prefix.txt")}`,
				"X-Forwarded-Prefix": "/api/../admin",
			},
		});
		await expectTextResponse(invalidPrefix, 400, "Destination 不合法");
		expect((await get(rootPath("/invalid-prefix.txt"))).status).toBe(404);
	});

	it("Destination 路径：拒绝越界、编码 %2e%2e/%2e、NUL、%2F、%5C 与控制字符；允许根内字面 .. 与正常编码中文/空格", async () => {
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		const auditBefore = (await auditRows()).length;
		const childrenBefore = await activeChildCount(rootId);
		const keysBefore = [...storage.listKeys(defaultConnection.id)].sort();

		const rejected: Array<{ path: string; body: string }> = [
			{ path: "/webdav/../outside.txt", body: "Destination 不在 WebDAV 根下" },
			{
				path: "/webdav/a/../../outside.txt",
				body: "Destination 不在 WebDAV 根下",
			},
			{ path: "/other/x.txt", body: "Destination 不在 WebDAV 根下" },
			{ path: "/webdav/", body: "Destination 不合法" },
			{ path: "/webdav", body: "Destination 不合法" },
			{
				path: `/webdav/${testRootName}/%2e%2e/%2e%2e/outside.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/a/%2e%2e/inside-fold.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/a/%2E%2E/inside-fold-upper.txt`,
				body: "Destination 不合法",
			},
			{
				// 原始反斜杠在 WHATWG URL 中等价于 "/"：不能借它隐藏编码点段
				path: `/webdav/${testRootName}/a\\%2e%2e/backslash-fold.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/%2e/single-dot.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/%2e./mixed-dot.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/nul%00name.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/slash%2Fname.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/back%5Cslash.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/ctrl%01name.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/ctrl%09name.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/ctrl%1Fname.txt`,
				body: "Destination 不合法",
			},
			{
				path: `/webdav/${testRootName}/ctrl%7Fname.txt`,
				body: "Destination 不合法",
			},
		];
		for (const item of rejected) {
			const copy = await copyOrMove(
				"COPY",
				rootPath("/src.txt"),
				destinationUrl(item.path),
			);
			await expectTextResponse(copy, 400, item.body);
		}
		// MOVE 同样校验
		const moveEncodedDot = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(`/webdav/${testRootName}/a/%2e%2e/move-fold.txt`),
		);
		await expectTextResponse(moveEncodedDot, 400, "Destination 不合法");
		const moveOutside = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl("/webdav/../outside-move.txt"),
		);
		await expectTextResponse(moveOutside, 400, "Destination 不在 WebDAV 根下");

		expect(await getText(rootPath("/src.txt"))).toBe("src-body");
		expect(await activeChildCount(rootId)).toBe(childrenBefore);
		expect(await auditRows()).toHaveLength(auditBefore);
		expect([...storage.listKeys(defaultConnection.id)].sort()).toEqual(
			keysBefore,
		);
		expect((await get(rootPath("/inside-fold.txt"))).status).toBe(404);
		expect((await get(rootPath("/move-fold.txt"))).status).toBe(404);

		// 字面 .. 折叠后仍在 WebDAV 根内：按既有语义允许
		const inRootLiteralDotDot = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			`http://localhost/webdav/${testRootName}/../${testRootName}/in-root.txt`,
		);
		expect(inRootLiteralDotDot.status).toBe(201);
		expect(await getText(rootPath("/in-root.txt"))).toBe("src-body");

		// 正常编码的中文与空格目标可成功 COPY / MOVE，审计 to 为 URL 编码后的 href
		const chineseCopyName = "目标 文件.txt";
		const encodedCopyName = encodeURIComponent(chineseCopyName);
		const chineseCopy = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(`/webdav/${testRootName}/${encodedCopyName}`),
		);
		expect(chineseCopy.status).toBe(201);
		expect((await activeNode(rootId, chineseCopyName)).name).toBe(
			chineseCopyName,
		);
		expect(await getText(rootPath(`/${encodedCopyName}`))).toBe("src-body");

		const chineseMoveName = "移动 文件.txt";
		const encodedMoveName = encodeURIComponent(chineseMoveName);
		const chineseMove = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(`/webdav/${testRootName}/${encodedMoveName}`),
		);
		expect(chineseMove.status).toBe(201);
		expect((await activeNode(rootId, chineseMoveName)).name).toBe(
			chineseMoveName,
		);
		expect(await getText(rootPath(`/${encodedMoveName}`))).toBe("src-body");
		expect((await get(rootPath("/src.txt"))).status).toBe(404);
		const moveAudit = (await auditRows()).find(
			(row) =>
				auditMeta(row).method === "MOVE" &&
				auditMeta(row).to === `/webdav/${testRootName}/${encodedMoveName}`,
		);
		expect(moveAudit).toBeTruthy();
		expect(auditMeta(moveAudit ?? { metadata: null })).toEqual({
			method: "MOVE",
			from: rootPath("/src.txt"),
			to: `/webdav/${testRootName}/${encodedMoveName}`,
		});
	});

	it("既有语义保持：Overwrite F 412、MOVE 自身 403、进子树 409、COPY 自身允许、覆盖进回收站与审计", async () => {
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		expect((await request(rootPath("/dest"), { method: "MKCOL" })).status).toBe(
			201,
		);
		expect(
			(await request(rootPath("/folder"), { method: "MKCOL" })).status,
		).toBe(201);
		expect((await put(rootPath("/folder/inside.txt"), "inside")).status).toBe(
			201,
		);
		expect(
			(await put(rootPath("/dest/existing.txt"), "old-target")).status,
		).toBe(201);
		const dest = await activeNode(rootId, "dest");
		const oldTarget = await activeNode(dest.id, "existing.txt");
		const oldTargetPlacement = (
			await db
				.select()
				.from(objectPlacements)
				.where(eq(objectPlacements.nodeId, oldTarget.id))
		)[0];
		expect(oldTargetPlacement).toBeTruthy();

		const overwriteBlocked = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/dest/existing.txt")),
			{ Overwrite: "F" },
		);
		await expectTextResponse(overwriteBlocked, 412, "目标已存在");
		const moveOverwriteBlocked = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/dest/existing.txt")),
			{ Overwrite: "F" },
		);
		await expectTextResponse(moveOverwriteBlocked, 412, "目标已存在");

		const moveSelf = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/src.txt")),
		);
		await expectTextResponse(moveSelf, 403, "源路径与目标路径相同");
		const moveSelfVariant = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/SRC.TXT")),
		);
		await expectTextResponse(moveSelfVariant, 403, "源路径与目标路径相同");

		const moveIntoSubtree = await copyOrMove(
			"MOVE",
			rootPath("/folder"),
			destinationUrl(rootPath("/folder/sub")),
		);
		await expectTextResponse(
			moveIntoSubtree,
			409,
			"不能把文件夹移动到自身子目录中",
		);
		const copyIntoSubtree = await copyOrMove(
			"COPY",
			rootPath("/folder"),
			destinationUrl(rootPath("/folder/sub")),
		);
		await expectTextResponse(
			copyIntoSubtree,
			400,
			"不能把文件夹移动或复制到自身及其子目录中",
		);

		// 正常 MOVE 新名称 → 201，源 404，审计 from/to 不变
		const moved = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/dest/moved.txt")),
		);
		expect(moved.status).toBe(201);
		expect(await getText(rootPath("/dest/moved.txt"))).toBe("src-body");
		expect((await get(rootPath("/src.txt"))).status).toBe(404);
		const movedAudit = (await auditRows()).find(
			(row) =>
				auditMeta(row).method === "MOVE" &&
				auditMeta(row).to === rootPath("/dest/moved.txt"),
		);
		expect(movedAudit).toBeTruthy();
		expect(auditMeta(movedAudit ?? { metadata: null })).toEqual({
			method: "MOVE",
			from: rootPath("/src.txt"),
			to: rootPath("/dest/moved.txt"),
		});

		// 正常 COPY 覆盖旧目标 → 204，旧目标进回收站且对象保留，审计 from/to 不变
		const copiedOver = await copyOrMove(
			"COPY",
			rootPath("/dest/moved.txt"),
			destinationUrl(rootPath("/dest/existing.txt")),
		);
		expect(copiedOver.status).toBe(204);
		expect(await getText(rootPath("/dest/existing.txt"))).toBe("src-body");
		const oldTargetTrashed = await nodeById(oldTarget.id);
		expect(oldTargetTrashed.deletedAt).not.toBeNull();
		expect(oldTargetTrashed.trashBatchId).not.toBeNull();
		expect(oldTargetTrashed.originalParentId).toBe(dest.id);
		expect(
			storage.hasObject(
				defaultConnection.id,
				oldTargetPlacement?.objectKey ?? "",
			),
		).toBe(true);
		const copiedAudit = (await auditRows()).find(
			(row) =>
				auditMeta(row).method === "COPY" &&
				auditMeta(row).to === rootPath("/dest/existing.txt"),
		);
		expect(copiedAudit).toBeTruthy();
		expect(copiedAudit).toMatchObject({
			action: "webdav.write",
			resourceType: "node",
		});
		expect(auditMeta(copiedAudit ?? { metadata: null })).toEqual({
			method: "COPY",
			from: rootPath("/dest/moved.txt"),
			to: rootPath("/dest/existing.txt"),
		});

		// COPY 同路径允许覆盖自身 → 204，旧节点进回收站，新节点仍可读
		const selfBefore = await activeNode(dest.id, "existing.txt");
		const selfCopy = await copyOrMove(
			"COPY",
			rootPath("/dest/existing.txt"),
			destinationUrl(rootPath("/dest/existing.txt")),
		);
		expect(selfCopy.status).toBe(204);
		expect(await getText(rootPath("/dest/existing.txt"))).toBe("src-body");
		const selfAfter = await activeNode(dest.id, "existing.txt");
		expect(selfAfter.id).not.toBe(selfBefore.id);
		expect((await nodeById(selfBefore.id)).deletedAt).not.toBeNull();

		// 新目标 COPY → 201
		const copiedNew = await copyOrMove(
			"COPY",
			rootPath("/dest/existing.txt"),
			destinationUrl(rootPath("/dest/copied-new.txt")),
		);
		expect(copiedNew.status).toBe(201);
		expect(await getText(rootPath("/dest/copied-new.txt"))).toBe("src-body");
	});
});
