import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ApiUser, Context } from "@cloudstorage/api/context";
import { filesRouter } from "@cloudstorage/api/routers/files";
import { trashRouter } from "@cloudstorage/api/routers/trash";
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
	syncTasks,
	user as userTable,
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
	const envPath = join(process.cwd(), "apps/server/.env");
	if (existsSync(envPath)) {
		const text = readFileSync(envPath, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const match = line.match(/^DATABASE_URL=(.*)$/);
			if (match?.[1]) {
				return match[1].trim().replace(/^["']|["']$/g, "");
			}
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行 files/trash router 集成测试");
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

describe("files & trash oRPC routers integration", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let testRootId: string;
	let testActorId: string;
	const trackedNodeIds = new Set<string>();
	const trackedSyncTaskIds = new Set<string>();

	function buildContext(): Context {
		const nowIso = new Date().toISOString();
		const user: ApiUser = {
			id: testActorId,
			name: "Router Test Admin",
			email: `${testActorId}@example.test`,
			emailVerified: true,
			username: testActorId,
			displayUsername: testActorId,
			role: "founder",
			mustChangePassword: false,
			disabled: false,
			createdAt: nowIso,
			updatedAt: nowIso,
		};
		return {
			db,
			auth: {} as Context["auth"],
			session: {
				user: {
					id: user.id,
					name: user.name,
					email: user.email,
				},
			} as unknown as NonNullable<Context["session"]>,
			user,
			requestHeaders: new Headers(),
			setCookie: () => undefined,
			ip: "127.0.0.1",
			requestId: `req_${randomUUID().slice(0, 8)}`,
			env: {
				APP_URL: "http://localhost:3001",
				BETTER_AUTH_SECRET: "test-secret",
				STORAGE_ENCRYPTION_KEY: "test-key",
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

	async function insertSyncTask(status: string): Promise<string> {
		const id = `sync_rt_${randomUUID().replace(/-/g, "")}`;
		await db.insert(syncTasks).values({
			id,
			sourceConnectionId: defaultConnection.id,
			targetConnectionId: defaultConnection.id,
			status,
		});
		trackedSyncTaskIds.add(id);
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
			const id = `conn_rt_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "Router 测试默认连接",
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
		if (createdDefaultConnection && defaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		trackedNodeIds.clear();
		trackedSyncTaskIds.clear();
		testActorId = `user_rt_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const now = new Date();
		await db.insert(userTable).values({
			id: testActorId,
			name: "Router Test Admin",
			email: `${testActorId}@example.test`,
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		});

		testRootId = `node_rtroot_${randomUUID().replace(/-/g, "")}`;
		const name = `__rt_test_${testRootId}__`;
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
		if (trackedSyncTaskIds.size > 0) {
			await db
				.delete(syncTasks)
				.where(inArray(syncTasks.id, [...trackedSyncTaskIds]));
		}
		await db.delete(auditLogs).where(eq(auditLogs.actorId, testActorId));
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
		await db.delete(userTable).where(eq(userTable.id, testActorId));
	});

	it("同步任务处于 queued/running/paused 时，trash.deleteForever 与 trash.empty 返回 FORBIDDEN", async () => {
		const context = buildContext();
		const created = await call(
			filesRouter.createTextFile,
			{ parentId: testRootId, name: "guarded.txt", content: "hello" },
			{ context },
		);
		await call(filesRouter.delete, { ids: [created.node.id] }, { context });

		for (const status of ["queued", "running", "paused"] as const) {
			const taskId = await insertSyncTask(status);
			await expect(
				call(
					trashRouter.deleteForever,
					{ ids: [created.node.id] },
					{ context },
				),
			).rejects.toMatchObject({ code: "FORBIDDEN" });

			await expect(
				call(trashRouter.empty, undefined, { context }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });

			await db.delete(syncTasks).where(eq(syncTasks.id, taskId));
			trackedSyncTaskIds.delete(taskId);
		}
	});

	it("files 写操作（createFolder/createTextFile/rename/move/copy/delete）经 FileSpace 端到端生效并写入审计日志", async () => {
		const context = buildContext();

		// 1. createFolder
		const folderA = await call(
			filesRouter.createFolder,
			{ parentId: testRootId, name: "FolderA" },
			{ context },
		);
		expect(folderA.node.type).toBe("folder");
		expect(folderA.node.name).toBe("FolderA");

		const folderB = await call(
			filesRouter.createFolder,
			{ parentId: testRootId, name: "FolderB" },
			{ context },
		);

		// 2. createTextFile
		const note = await call(
			filesRouter.createTextFile,
			{ parentId: folderA.node.id, name: "hello.txt", content: "hello world" },
			{ context },
		);
		expect(note.node.type).toBe("file");
		expect(note.node.size).toBe(11);

		const [notePlacement] = await db
			.select()
			.from(objectPlacements)
			.where(eq(objectPlacements.nodeId, note.node.id));
		expect(notePlacement).toBeDefined();
		expect(
			storage.hasObject(defaultConnection.id, notePlacement?.objectKey ?? ""),
		).toBe(true);

		// 3. rename (folder with dot keeps extension null; file keeps isFavorite)
		const renamedFolder = await call(
			filesRouter.rename,
			{ id: folderA.node.id, name: "v1.0" },
			{ context },
		);
		expect(renamedFolder.node.name).toBe("v1.0");
		expect(renamedFolder.node.extension).toBeNull();

		await db.insert(adminFavorites).values({
			id: `fav_rt_${randomUUID().replace(/-/g, "")}`,
			userId: testActorId,
			nodeId: note.node.id,
		});
		const renamedNote = await call(
			filesRouter.rename,
			{ id: note.node.id, name: "hello-renamed.md" },
			{ context },
		);
		expect(renamedNote.node.name).toBe("hello-renamed.md");
		expect(renamedNote.node.extension).toBe("md");
		expect(renamedNote.node.isFavorite).toBe(true);

		// 4. move
		const moveRes = await call(
			filesRouter.move,
			{ ids: [renamedNote.node.id], targetId: folderB.node.id },
			{ context },
		);
		expect(moveRes).toEqual({ moved: 1 });

		// 5. copy (recursive folder copy including physical object)
		const copyRes = await call(
			filesRouter.copy,
			{ ids: [folderB.node.id], targetId: testRootId },
			{ context },
		);
		expect(copyRes).toEqual({ copied: 1 });

		const rootChildren = await call(
			filesRouter.list,
			{ parentId: testRootId },
			{ context },
		);
		const copiedFolder = rootChildren.items.find(
			(item) => item.id !== folderB.node.id && item.name.startsWith("FolderB"),
		);
		expect(copiedFolder).toBeDefined();
		const copiedChildren = await call(
			filesRouter.list,
			{ parentId: copiedFolder?.id ?? null },
			{ context },
		);
		expect(copiedChildren.items).toHaveLength(1);
		expect(copiedChildren.items[0]?.name).toBe("hello-renamed.md");

		// 6. delete nested folder -> each node preserves its own originalParentId & revokes shares
		const shareId = `share_rt_${randomUUID().replace(/-/g, "")}`;
		await db.insert(shareLinks).values({
			id: shareId,
			nodeId: renamedNote.node.id,
			tokenHash: `hash_${randomUUID()}`,
		});

		const delRes = await call(
			filesRouter.delete,
			{ ids: [folderB.node.id] },
			{ context },
		);
		expect(delRes).toEqual({ deleted: 1 });

		const [deletedFolderRow] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, folderB.node.id));
		const [deletedChildRow] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, renamedNote.node.id));
		expect(deletedFolderRow?.originalParentId).toBe(testRootId);
		expect(deletedChildRow?.originalParentId).toBe(folderB.node.id);

		const [revokedShare] = await db
			.select()
			.from(shareLinks)
			.where(eq(shareLinks.id, shareId));
		expect(revokedShare?.revokedAt).not.toBeNull();

		// Audit logs recorded for all write actions
		const logs = await db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.actorId, testActorId));
		const actions = new Set(logs.map((row) => row.action));
		expect(actions).toContain("file.create_folder");
		expect(actions).toContain("file.upload");
		expect(actions).toContain("file.rename");
		expect(actions).toContain("file.move");
		expect(actions).toContain("file.copy");
		expect(actions).toContain("file.delete");
	});

	it("trash.restore 与 trash.deleteForever 经 FileSpace 正常工作并记录审计日志", async () => {
		const context = buildContext();

		const file1 = await call(
			filesRouter.createTextFile,
			{ parentId: testRootId, name: "doc.txt", content: "v1" },
			{ context },
		);
		const [placement1] = await db
			.select()
			.from(objectPlacements)
			.where(eq(objectPlacements.nodeId, file1.node.id));

		await call(filesRouter.delete, { ids: [file1.node.id] }, { context });

		// Create a conflicting file with the same name
		await call(
			filesRouter.createTextFile,
			{ parentId: testRootId, name: "doc.txt", content: "v2" },
			{ context },
		);

		// conflict: cancel should report failure
		const cancelRes = await call(
			trashRouter.restore,
			{ ids: [file1.node.id], conflict: "cancel" },
			{ context },
		);
		expect(cancelRes.restored).toEqual([]);
		expect(cancelRes.failed).toHaveLength(1);

		// conflict: suffix should restore with unique name
		const suffixRes = await call(
			trashRouter.restore,
			{ ids: [file1.node.id], conflict: "suffix" },
			{ context },
		);
		expect(suffixRes.restored).toEqual([file1.node.id]);
		expect(suffixRes.failed).toEqual([]);

		// Move back to trash and deleteForever
		await call(filesRouter.delete, { ids: [file1.node.id] }, { context });
		const purgeRes = await call(
			trashRouter.deleteForever,
			{ ids: [file1.node.id] },
			{ context },
		);
		expect(purgeRes).toEqual({ deleted: 1 });

		const remaining = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, file1.node.id));
		expect(remaining).toHaveLength(0);
		expect(
			storage.hasObject(defaultConnection.id, placement1?.objectKey ?? ""),
		).toBe(false);
		expect(storage.removedThumbnails).toContain(file1.node.id);

		const logs = await db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.actorId, testActorId));
		const actions = new Set(logs.map((row) => row.action));
		expect(actions).toContain("file.restore");
		expect(actions).toContain("file.delete_forever");
	});

	it("trash.deleteForever 仅清除回收站中的节点，忽略活跃节点与重复 ID", async () => {
		const context = buildContext();
		const activeFile = await call(
			filesRouter.createTextFile,
			{ parentId: testRootId, name: "still-active.txt", content: "keep" },
			{ context },
		);
		const trashedFile = await call(
			filesRouter.createTextFile,
			{ parentId: testRootId, name: "to-purge.txt", content: "bye" },
			{ context },
		);
		await call(filesRouter.delete, { ids: [trashedFile.node.id] }, { context });

		const res = await call(
			trashRouter.deleteForever,
			{ ids: [activeFile.node.id, trashedFile.node.id, trashedFile.node.id] },
			{ context },
		);
		expect(res).toEqual({ deleted: 1 });

		const [stillThere] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, activeFile.node.id));
		expect(stillThere).toBeDefined();
		expect(stillThere?.deletedAt).toBeNull();
	});
});
