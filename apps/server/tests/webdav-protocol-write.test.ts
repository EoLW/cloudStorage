import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { ApiUser } from "@cloudstorage/api/context";
import { createFileSpace, type FileSpace } from "@cloudstorage/api/file-space";
import { writeAudit } from "@cloudstorage/api/lib/audit";
import { normalizeNameKey } from "@cloudstorage/api/lib/names";
import {
	getQuotaSettings,
	saveQuotaSettings,
} from "@cloudstorage/api/lib/settings";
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
	syncTasks,
	user,
} from "@cloudstorage/db";
import { ORPCError } from "@orpc/server";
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

const TEST_REQUEST_ID = "write-protocol-test";
const TEST_IP = "127.0.0.1";
const TEST_USER_NAME = "WebDAV 写协议测试用户";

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
	throw new Error("未配置 DATABASE_URL，无法运行 WebDAV 写协议用例");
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

function sha256Hex(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

describe("WebDAV 写方法协议（直调处理器 + 真实 PostgreSQL + 内存端口 + 内存 LockStore）", () => {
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
	let failNextPut = false;

	const trackedNodeIds = new Set<string>();
	const trackedSyncTaskIds = new Set<string>();

	function wrapFailNextPut(raw: MemoryStorageService): MemoryStorageService {
		return {
			...raw,
			adapterFor(connection) {
				const inner = raw.adapterFor(connection);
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
	}

	function buildServices(): Services {
		return {
			env: {
				DATABASE_URL: "",
				REDIS_URL: "",
				CORS_ORIGIN: "*",
				COOKIE_SECURE: "auto",
				BETTER_AUTH_SECRET: "test-secret-key-for-webdav-write",
				STORAGE_ENCRYPTION_KEY: "test-encryption-key-for-webdav-write",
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
		path: string,
		init: RequestInit & { method: string },
	): Promise<Response> {
		return target(
			new Request(`http://localhost${path}`, init),
			buildRequestContext(),
		);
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

	async function insertNode(input: {
		parentId: string | null;
		name: string;
		type: "file" | "folder";
	}): Promise<string> {
		const id = `node_write_${randomUUID().replace(/-/g, "")}`;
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

	async function activePlacement(nodeId: string) {
		const rows = await db
			.select()
			.from(objectPlacements)
			.where(
				and(
					eq(objectPlacements.nodeId, nodeId),
					eq(objectPlacements.status, "active"),
				),
			)
			.limit(1);
		const row = rows[0];
		if (!row) throw new Error(`未找到活跃对象放置：${nodeId}`);
		return row;
	}

	async function auditRows() {
		return db.select().from(auditLogs).where(eq(auditLogs.actorId, testUserId));
	}

	function auditMeta(row: { metadata: Record<string, unknown> | null }) {
		return row.metadata ?? {};
	}

	function requireAuditRow<T>(row: T | undefined, label: string): T {
		if (!row) throw new Error(`未找到审计记录：${label}`);
		return row;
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
			const id = `conn_write_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "写协议测试默认连接",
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
		testUserId = `user_write_${suffix}`;
		const username = `write_${suffix}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: TEST_USER_NAME,
			email: `write-test-${suffix}@example.local`,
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
			email: `write-test-${suffix}@example.local`,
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
		trackedSyncTaskIds.clear();
		failNextPut = false;
		storage = wrapFailNextPut(createMemoryStorageService());
		queue = createMemoryQueuePort();
		lockStore = createMemoryLockStore();
		deps = buildServices();
		handler = buildHandler();
		testRootName = `wtest-${randomUUID().slice(0, 8)}`;
		rootId = await insertNode({
			parentId: null,
			name: testRootName,
			type: "folder",
		});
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
		lockStore.clear();
		failNextPut = false;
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

	it("MKCOL：201 建目录并写审计；已存在 405、缺父 409、根缺名 400", async () => {
		const created = await request(rootPath("/newdir"), { method: "MKCOL" });
		expect(created.status).toBe(201);
		expect(await created.text()).toBe("");
		const folder = await activeNode(rootId, "newdir");
		expect(folder.type).toBe("folder");
		expect(folder.createdById).toBe(testUserId);

		const rows = await auditRows();
		expect(rows).toHaveLength(1);
		const audit = rows[0];
		expect(audit).toMatchObject({
			actorId: testUserId,
			actorName: TEST_USER_NAME,
			action: "webdav.write",
			resourceType: "node",
			resourceId: folder.id,
			ip: TEST_IP,
			requestId: TEST_REQUEST_ID,
		});
		expect(auditMeta(requireAuditRow(audit, "MKCOL"))).toEqual({
			method: "MKCOL",
			path: rootPath("/newdir"),
			name: "newdir",
		});

		const again = await request(rootPath("/newdir"), { method: "MKCOL" });
		expect(again.status).toBe(405);
		expect(again.headers.get("content-type")).toBe("text/plain; charset=UTF-8");
		expect(await again.text()).toBe("资源已存在");

		const missingParent = await request(rootPath("/missing/child"), {
			method: "MKCOL",
		});
		expect(missingParent.status).toBe(409);
		expect(await missingParent.text()).toBe("父目录不存在");

		const root = await request("/webdav/", { method: "MKCOL" });
		expect(root.status).toBe(400);
		expect(await root.text()).toBe("缺少文件夹名称");
		expect(await auditRows()).toHaveLength(1);
	});

	it("PUT：新建 201、覆盖 204；旧节点进回收站并保留原父级，旧对象仍在，新内容可读，审计完整", async () => {
		const first = await put(rootPath("/report.txt"), "version-1");
		expect(first.status).toBe(201);
		expect(await first.text()).toBe("");
		const v1 = await activeNode(rootId, "report.txt");
		expect(v1.checksum).toBe(sha256Hex("version-1"));
		expect(v1.size).toBe(9);
		const firstPlacement = await activePlacement(v1.id);
		expect(storage.listKeys(defaultConnection.id)).toEqual([
			firstPlacement.objectKey,
		]);

		const getV1 = await request(rootPath("/report.txt"), { method: "GET" });
		expect(getV1.status).toBe(200);
		expect(await getV1.text()).toBe("version-1");

		const second = await put(rootPath("/report.txt"), "version-2-ok");
		expect(second.status).toBe(204);
		expect(await second.text()).toBe("");
		const v2 = await activeNode(rootId, "report.txt");
		expect(v2.id).not.toBe(v1.id);
		expect(v2.checksum).toBe(sha256Hex("version-2-ok"));
		expect(v2.size).toBe(12);
		const secondPlacement = await activePlacement(v2.id);
		expect(secondPlacement.objectKey).not.toBe(firstPlacement.objectKey);

		const trashed = await nodeById(v1.id);
		expect(trashed.deletedAt).not.toBeNull();
		expect(trashed.trashBatchId).not.toBeNull();
		expect(trashed.originalParentId).toBe(rootId);

		// 旧节点对象仍在存储中；新对象另起 key
		expect(
			storage.hasObject(defaultConnection.id, firstPlacement.objectKey),
		).toBe(true);
		expect(storage.listKeys(defaultConnection.id)).toHaveLength(2);

		const getV2 = await request(rootPath("/report.txt"), { method: "GET" });
		expect(getV2.status).toBe(200);
		expect(await getV2.text()).toBe("version-2-ok");

		const rows = await auditRows();
		expect(rows).toHaveLength(2);
		const v1Audit = rows.find((row) => row.resourceId === v1.id);
		const v2Audit = rows.find((row) => row.resourceId === v2.id);
		expect(v1Audit).toBeTruthy();
		expect(v2Audit).toBeTruthy();
		expect(auditMeta(requireAuditRow(v1Audit, "PUT 新建"))).toEqual({
			method: "PUT",
			path: rootPath("/report.txt"),
			size: 9,
		});
		expect(auditMeta(requireAuditRow(v2Audit, "PUT 覆盖"))).toEqual({
			method: "PUT",
			path: rootPath("/report.txt"),
			size: 12,
		});
		for (const row of rows) {
			expect(row.action).toBe("webdav.write");
			expect(row.resourceType).toBe("node");
			expect(row.actorId).toBe(testUserId);
		}
	});

	it("DELETE：204 软删子树并各自保留 originalParentId，写审计；缺失与根 404", async () => {
		expect((await request(rootPath("/docs"), { method: "MKCOL" })).status).toBe(
			201,
		);
		expect((await put(rootPath("/docs/readme.md"), "# hello")).status).toBe(
			201,
		);
		const docs = await activeNode(rootId, "docs");
		const readme = await activeNode(docs.id, "readme.md");

		const deleted = await request(rootPath("/docs"), { method: "DELETE" });
		expect(deleted.status).toBe(204);
		expect(await deleted.text()).toBe("");

		const docsTrashed = await nodeById(docs.id);
		const readmeTrashed = await nodeById(readme.id);
		expect(docsTrashed.deletedAt).not.toBeNull();
		expect(docsTrashed.trashBatchId).not.toBeNull();
		expect(docsTrashed.originalParentId).toBe(rootId);
		expect(readmeTrashed.deletedAt).not.toBeNull();
		expect(readmeTrashed.trashBatchId).not.toBeNull();
		expect(readmeTrashed.originalParentId).toBe(docs.id);

		const rows = await auditRows();
		const deleteAudit = rows.find((row) => auditMeta(row).method === "DELETE");
		expect(deleteAudit).toBeTruthy();
		expect(deleteAudit).toMatchObject({
			action: "webdav.write",
			resourceType: "node",
			resourceId: docs.id,
		});
		expect(auditMeta(requireAuditRow(deleteAudit, "DELETE"))).toEqual({
			method: "DELETE",
			path: rootPath("/docs"),
			name: "docs",
		});

		const missing = await request(rootPath("/missing"), { method: "DELETE" });
		expect(missing.status).toBe(404);
		expect(await missing.text()).toBe("资源不存在");

		const rootDelete = await request("/webdav/", { method: "DELETE" });
		expect(rootDelete.status).toBe(404);
		expect(await rootDelete.text()).toBe("资源不存在");
		expect(
			(await auditRows()).filter((row) => auditMeta(row).method === "DELETE"),
		).toHaveLength(1);
	});

	it("COPY：201/204、Overwrite F 412、自身子树 400、目标旧节点进回收站与审计", async () => {
		expect((await request(rootPath("/dest"), { method: "MKCOL" })).status).toBe(
			201,
		);
		expect(
			(await request(rootPath("/folder"), { method: "MKCOL" })).status,
		).toBe(201);
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		expect(
			(await put(rootPath("/dest/existing.txt"), "old-target")).status,
		).toBe(201);
		const dest = await activeNode(rootId, "dest");
		const oldTarget = await activeNode(dest.id, "existing.txt");
		const oldTargetPlacement = await activePlacement(oldTarget.id);
		const beforeCopyAudit = await auditRows();

		const blocked = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/dest/existing.txt")),
			{ Overwrite: "F" },
		);
		expect(blocked.status).toBe(412);
		expect(await blocked.text()).toBe("目标已存在");
		expect(await auditRows()).toHaveLength(beforeCopyAudit.length);

		const overwritten = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/dest/existing.txt")),
		);
		expect(overwritten.status).toBe(204);
		expect(await overwritten.text()).toBe("");
		const copiedOver = await activeNode(dest.id, "existing.txt");
		expect(copiedOver.id).not.toBe(oldTarget.id);
		expect(
			await (
				await request(rootPath("/dest/existing.txt"), { method: "GET" })
			).text(),
		).toBe("src-body");
		const oldTargetTrashed = await nodeById(oldTarget.id);
		expect(oldTargetTrashed.deletedAt).not.toBeNull();
		expect(oldTargetTrashed.trashBatchId).not.toBeNull();
		expect(oldTargetTrashed.originalParentId).toBe(dest.id);
		expect(
			storage.hasObject(defaultConnection.id, oldTargetPlacement.objectKey),
		).toBe(true);

		const copyAudit = (await auditRows()).find(
			(row) =>
				auditMeta(row).method === "COPY" &&
				auditMeta(row).to === rootPath("/dest/existing.txt"),
		);
		expect(copyAudit).toBeTruthy();
		expect(copyAudit).toMatchObject({
			action: "webdav.write",
			resourceType: "node",
			resourceId: copiedOver.id,
		});
		expect(auditMeta(requireAuditRow(copyAudit, "COPY 覆盖"))).toEqual({
			method: "COPY",
			from: rootPath("/src.txt"),
			to: rootPath("/dest/existing.txt"),
		});

		const copiedNew = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/dest/copied.txt")),
		);
		expect(copiedNew.status).toBe(201);
		const copiedNode = await activeNode(dest.id, "copied.txt");
		expect(
			await (
				await request(rootPath("/dest/copied.txt"), { method: "GET" })
			).text(),
		).toBe("src-body");
		expect((await activeNode(rootId, "src.txt")).id).toBeTruthy();
		const copiedNewAudit = (await auditRows()).find(
			(row) => auditMeta(row).to === rootPath("/dest/copied.txt"),
		);
		expect(copiedNewAudit).toMatchObject({
			action: "webdav.write",
			resourceType: "node",
			resourceId: copiedNode.id,
		});
		expect(auditMeta(requireAuditRow(copiedNewAudit, "COPY 新建"))).toEqual({
			method: "COPY",
			from: rootPath("/src.txt"),
			to: rootPath("/dest/copied.txt"),
		});

		const auditBeforeSelfCopy = await auditRows();
		const selfCopy = await copyOrMove(
			"COPY",
			rootPath("/folder"),
			destinationUrl(rootPath("/folder/sub")),
		);
		expect(selfCopy.status).toBe(400);
		expect(await selfCopy.text()).toBe(
			"不能把文件夹移动或复制到自身及其子目录中",
		);
		expect(
			(
				await db
					.select()
					.from(driveNodes)
					.where(eq(driveNodes.nameNormalized, "sub"))
			).length,
		).toBe(0);
		expect(await auditRows()).toHaveLength(auditBeforeSelfCopy.length);
	});

	it("MOVE：201/204、Overwrite F 412、同路径 403、进自身子树 409、源 404、目标旧节点进回收站与审计", async () => {
		expect((await request(rootPath("/dest"), { method: "MKCOL" })).status).toBe(
			201,
		);
		expect(
			(await request(rootPath("/folder"), { method: "MKCOL" })).status,
		).toBe(201);
		expect((await put(rootPath("/folder/inside.txt"), "inside")).status).toBe(
			201,
		);
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		expect(
			(await put(rootPath("/dest/existing.txt"), "old-target")).status,
		).toBe(201);
		const dest = await activeNode(rootId, "dest");
		const oldTarget = await activeNode(dest.id, "existing.txt");
		const oldTargetPlacement = await activePlacement(oldTarget.id);
		const src = await activeNode(rootId, "src.txt");

		const blocked = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/dest/existing.txt")),
			{ Overwrite: "F" },
		);
		expect(blocked.status).toBe(412);
		expect(await blocked.text()).toBe("目标已存在");

		const same = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/src.txt")),
		);
		expect(same.status).toBe(403);
		expect(await same.text()).toBe("源路径与目标路径相同");

		const sameCaseVariant = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/SRC.TXT")),
		);
		expect(sameCaseVariant.status).toBe(403);
		expect(await sameCaseVariant.text()).toBe("源路径与目标路径相同");

		const intoSubtree = await copyOrMove(
			"MOVE",
			rootPath("/folder"),
			destinationUrl(rootPath("/folder/sub")),
		);
		expect(intoSubtree.status).toBe(409);
		expect(await intoSubtree.text()).toBe("不能把文件夹移动到自身子目录中");
		expect(
			(
				await db
					.select()
					.from(driveNodes)
					.where(eq(driveNodes.nameNormalized, "sub"))
			).length,
		).toBe(0);

		const overwritten = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/dest/existing.txt")),
		);
		expect(overwritten.status).toBe(204);
		expect(await overwritten.text()).toBe("");
		const movedNode = await nodeById(src.id);
		expect(movedNode.deletedAt).toBeNull();
		expect(movedNode.parentId).toBe(dest.id);
		expect(movedNode.name).toBe("existing.txt");
		const oldTargetTrashed = await nodeById(oldTarget.id);
		expect(oldTargetTrashed.deletedAt).not.toBeNull();
		expect(oldTargetTrashed.originalParentId).toBe(dest.id);
		expect(
			storage.hasObject(defaultConnection.id, oldTargetPlacement.objectKey),
		).toBe(true);

		const sourceGone = await request(rootPath("/src.txt"), { method: "GET" });
		expect(sourceGone.status).toBe(404);
		const movedGet = await request(rootPath("/dest/existing.txt"), {
			method: "GET",
		});
		expect(movedGet.status).toBe(200);
		expect(await movedGet.text()).toBe("src-body");

		const moveAudit = (await auditRows()).find(
			(row) =>
				auditMeta(row).method === "MOVE" &&
				auditMeta(row).to === rootPath("/dest/existing.txt"),
		);
		expect(moveAudit).toBeTruthy();
		expect(moveAudit).toMatchObject({
			action: "webdav.write",
			resourceType: "node",
			resourceId: src.id,
		});
		expect(auditMeta(requireAuditRow(moveAudit, "MOVE 覆盖"))).toEqual({
			method: "MOVE",
			from: rootPath("/src.txt"),
			to: rootPath("/dest/existing.txt"),
		});

		expect((await put(rootPath("/move-src.txt"), "move-body")).status).toBe(
			201,
		);
		const moveSrc = await activeNode(rootId, "move-src.txt");
		const movedNew = await copyOrMove(
			"MOVE",
			rootPath("/move-src.txt"),
			destinationUrl(rootPath("/dest/moved.txt")),
		);
		expect(movedNew.status).toBe(201);
		const movedNewNode = await nodeById(moveSrc.id);
		expect(movedNewNode.parentId).toBe(dest.id);
		expect(movedNewNode.name).toBe("moved.txt");
		expect(
			(await request(rootPath("/move-src.txt"), { method: "GET" })).status,
		).toBe(404);
		expect(
			await (
				await request(rootPath("/dest/moved.txt"), { method: "GET" })
			).text(),
		).toBe("move-body");
		const movedNewAudit = (await auditRows()).find(
			(row) => auditMeta(row).to === rootPath("/dest/moved.txt"),
		);
		expect(movedNewAudit).toMatchObject({
			action: "webdav.write",
			resourceType: "node",
			resourceId: moveSrc.id,
		});
		expect(auditMeta(requireAuditRow(movedNewAudit, "MOVE 新建"))).toEqual({
			method: "MOVE",
			from: rootPath("/move-src.txt"),
			to: rootPath("/dest/moved.txt"),
		});
	});

	it("COPY/MOVE 前置顺序：Destination 400、源 404 先于目标父 409 与 Overwrite 412", async () => {
		expect((await put(rootPath("/src.txt"), "src-body")).status).toBe(201);
		expect((await put(rootPath("/existing.txt"), "existing")).status).toBe(201);

		const missingDestination = await copyOrMove(
			"COPY",
			rootPath("/whatever.txt"),
			undefined,
		);
		expect(missingDestination.status).toBe(400);
		expect(await missingDestination.text()).toBe("缺少 Destination");

		const badEncoding = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl("/webdav/%E0%A4%A"),
		);
		expect(badEncoding.status).toBe(400);
		expect(await badEncoding.text()).toBe("Destination 不合法");

		const outsideRoot = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			"http://localhost/other/x",
		);
		expect(outsideRoot.status).toBe(400);
		expect(await outsideRoot.text()).toBe("Destination 不在 WebDAV 根下");

		const emptyDestination = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl("/webdav/"),
		);
		expect(emptyDestination.status).toBe(400);
		expect(await emptyDestination.text()).toBe("Destination 不合法");

		const sourceMissing = await copyOrMove(
			"COPY",
			rootPath("/missing.txt"),
			destinationUrl(rootPath("/target.txt")),
		);
		expect(sourceMissing.status).toBe(404);
		expect(await sourceMissing.text()).toBe("资源不存在");

		const targetParentMissing = await copyOrMove(
			"COPY",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/no-parent/target.txt")),
		);
		expect(targetParentMissing.status).toBe(409);
		expect(await targetParentMissing.text()).toBe("目标父目录不存在");

		// 源缺失先于 Overwrite F 的目标已存在判定
		const missingBeforeOverwrite = await copyOrMove(
			"COPY",
			rootPath("/missing.txt"),
			destinationUrl(rootPath("/existing.txt")),
			{ Overwrite: "F" },
		);
		expect(missingBeforeOverwrite.status).toBe(404);
		expect(await missingBeforeOverwrite.text()).toBe("资源不存在");

		const overwriteBlocked = await copyOrMove(
			"MOVE",
			rootPath("/src.txt"),
			destinationUrl(rootPath("/existing.txt")),
			{ Overwrite: "F" },
		);
		expect(overwriteBlocked.status).toBe(412);
		expect(await overwriteBlocked.text()).toBe("目标已存在");
	});

	it("写门：只读窗口 403 优先于 Redis 500 与锁检查", async () => {
		const syncId = `sync_write_${randomUUID().replace(/-/g, "")}`;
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

		const mkcol = await request(rootPath("/blocked"), { method: "MKCOL" });
		expect(mkcol.status).toBe(403);
		expect(mkcol.headers.get("content-type")).toBe("text/plain; charset=UTF-8");
		expect(await mkcol.text()).toBe("文件空间正在同步，暂时处于只读状态");

		const putRes = await put(rootPath("/blocked.txt"), "blocked");
		expect(putRes.status).toBe(403);
		expect(await putRes.text()).toBe("文件空间正在同步，暂时处于只读状态");
		expect(storage.listKeys(defaultConnection.id)).toEqual([]);

		// 只读窗口优先于锁存储缺失（否则会先报 500）
		const noRedisHandler = buildHandler({ lockStore: null });
		const readonlyFirst = await requestWith(
			noRedisHandler,
			rootPath("/blocked-too"),
			{ method: "MKCOL" },
		);
		expect(readonlyFirst.status).toBe(403);
		expect(await readonlyFirst.text()).toBe(
			"文件空间正在同步，暂时处于只读状态",
		);
		expect(
			(
				await db
					.select()
					.from(driveNodes)
					.where(eq(driveNodes.nameNormalized, "blocked"))
			).length,
		).toBe(0);
		expect(await auditRows()).toHaveLength(0);
	});

	it("写门：锁定 423 与令牌放行，锁门先于 Destination 与业务校验", async () => {
		const fileToken = "opaquelocktoken:11111111-1111-4111-8111-111111111111";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "locked.txt"]),
			fileToken,
			60_000,
		);
		const blocked = await put(rootPath("/locked.txt"), "blocked");
		expect(blocked.status).toBe(423);
		expect(blocked.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);
		expect(await blocked.text()).toBe("资源已被锁定");
		expect(storage.listKeys(defaultConnection.id)).toEqual([]);
		expect(await auditRows()).toHaveLength(0);

		const allowed = await put(rootPath("/locked.txt"), "allowed", {
			If: `(<${fileToken}>)`,
		});
		expect(allowed.status).toBe(201);
		expect(
			await (await request(rootPath("/locked.txt"), { method: "GET" })).text(),
		).toBe("allowed");

		// 锁门先于 Destination 校验：源被锁且缺 Destination 时先报 423
		expect((await put(rootPath("/copy-src.txt"), "copy-src")).status).toBe(201);
		const sourceToken = "opaquelocktoken:22222222-2222-4222-8222-222222222222";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "copy-src.txt"]),
			sourceToken,
			60_000,
		);
		const lockedCopy = await copyOrMove(
			"COPY",
			rootPath("/copy-src.txt"),
			undefined,
		);
		expect(lockedCopy.status).toBe(423);
		expect(await lockedCopy.text()).toBe("资源已被锁定");

		// 目录锁阻止其下写入，带 Lock-Token 放行
		expect(
			(await request(rootPath("/locked-dir"), { method: "MKCOL" })).status,
		).toBe(201);
		const dirToken = "opaquelocktoken:33333333-3333-4333-8333-333333333333";
		await lockStore.setIfAbsent(
			lockKey([testRootName, "locked-dir"]),
			dirToken,
			60_000,
		);
		const childBlocked = await request(rootPath("/locked-dir/child"), {
			method: "MKCOL",
		});
		expect(childBlocked.status).toBe(423);
		const childAllowed = await request(rootPath("/locked-dir/child"), {
			method: "MKCOL",
			headers: { "Lock-Token": `<${dirToken}>` },
		});
		expect(childAllowed.status).toBe(201);
	});

	it("写门：锁存储缺失/读取异常返回 500 既有文案", async () => {
		const missingStore = await requestWith(
			buildHandler({ lockStore: null }),
			rootPath("/missing-store"),
			{ method: "MKCOL" },
		);
		expect(missingStore.status).toBe(500);
		expect(missingStore.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);
		expect(await missingStore.text()).toBe(
			"Redis 不可用，无法安全执行 WebDAV 写操作",
		);

		const down = async (): Promise<never> => {
			throw new Error("redis down");
		};
		const throwingStore: LockStore = {
			get: down,
			setIfAbsent: down,
			compareAndRenew: down,
			compareAndDelete: down,
		};
		const failingStore = await requestWith(
			buildHandler({ lockStore: throwingStore }),
			rootPath("/failing-store"),
			{ method: "PUT", body: "x", headers: { "Content-Length": "1" } },
		);
		expect(failingStore.status).toBe(500);
		expect(failingStore.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);
		expect(await failingStore.text()).toBe("Redis 不可用，无法校验 WebDAV 锁");
		expect(storage.listKeys(defaultConnection.id)).toEqual([]);
		expect(
			(
				await db
					.select()
					.from(driveNodes)
					.where(eq(driveNodes.nameNormalized, "missing-store"))
			).length,
		).toBe(0);
		expect(await auditRows()).toHaveLength(0);
	});

	it("PUT 条件请求：If-None-Match * 与 If-Match 的 412 与放行", async () => {
		expect((await put(rootPath("/cond.txt"), "v1")).status).toBe(201);
		const v1 = await activeNode(rootId, "cond.txt");
		const etag = `"${sha256Hex("v1")}"`;

		const noneMatchStar = await put(rootPath("/cond.txt"), "blocked", {
			"If-None-Match": "*",
		});
		expect(noneMatchStar.status).toBe(412);
		expect(await noneMatchStar.text()).toBe("目标已存在");

		const missingTarget = await put(rootPath("/missing.txt"), "x", {
			"If-Match": etag,
		});
		expect(missingTarget.status).toBe(412);
		expect(await missingTarget.text()).toBe("目标不存在");

		const mismatch = await put(rootPath("/cond.txt"), "blocked", {
			"If-Match": '"wrong-etag"',
		});
		expect(mismatch.status).toBe(412);
		expect(await mismatch.text()).toBe("版本已变化，请刷新后重试");
		expect((await nodeById(v1.id)).deletedAt).toBeNull();
		expect(storage.listKeys(defaultConnection.id)).toHaveLength(1);
		expect(await auditRows()).toHaveLength(1);

		const matched = await put(rootPath("/cond.txt"), "v2", {
			"If-Match": etag,
		});
		expect(matched.status).toBe(204);
		const v2 = await activeNode(rootId, "cond.txt");
		expect(v2.id).not.toBe(v1.id);
		expect((await nodeById(v1.id)).deletedAt).not.toBeNull();
		expect(
			await (await request(rootPath("/cond.txt"), { method: "GET" })).text(),
		).toBe("v2");

		const starMatch = await put(rootPath("/cond.txt"), "v3", {
			"If-Match": "*",
		});
		expect(starMatch.status).toBe(204);
		expect(
			await (await request(rootPath("/cond.txt"), { method: "GET" })).text(),
		).toBe("v3");

		const fresh = await put(rootPath("/fresh.txt"), "fresh", {
			"If-None-Match": "*",
		});
		expect(fresh.status).toBe(201);
		expect(
			await (await request(rootPath("/fresh.txt"), { method: "GET" })).text(),
		).toBe("fresh");
	});

	it("PUT 配额预检：声明 Content-Length 超过单文件上限返回 400 且不落节点/对象；边界内成功", async () => {
		const originalQuota = await getQuotaSettings(db);
		try {
			await saveQuotaSettings(db, { maxFileSizeBytes: 5 });
			const auditBefore = (await auditRows()).length;
			const overLimit = await put(rootPath("/over-limit.txt"), "123456");
			expect(overLimit.status).toBe(400);
			expect(overLimit.headers.get("content-type")).toBe(
				"text/plain; charset=UTF-8",
			);
			expect(await overLimit.text()).toBe("文件大小超过系统限制");
			expect(storage.listKeys(defaultConnection.id)).toEqual([]);
			expect(await auditRows()).toHaveLength(auditBefore);
			expect(
				(await request(rootPath("/over-limit.txt"), { method: "GET" })).status,
			).toBe(404);

			const atLimit = await put(rootPath("/at-limit.txt"), "12345");
			expect(atLimit.status).toBe(201);
			expect(
				await (
					await request(rootPath("/at-limit.txt"), { method: "GET" })
				).text(),
			).toBe("12345");
			expect(storage.listKeys(defaultConnection.id)).toHaveLength(1);
		} finally {
			await saveQuotaSettings(db, {
				maxFileSizeBytes: originalQuota.maxFileSizeBytes,
			});
		}
	});
	it("PUT 物理写入失败：500 文案、旧文件保留、不写审计、清理临时对象", async () => {
		expect((await put(rootPath("/report.txt"), "version-1")).status).toBe(201);
		const v1 = await activeNode(rootId, "report.txt");
		const v1Placement = await activePlacement(v1.id);
		const auditBefore = await auditRows();

		failNextPut = true;
		const failedOverwrite = await put(
			rootPath("/report.txt"),
			"version-2-failed",
		);
		expect(failedOverwrite.status).toBe(500);
		expect(failedOverwrite.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);
		expect(await failedOverwrite.text()).toBe(
			"写入对象失败：simulated storage write failure",
		);

		const v1AfterFail = await nodeById(v1.id);
		expect(v1AfterFail.deletedAt).toBeNull();
		expect(
			await (await request(rootPath("/report.txt"), { method: "GET" })).text(),
		).toBe("version-1");
		expect(storage.listKeys(defaultConnection.id)).toEqual([
			v1Placement.objectKey,
		]);
		expect(await auditRows()).toHaveLength(auditBefore.length);

		failNextPut = true;
		const failedCreate = await put(rootPath("/failed-new.txt"), "new-content");
		expect(failedCreate.status).toBe(500);
		expect(await failedCreate.text()).toBe(
			"写入对象失败：simulated storage write failure",
		);
		expect(
			(
				await db
					.select()
					.from(driveNodes)
					.where(eq(driveNodes.nameNormalized, "failed-new.txt"))
			).length,
		).toBe(0);
		expect(storage.listKeys(defaultConnection.id)).toEqual([
			v1Placement.objectKey,
		]);
		expect(await auditRows()).toHaveLength(auditBefore.length);
	});

	it("错误映射：ORPC 错误与未知错误保持既有状态码、文案与响应头", async () => {
		const challenge = 'Basic realm="CloudStorage WebDAV", charset="UTF-8"';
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
				challenge,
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
				name: "GONE 已删除",
				error: new ORPCError("GONE", { message: "已删除" }),
				status: 410,
				body: "已删除",
				contentType: "text/plain; charset=UTF-8",
			},
			{
				name: "ORPC 内部错误带消息",
				error: new ORPCError("INTERNAL_SERVER_ERROR", {
					message: "内部故障",
				}),
				status: 500,
				body: "内部故障",
				contentType: "text/plain; charset=UTF-8",
			},
			{
				name: "普通错误带消息",
				error: new Error("boom"),
				status: 500,
				body: "boom",
				contentType: "text/plain; charset=UTF-8",
			},
			{
				name: "普通错误无消息",
				error: new Error(""),
				status: 500,
				body: "服务器内部错误",
				contentType: "text/plain; charset=UTF-8",
			},
			{
				name: "非 Error 抛出值",
				error: "not-an-error",
				status: 500,
				body: "服务器内部错误",
				contentType: "text/plain; charset=UTF-8",
			},
		];

		for (const testCase of cases) {
			const errorHandler = buildHandler({
				createFileSpace: () =>
					({
						isWritable: async () => true,
						createFolder: async () => {
							throw testCase.error;
						},
					}) as unknown as FileSpace,
			});
			const res = await requestWith(errorHandler, rootPath("/mapped"), {
				method: "MKCOL",
			});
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
