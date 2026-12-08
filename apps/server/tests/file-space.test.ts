import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createFileSpace } from "@cloudstorage/api/file-space";
import {
	adminFavorites,
	adminRecentItems,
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
	throw new Error(
		"未配置 DATABASE_URL，无法运行 FileSpace PostgreSQL 集成测试",
	);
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

describe("FileSpace PostgreSQL integration", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let testRootId: string;
	const trackedNodeIds = new Set<string>();
	const trackedSyncTaskIds = new Set<string>();
	const trackedConnectionIds = new Set<string>();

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
			const id = `conn_fstest_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "FileSpace 测试默认连接",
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
		trackedConnectionIds.clear();

		testRootId = `node_fsroot_${randomUUID().replace(/-/g, "")}`;
		const name = `__fs_test_${testRootId}__`;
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
		if (trackedSyncTaskIds.size > 0) {
			await db
				.delete(syncTasks)
				.where(inArray(syncTasks.id, [...trackedSyncTaskIds]));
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
		if (trackedConnectionIds.size > 0) {
			await db
				.delete(storageConnections)
				.where(inArray(storageConnections.id, [...trackedConnectionIds]));
		}
	});

	async function insertSyncTask(status: string): Promise<string> {
		const id = `sync_fstest_${randomUUID().replace(/-/g, "")}`;
		await db.insert(syncTasks).values({
			id,
			sourceConnectionId: defaultConnection.id,
			targetConnectionId: defaultConnection.id,
			status,
		});
		trackedSyncTaskIds.add(id);
		return id;
	}

	it("场景 1a: 同步只读守卫在 queued/running/paused 时拦截写入，completed/cancelled 时放行", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });
		expect(await fileSpace.isWritable()).toBe(true);

		for (const blockedStatus of ["queued", "running", "paused"] as const) {
			const taskId = await insertSyncTask(blockedStatus);
			expect(await fileSpace.isWritable()).toBe(false);
			await expect(
				fileSpace.createFolder({
					parentId: testRootId,
					name: `blocked-${blockedStatus}`,
					actorId: "actor-1",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await db.delete(syncTasks).where(eq(syncTasks.id, taskId));
			trackedSyncTaskIds.delete(taskId);
		}

		for (const allowedStatus of ["completed", "cancelled"] as const) {
			const taskId = await insertSyncTask(allowedStatus);
			expect(await fileSpace.isWritable()).toBe(true);
			const folder = await fileSpace.createFolder({
				parentId: testRootId,
				name: `allowed-${allowedStatus}`,
				actorId: "actor-1",
			});
			expect(folder.name).toBe(`allowed-${allowedStatus}`);
			expect(folder.parentId).toBe(testRootId);
			await db.delete(syncTasks).where(eq(syncTasks.id, taskId));
			trackedSyncTaskIds.delete(taskId);
		}
	});

	it("场景 4: ensureFolderPath 幂等创建多级目录，遇到同名文件节点时报错", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });

		const first = await fileSpace.ensureFolderPath({
			parentId: testRootId,
			segments: ["Docs", "2026", "Reports"],
			actorId: "actor-1",
		});
		expect(first.folderId).toBeTruthy();
		expect(first.created).toHaveLength(3);

		// 再次调用应幂等返回同一目录 ID 且不重复创建
		const second = await fileSpace.ensureFolderPath({
			parentId: testRootId,
			segments: ["docs", "2026", "Reports"],
			actorId: "actor-1",
		});
		expect(second.folderId).toBe(first.folderId);
		expect(second.created).toHaveLength(0);

		// 在 Reports 下插入一个同名文件，然后尝试将其当作路径段
		const fileId = `node_fsfile_${randomUUID().replace(/-/g, "")}`;
		await db.insert(driveNodes).values({
			id: fileId,
			parentId: first.folderId,
			parentKey: first.folderId ?? "root",
			name: "summary.txt",
			nameNormalized: "summary.txt",
			type: "file",
			size: 10,
		});

		await expect(
			fileSpace.ensureFolderPath({
				parentId: first.folderId,
				segments: ["summary.txt", "nested"],
				actorId: "actor-1",
			}),
		).rejects.toSatisfy(
			(err: unknown) => err instanceof ORPCError && err.code === "CONFLICT",
		);
	});

	it("场景 2: commitFile overwrite 原子软删旧节点保留 originalParentId、撤销分享；事务回滚时旧文件完好且补偿删除新物理对象", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });

		// 先写入旧文件并创建分享链接
		const initial = await fileSpace.commitFile({
			parentId: testRootId,
			name: "report.txt",
			mimeType: "text/plain",
			source: { kind: "bytes", content: Buffer.from("v1-content") },
			actorId: "actor-1",
		});
		expect(initial.skipped).toBe(false);
		const oldNode = requireValue(initial.node, "initial.node");
		const shareId = `share_fstest_${randomUUID().replace(/-/g, "")}`;
		await db.insert(shareLinks).values({
			id: shareId,
			nodeId: oldNode.id,
			tokenHash: `hash_${randomUUID()}`,
		});

		const oldKeys = storage.listKeys(defaultConnection.id);
		expect(oldKeys).toHaveLength(1);

		// 1) 模拟数据库事务提交失败：旧节点与分享必须完好无损，新物理对象被补偿删除
		const failingDb = new Proxy(db, {
			get(target, prop, receiver) {
				if (prop === "transaction") {
					return async (fn: Parameters<Database["transaction"]>[0]) =>
						target.transaction(async (tx) => {
							await fn(tx);
							throw new Error("simulated db commit failure");
						});
				}
				return Reflect.get(target, prop, receiver);
			},
		});
		const failingSpace = createFileSpace({ db: failingDb, storage, queue });
		await expect(
			failingSpace.commitFile({
				parentId: testRootId,
				name: "report.txt",
				conflict: "overwrite",
				source: { kind: "bytes", content: Buffer.from("v2-failed") },
				actorId: "actor-1",
			}),
		).rejects.toThrow("simulated db commit failure");

		// 校验旧节点未删、分享未撤销、新物理对象已补偿删除
		const [stillActive] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, oldNode.id));
		expect(stillActive?.deletedAt).toBeNull();
		expect(stillActive?.originalParentId).toBeNull();
		const [stillActiveShare] = await db
			.select()
			.from(shareLinks)
			.where(eq(shareLinks.id, shareId));
		expect(stillActiveShare?.revokedAt).toBeNull();
		expect(storage.listKeys(defaultConnection.id)).toEqual(oldKeys);

		// 2) 正常 overwrite 成功：旧节点软删入回收站并写入 originalParentId，分享被撤销，新节点生效
		const overwritten = await fileSpace.commitFile({
			parentId: testRootId,
			name: "report.txt",
			conflict: "overwrite",
			source: { kind: "bytes", content: Buffer.from("v2-success") },
			actorId: "actor-2",
		});
		expect(overwritten.skipped).toBe(false);
		expect(overwritten.node?.id).not.toBe(oldNode.id);
		expect(overwritten.overwrittenNodeIds).toEqual([oldNode.id]);

		const [trashedOld] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, oldNode.id));
		expect(trashedOld?.deletedAt).not.toBeNull();
		expect(trashedOld?.originalParentId).toBe(testRootId);
		expect(trashedOld?.trashBatchId).toBeTruthy();

		const [revokedShare] = await db
			.select()
			.from(shareLinks)
			.where(eq(shareLinks.id, shareId));
		expect(revokedShare?.revokedAt).not.toBeNull();
	});

	it("场景 3: commitFile 支持 keepBoth/skip、预落盘 object 来源与图片缩略图入队（入队失败不回滚）", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });

		// 图片文件（bytes 来源）应自动入队 thumbnail.generate
		const img1 = await fileSpace.commitFile({
			parentId: testRootId,
			name: "photo.png",
			mimeType: "image/png",
			source: { kind: "bytes", content: Buffer.from("fake-png-1") },
		});
		expect(img1.skipped).toBe(false);
		const img1Node = requireValue(img1.node, "img1.node");
		expect(queue.jobs).toEqual([
			{ name: "thumbnail.generate", payload: { nodeId: img1Node.id } },
		]);

		// keepBoth 应生成 photo (1).png 且使用已落盘 object 来源，队列失败时也不回滚
		const preKey = `pre-${randomUUID()}.png`;
		const adapter = storage.adapterFor(defaultConnection);
		await adapter.putObject(preKey, Buffer.from("fake-png-2"), {
			contentType: "image/png",
		});
		queue.failNext(new Error("queue temporarily unavailable"));

		const img2 = await fileSpace.commitFile({
			parentId: testRootId,
			name: "photo.png",
			mimeType: "image/png",
			conflict: "keepBoth",
			source: {
				kind: "object",
				connectionId: defaultConnection.id,
				objectKey: preKey,
				size: 10,
				checksum: "abc123",
			},
		});
		expect(img2.skipped).toBe(false);
		const img2Node = requireValue(img2.node, "img2.node");
		expect(img2Node.name).toBe("photo (1).png");
		const [persistedImg2] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, img2Node.id));
		expect(persistedImg2?.name).toBe("photo (1).png");

		// SVG 图片不应入队缩略图
		const jobsBeforeSvg = queue.jobs.length;
		await fileSpace.commitFile({
			parentId: testRootId,
			name: "icon.svg",
			mimeType: "image/svg+xml",
			source: { kind: "bytes", content: Buffer.from("<svg/>") },
		});
		expect(queue.jobs.length).toBe(jobsBeforeSvg);

		// skip 策略在同名存在时直接跳过，不写入新对象
		const keysBeforeSkip = storage.listKeys(defaultConnection.id);
		const skipped = await fileSpace.commitFile({
			parentId: testRootId,
			name: "photo.png",
			conflict: "skip",
			source: { kind: "bytes", content: Buffer.from("should-not-write") },
		});
		expect(skipped.skipped).toBe(true);
		expect(skipped.node).toBeNull();
		expect(skipped.existing?.id).toBe(img1Node.id);
		expect(storage.listKeys(defaultConnection.id)).toEqual(keysBeforeSkip);
	});

	it("场景 5: rename 校验重名；move 防循环嵌套（自身与子孙目录被拒）并支持跨目录移动+改名+覆盖", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });

		const dirA = await fileSpace.createFolder({
			parentId: testRootId,
			name: "DirA",
		});
		const dirB = await fileSpace.createFolder({
			parentId: dirA.id,
			name: "DirB",
		});
		const dirC = await fileSpace.createFolder({
			parentId: dirB.id,
			name: "DirC",
		});
		const dirOther = await fileSpace.createFolder({
			parentId: testRootId,
			name: "Other",
		});

		// rename 正常改名与同级重名拦截
		const renamed = await fileSpace.rename({
			nodeId: dirOther.id,
			name: "OtherRenamed",
		});
		expect(renamed.node.name).toBe("OtherRenamed");
		expect(renamed.previousName).toBe("Other");
		await expect(
			fileSpace.rename({ nodeId: dirOther.id, name: "dira" }),
		).rejects.toMatchObject({ code: "CONFLICT" });

		// move 移入自身被拒
		await expect(
			fileSpace.move({ nodeIds: [dirA.id], targetParentId: dirA.id }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		// move 移入子目录 / 孙目录被拒
		await expect(
			fileSpace.move({ nodeIds: [dirA.id], targetParentId: dirB.id }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			fileSpace.move({ nodeIds: [dirA.id], targetParentId: dirC.id }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		// WebDAV 友好：单节点跨目录移动 + 改名 + overwrite 原子覆盖目标
		const f1 = await fileSpace.commitFile({
			parentId: dirA.id,
			name: "source.txt",
			source: { kind: "bytes", content: Buffer.from("src") },
		});
		const existingDest = await fileSpace.commitFile({
			parentId: dirOther.id,
			name: "target.txt",
			source: { kind: "bytes", content: Buffer.from("old-dest") },
		});

		const f1Node = requireValue(f1.node, "f1.node");
		const existingDestNode = requireValue(
			existingDest.node,
			"existingDest.node",
		);

		// 未传 overwrite 时报 CONFLICT
		await expect(
			fileSpace.move({
				nodeIds: [f1Node.id],
				targetParentId: dirOther.id,
				newName: "target.txt",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });

		// overwrite: true 时原子软删旧目标并保留其 originalParentId
		const moved = await fileSpace.move({
			nodeIds: [f1Node.id],
			targetParentId: dirOther.id,
			newName: "target.txt",
			overwrite: true,
		});
		expect(moved.moved).toHaveLength(1);
		expect(moved.moved[0]?.parentId).toBe(dirOther.id);
		expect(moved.moved[0]?.name).toBe("target.txt");
		expect(moved.overwrittenNodeIds).toEqual([existingDestNode.id]);

		const [trashedDest] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, existingDestNode.id));
		expect(trashedDest?.deletedAt).not.toBeNull();
		expect(trashedDest?.originalParentId).toBe(dirOther.id);
	});

	it("场景 6: copy 递归复制子树并独立复制物理对象、重名自动加后缀、图片入队、失败时补偿清理已复制物理对象", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });

		const srcFolder = await fileSpace.createFolder({
			parentId: testRootId,
			name: "Album",
		});
		const subFolder = await fileSpace.createFolder({
			parentId: srcFolder.id,
			name: "Sub",
		});
		const pic = await fileSpace.commitFile({
			parentId: subFolder.id,
			name: "cat.jpg",
			mimeType: "image/jpeg",
			source: { kind: "bytes", content: Buffer.from("cat-jpeg-bytes") },
		});
		const picNode = requireValue(pic.node, "pic.node");
		queue.clear();

		// 同目录复制应自动追加 (1) 后缀并独立复制物理对象
		const copied = await fileSpace.copy({
			nodeIds: [srcFolder.id],
			targetParentId: testRootId,
			actorId: "actor-1",
		});
		expect(copied.copied).toHaveLength(1);
		const copiedRoot = requireValue(copied.copied[0], "copiedRoot");
		expect(copiedRoot.name).toBe("Album (1)");

		// 校验子树节点与独立物理对象键
		const copiedChildren = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.parentId, copiedRoot.id));
		expect(copiedChildren).toHaveLength(1);
		const copiedSub = requireValue(copiedChildren[0], "copiedSub");
		expect(copiedSub.name).toBe("Sub");

		const copiedFiles = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.parentId, copiedSub.id));
		expect(copiedFiles).toHaveLength(1);
		const copiedPic = requireValue(copiedFiles[0], "copiedPic");
		expect(copiedPic.name).toBe("cat.jpg");
		expect(copiedPic.id).not.toBe(picNode.id);

		const [origPlacement] = await db
			.select()
			.from(objectPlacements)
			.where(eq(objectPlacements.nodeId, picNode.id));
		const [copyPlacement] = await db
			.select()
			.from(objectPlacements)
			.where(eq(objectPlacements.nodeId, copiedPic.id));
		const origPlc = requireValue(origPlacement, "origPlacement");
		const copyPlc = requireValue(copyPlacement, "copyPlacement");
		expect(copyPlc.objectKey).not.toBe(origPlc.objectKey);
		expect(
			storage
				.readObject(defaultConnection.id, copyPlc.objectKey)
				?.toString("utf8"),
		).toBe("cat-jpeg-bytes");

		// 复制的图片节点应入队缩略图
		expect(queue.jobs).toEqual([
			{ name: "thumbnail.generate", payload: { nodeId: copiedPic.id } },
		]);

		// 模拟 DB 事务失败：刚复制的新物理对象必须被补偿删除
		const keysBeforeFail = new Set(storage.listKeys(defaultConnection.id));
		const failingDb = new Proxy(db, {
			get(target, prop, receiver) {
				if (prop === "transaction") {
					return async (fn: Parameters<Database["transaction"]>[0]) =>
						target.transaction(async (tx) => {
							await fn(tx);
							throw new Error("simulated copy tx failure");
						});
				}
				return Reflect.get(target, prop, receiver);
			},
		});
		const failingSpace = createFileSpace({ db: failingDb, storage, queue });
		await expect(
			failingSpace.copy({
				nodeIds: [srcFolder.id],
				targetParentId: testRootId,
			}),
		).rejects.toThrow("simulated copy tx failure");
		expect(new Set(storage.listKeys(defaultConnection.id))).toEqual(
			keysBeforeFail,
		);
	});

	it("场景 1b: 同步只读守卫拦截 commitFile/moveToTrash/restoreFromTrash/purge/emptyTrash", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });
		const file = await fileSpace.commitFile({
			parentId: testRootId,
			name: "guard.txt",
			source: { kind: "bytes", content: Buffer.from("guard") },
		});

		const guardNode = requireValue(file.node, "file.node");

		await insertSyncTask("running");

		await expect(
			fileSpace.commitFile({
				parentId: testRootId,
				name: "new.txt",
				source: { kind: "bytes", content: Buffer.from("x") },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await expect(
			fileSpace.moveToTrash({ nodeIds: [guardNode.id] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await expect(
			fileSpace.restoreFromTrash({
				nodeIds: [guardNode.id],
				conflict: "cancel",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await expect(
			fileSpace.purge({ nodeIds: [guardNode.id] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		await expect(fileSpace.emptyTrash()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("场景 7: moveToTrash 保留每层节点的 originalParentId 并撤销分享；restoreFromTrash 支持原父目录已删回退根目录及 cancel/suffix 冲突", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });

		const parentFolder = await fileSpace.createFolder({
			parentId: testRootId,
			name: "ParentDir",
		});
		const childFolder = await fileSpace.createFolder({
			parentId: parentFolder.id,
			name: "ChildDir",
		});
		const leafFile = await fileSpace.commitFile({
			parentId: childFolder.id,
			name: "leaf.txt",
			source: { kind: "bytes", content: Buffer.from("leaf-data") },
		});
		const leafNode = requireValue(leafFile.node, "leafFile.node");
		const shareId = `share_fstest_${randomUUID().replace(/-/g, "")}`;
		await db.insert(shareLinks).values({
			id: shareId,
			nodeId: leafNode.id,
			tokenHash: `hash_${randomUUID()}`,
		});

		// 软删整棵子树
		const trashRes = await fileSpace.moveToTrash({
			nodeIds: [parentFolder.id],
			actorId: "actor-1",
		});
		expect(trashRes.trashed).toHaveLength(1);
		expect(trashRes.trashed[0]?.subtreeSize).toBe(3);

		// 校验每一层节点都保留自己原本的 parentId（而非全部覆写成根节点的 parentId）
		const [tParent] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, parentFolder.id));
		const [tChild] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, childFolder.id));
		const [tLeaf] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, leafNode.id));
		expect(tParent?.originalParentId).toBe(testRootId);
		expect(tChild?.originalParentId).toBe(parentFolder.id);
		expect(tLeaf?.originalParentId).toBe(childFolder.id);

		const [revokedShare] = await db
			.select()
			.from(shareLinks)
			.where(eq(shareLinks.id, shareId));
		expect(revokedShare?.revokedAt).not.toBeNull();

		// 1) 在 testRootId 创建同名 ParentDir 制造恢复冲突
		await fileSpace.createFolder({
			parentId: testRootId,
			name: "ParentDir",
		});

		// conflict: "cancel" 应返回失败项且保持回收站状态
		const cancelled = await fileSpace.restoreFromTrash({
			nodeIds: [parentFolder.id],
			conflict: "cancel",
		});
		expect(cancelled.restored).toHaveLength(0);
		expect(cancelled.failed).toHaveLength(1);
		expect(cancelled.failed[0]?.id).toBe(parentFolder.id);

		// conflict: "suffix" 应追加后缀恢复整棵子树
		const restoredWithSuffix = await fileSpace.restoreFromTrash({
			nodeIds: [parentFolder.id],
			conflict: "suffix",
		});
		expect(restoredWithSuffix.failed).toHaveLength(0);
		expect(restoredWithSuffix.restored).toEqual([
			{ id: parentFolder.id, name: "ParentDir (1)", parentId: testRootId },
		]);
		const [restoredLeaf] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, leafNode.id));
		expect(restoredLeaf?.deletedAt).toBeNull();
		expect(restoredLeaf?.parentId).toBe(childFolder.id);

		// 2) 原父目录已删时恢复子节点：应回退到根目录 (parentId = null)
		const orphanFolder = await fileSpace.createFolder({
			parentId: testRootId,
			name: "WillBeDeleted",
		});
		const uniqueFileName = `orphan_${randomUUID().slice(0, 8)}.txt`;
		const orphanFile = await fileSpace.commitFile({
			parentId: orphanFolder.id,
			name: uniqueFileName,
			source: { kind: "bytes", content: Buffer.from("orphan") },
		});
		const orphanNode = requireValue(orphanFile.node, "orphanFile.node");
		trackedNodeIds.add(orphanNode.id);

		await fileSpace.moveToTrash({ nodeIds: [orphanFolder.id] });
		const fallbackRes = await fileSpace.restoreFromTrash({
			nodeIds: [orphanNode.id],
			conflict: "cancel",
		});
		expect(fallbackRes.failed).toHaveLength(0);
		expect(fallbackRes.restored).toEqual([
			{ id: orphanNode.id, name: uniqueFileName, parentId: null },
		]);
		const [atRoot] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, orphanNode.id));
		expect(atRoot?.parentId).toBeNull();
		expect(atRoot?.parentKey).toBe("root");
		expect(atRoot?.deletedAt).toBeNull();
	});

	it("场景 8: purge 引用计数保护（逐个删除与同批删除共享对象键）并清理缩略图与关联记录", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });
		const adapter = storage.adapterFor(defaultConnection);

		// A) 两个节点共享同一物理对象键：先 purge 其一不删物理对象，purge 第二个才删物理对象
		const sharedKeyA = `shared-a-${randomUUID()}.png`;
		await adapter.putObject(sharedKeyA, Buffer.from("shared-bytes-a"), {
			contentType: "image/png",
		});
		const nodeA1 = await fileSpace.commitFile({
			parentId: testRootId,
			name: "a1.png",
			mimeType: "image/png",
			source: {
				kind: "object",
				connectionId: defaultConnection.id,
				objectKey: sharedKeyA,
				size: 14,
			},
		});
		const nodeA2 = await fileSpace.commitFile({
			parentId: testRootId,
			name: "a2.png",
			mimeType: "image/png",
			source: {
				kind: "object",
				connectionId: defaultConnection.id,
				objectKey: sharedKeyA,
				size: 14,
			},
		});

		const nodeA1Row = requireValue(nodeA1.node, "nodeA1.node");
		const nodeA2Row = requireValue(nodeA2.node, "nodeA2.node");

		const shareA1 = `share_fstest_${randomUUID().replace(/-/g, "")}`;
		await db.insert(shareLinks).values({
			id: shareA1,
			nodeId: nodeA1Row.id,
			tokenHash: `hash_${randomUUID()}`,
		});

		await fileSpace.moveToTrash({ nodeIds: [nodeA1Row.id, nodeA2Row.id] });

		const purge1 = await fileSpace.purge({ nodeIds: [nodeA1Row.id] });
		expect(purge1.purgedCount).toBe(1);
		expect(purge1.deletedObjects).toHaveLength(0);
		expect(storage.hasObject(defaultConnection.id, sharedKeyA)).toBe(true);
		expect(storage.removedThumbnails).toContain(nodeA1Row.id);
		expect(
			await db.select().from(shareLinks).where(eq(shareLinks.id, shareA1)),
		).toHaveLength(0);

		const purge2 = await fileSpace.purge({ nodeIds: [nodeA2Row.id] });
		expect(purge2.purgedCount).toBe(1);
		expect(purge2.deletedObjects).toEqual([
			{ connectionId: defaultConnection.id, objectKey: sharedKeyA },
		]);
		expect(storage.hasObject(defaultConnection.id, sharedKeyA)).toBe(false);
		expect(storage.removedThumbnails).toContain(nodeA2Row.id);

		// B) 同批删除两个共享同一物理对象键的节点：应排除整批节点并去重删除物理对象
		const sharedKeyB = `shared-b-${randomUUID()}.png`;
		await adapter.putObject(sharedKeyB, Buffer.from("shared-bytes-b"), {
			contentType: "image/png",
		});
		const nodeB1 = await fileSpace.commitFile({
			parentId: testRootId,
			name: "b1.png",
			mimeType: "image/png",
			source: {
				kind: "object",
				connectionId: defaultConnection.id,
				objectKey: sharedKeyB,
				size: 14,
			},
		});
		const nodeB2 = await fileSpace.commitFile({
			parentId: testRootId,
			name: "b2.png",
			mimeType: "image/png",
			source: {
				kind: "object",
				connectionId: defaultConnection.id,
				objectKey: sharedKeyB,
				size: 14,
			},
		});
		const nodeB1Row = requireValue(nodeB1.node, "nodeB1.node");
		const nodeB2Row = requireValue(nodeB2.node, "nodeB2.node");

		await fileSpace.moveToTrash({ nodeIds: [nodeB1Row.id, nodeB2Row.id] });

		const batchPurge = await fileSpace.purge({
			nodeIds: [nodeB1Row.id, nodeB2Row.id],
		});
		expect(batchPurge.purgedCount).toBe(2);
		expect(batchPurge.deletedObjects).toEqual([
			{ connectionId: defaultConnection.id, objectKey: sharedKeyB },
		]);
		expect(storage.hasObject(defaultConnection.id, sharedKeyB)).toBe(false);
		expect(storage.removedThumbnails).toContain(nodeB1Row.id);
		expect(storage.removedThumbnails).toContain(nodeB2Row.id);
	});

	it("回归 1: commitFile(source.kind=object) 在前置检查失败（同步只读）或 conflict=skip 时必须清理预上传物理对象", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });
		const adapter = storage.adapterFor(defaultConnection);

		// A) conflict: "skip" 命中同名文件时，应清理未使用的预上传物理对象
		await fileSpace.commitFile({
			parentId: testRootId,
			name: "existing.txt",
			source: { kind: "bytes", content: Buffer.from("existing") },
		});
		const skippedKey = `preuploaded-skip-${randomUUID()}.txt`;
		await adapter.putObject(skippedKey, Buffer.from("unused-skip"), {
			contentType: "text/plain",
		});
		expect(storage.hasObject(defaultConnection.id, skippedKey)).toBe(true);

		const skipRes = await fileSpace.commitFile({
			parentId: testRootId,
			name: "existing.txt",
			conflict: "skip",
			source: {
				kind: "object",
				connectionId: defaultConnection.id,
				objectKey: skippedKey,
				size: 11,
			},
		});
		expect(skipRes.skipped).toBe(true);
		expect(storage.hasObject(defaultConnection.id, skippedKey)).toBe(false);

		// B) 同步只读状态下调用 commitFile(source.kind=object)，抛出 FORBIDDEN 且补偿删除物理对象
		const readonlyKey = `preuploaded-ro-${randomUUID()}.txt`;
		await adapter.putObject(readonlyKey, Buffer.from("blocked-by-sync"), {
			contentType: "text/plain",
		});
		expect(storage.hasObject(defaultConnection.id, readonlyKey)).toBe(true);

		await insertSyncTask("running");

		await expect(
			fileSpace.commitFile({
				parentId: testRootId,
				name: "blocked.txt",
				source: {
					kind: "object",
					connectionId: defaultConnection.id,
					objectKey: readonlyKey,
					size: 15,
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(storage.hasObject(defaultConnection.id, readonlyKey)).toBe(false);
	});

	it("回归 2: purge 忽略活跃节点与不存在 ID，且数据库事务失败时不删除物理对象", async () => {
		const fileSpace = createFileSpace({ db, storage, queue });

		const activeFile = await fileSpace.commitFile({
			parentId: testRootId,
			name: "alive.txt",
			source: { kind: "bytes", content: Buffer.from("still-alive") },
		});
		const activeNode = requireValue(activeFile.node, "activeFile.node");
		const [activePlacement] = await db
			.select()
			.from(objectPlacements)
			.where(eq(objectPlacements.nodeId, activeNode.id));
		const activeKey = requireValue(
			activePlacement,
			"activePlacement",
		).objectKey;

		// A) 传入活跃节点 ID 和不存在 ID：不得删除节点与物理对象，且 purgedCount 为 0
		const ignoredRes = await fileSpace.purge({
			nodeIds: [activeNode.id, `node_missing_${randomUUID()}`],
		});
		expect(ignoredRes).toEqual({
			purgedCount: 0,
			purgedNodeIds: [],
			deletedObjects: [],
		});
		const [stillActive] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, activeNode.id));
		expect(stillActive?.deletedAt).toBeNull();
		expect(storage.hasObject(defaultConnection.id, activeKey)).toBe(true);

		// B) 软删后模拟 DB 事务失败：物理对象与缩略图不得提前被删除
		await fileSpace.moveToTrash({ nodeIds: [activeNode.id] });
		const failingDb = new Proxy(db, {
			get(target, prop, receiver) {
				if (prop === "transaction") {
					return async (fn: Parameters<Database["transaction"]>[0]) =>
						target.transaction(async (tx) => {
							await fn(tx);
							throw new Error("simulated purge tx failure");
						});
				}
				return Reflect.get(target, prop, receiver);
			},
		});
		const failingSpace = createFileSpace({ db: failingDb, storage, queue });

		await expect(
			failingSpace.purge({ nodeIds: [activeNode.id] }),
		).rejects.toThrow("simulated purge tx failure");
		expect(storage.hasObject(defaultConnection.id, activeKey)).toBe(true);
		expect(storage.removedThumbnails).not.toContain(activeNode.id);
	});
});
